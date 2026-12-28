-- =============================================================================
-- ClinicOS — Subscription UPI Payments & YouPI-PG Integration Migration
-- Run this in Supabase SQL Editor AFTER:
--   schema.sql -> migration_permissions.sql -> migration_saas_admin.sql -> migration_dashboards.sql
--
-- Security Contract (matches YouPI-PG MANUAL_UPI safety model):
--   1. Prices are ALWAYS computed server-side from public.plans (never trusted from browser).
--   2. Neither browser callbacks nor YouPI-PG webhooks can auto-activate a plan.
--   3. All UPI attempts stay 'pending_verification' until a Platform Admin checks
--      their real bank statement and calls admin_review_payment_attempt(..., 'verified', ...).
--   4. Approving atomically updates clinic_entitlements, extends valid_until, creates a
--      paid subscription_invoices row, and records entitlement_history via existing trigger.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

create table if not exists public.platform_payment_settings (
  id integer primary key default 1 check (id = 1),
  upi_id text not null default '',
  payee_name text not null default 'ClinicOS',
  instructions text not null default 'Scan the QR or pay to the UPI ID shown, then submit your 12-digit UTR / bank reference. Your plan activates after bank verification.',
  youpi_enabled boolean not null default false,
  annual_multiplier integer not null default 10 check (annual_multiplier between 1 and 12),
  updated_at timestamptz not null default now()
);

insert into public.platform_payment_settings (id)
values (1)
on conflict (id) do nothing;

create table if not exists public.subscription_payment_attempts (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  requested_by uuid references auth.users(id) on delete set null,
  plan_id text not null references public.plans(id),
  billing_cycle text not null check (billing_cycle in ('monthly', 'annual')),
  amount_inr integer not null check (amount_inr > 0),
  amount_paise bigint not null check (amount_paise > 0),
  period_days integer not null default 30 check (period_days > 0),
  provider text not null check (provider in ('direct_upi', 'youpi_pg')),
  status text not null default 'initiated' check (status in (
    'initiated',
    'pending_verification',
    'under_investigation',
    'verified',
    'rejected',
    'expired',
    'cancelled'
  )),
  idempotency_key text unique not null,
  order_code text unique not null,
  youpi_payment_id text unique,
  youpi_checkout_url text,
  youpi_event text,
  utr text,
  payer_note text not null default '',
  bank_evidence text not null default '',
  admin_note text not null default '',
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  invoice_id uuid references public.subscription_invoices(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_pay_attempts_clinic on public.subscription_payment_attempts(clinic_id, created_at desc);
create index if not exists idx_pay_attempts_status on public.subscription_payment_attempts(status, created_at desc);
create index if not exists idx_pay_attempts_utr on public.subscription_payment_attempts(utr) where utr is not null and utr <> '';

drop trigger if exists trg_pay_attempts_touch on public.subscription_payment_attempts;
create trigger trg_pay_attempts_touch
  before update on public.subscription_payment_attempts
  for each row execute function public.tg_touch_updated_at();

create table if not exists public.payment_webhook_events (
  delivery_id text primary key,
  provider text not null default 'youpi_pg',
  event_type text not null,
  youpi_payment_id text,
  order_code text,
  amount_paise bigint,
  utr text,
  signature_valid boolean not null default true,
  received_at timestamptz not null default now()
);

create index if not exists idx_webhook_events_received on public.payment_webhook_events(received_at desc);

-- -----------------------------------------------------------------------------
-- 2. ROW LEVEL SECURITY
-- -----------------------------------------------------------------------------

alter table public.platform_payment_settings enable row level security;
alter table public.subscription_payment_attempts enable row level security;
alter table public.payment_webhook_events enable row level security;

-- Authenticated users may read public payee settings (NO secrets stored here)
drop policy if exists pay_settings_read_auth on public.platform_payment_settings;
create policy pay_settings_read_auth on public.platform_payment_settings
  for select to authenticated
  using (true);

drop policy if exists pay_settings_write_admin on public.platform_payment_settings;
create policy pay_settings_write_admin on public.platform_payment_settings
  for all to authenticated
  using (public.is_platform_admin())
  with check (public.is_platform_admin());

-- Owners can read their own clinic's payment attempts; Platform Admins can read all
drop policy if exists pay_attempts_read on public.subscription_payment_attempts;
create policy pay_attempts_read on public.subscription_payment_attempts
  for select to authenticated
  using (
    public.is_platform_admin()
    or public.get_clinic_role(clinic_id) = 'owner'
  );

-- All writes go through SECURITY DEFINER RPCs or Edge Function service_role
drop policy if exists pay_attempts_admin_only on public.subscription_payment_attempts;
create policy pay_attempts_admin_only on public.subscription_payment_attempts
  for insert to authenticated
  with check (false);

drop policy if exists webhook_events_admin_read on public.payment_webhook_events;
create policy webhook_events_admin_read on public.payment_webhook_events
  for select to authenticated
  using (public.is_platform_admin());

-- -----------------------------------------------------------------------------
-- 3. OWNER RPCs (Direct UPI QR + UTR Submission + History)
-- -----------------------------------------------------------------------------

create or replace function public.get_public_payment_settings()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.platform_payment_settings%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  select * into v_row from public.platform_payment_settings where id = 1;
  return jsonb_build_object(
    'upi_id', coalesce(v_row.upi_id, ''),
    'payee_name', coalesce(nullif(v_row.payee_name, ''), 'ClinicOS'),
    'instructions', coalesce(v_row.instructions, ''),
    'youpi_enabled', coalesce(v_row.youpi_enabled, false),
    'annual_multiplier', coalesce(v_row.annual_multiplier, 10)
  );
end;
$$;

create or replace function public.create_direct_upi_payment_attempt(
  p_clinic_id uuid,
  p_plan_id text,
  p_billing_cycle text default 'monthly'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.plans%rowtype;
  v_cfg public.platform_payment_settings%rowtype;
  v_amount_inr integer;
  v_period_days integer;
  v_order_code text;
  v_attempt public.subscription_payment_attempts%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if public.get_clinic_role(p_clinic_id) is distinct from 'owner' then
    raise exception 'Only the clinic owner can initiate subscription payments';
  end if;
  if p_billing_cycle not in ('monthly', 'annual') then
    raise exception 'Invalid billing cycle';
  end if;

  select * into v_plan from public.plans where id = p_plan_id;
  if not found then
    raise exception 'Plan not found';
  end if;
  if v_plan.price_inr <= 0 then
    raise exception 'Plan price must be greater than zero';
  end if;

  select * into v_cfg from public.platform_payment_settings where id = 1;
  if v_cfg.upi_id is null or btrim(v_cfg.upi_id) = '' then
    raise exception 'UPI payment details are not configured yet. Please contact support or WhatsApp for payment instructions.';
  end if;

  if p_billing_cycle = 'annual' then
    v_amount_inr := v_plan.price_inr * coalesce(v_cfg.annual_multiplier, 10);
    v_period_days := 365;
  else
    v_amount_inr := v_plan.price_inr;
    v_period_days := 30;
  end if;

  v_order_code := 'COS-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));

  insert into public.subscription_payment_attempts (
    clinic_id, requested_by, plan_id, billing_cycle,
    amount_inr, amount_paise, period_days, provider, status,
    idempotency_key, order_code
  ) values (
    p_clinic_id, auth.uid(), v_plan.id, p_billing_cycle,
    v_amount_inr, (v_amount_inr::bigint * 100), v_period_days, 'direct_upi', 'initiated',
    'direct_' || gen_random_uuid()::text, v_order_code
  )
  returning * into v_attempt;

  return jsonb_build_object(
    'id', v_attempt.id,
    'order_code', v_attempt.order_code,
    'plan_id', v_attempt.plan_id,
    'plan_name', v_plan.name,
    'billing_cycle', v_attempt.billing_cycle,
    'amount_inr', v_attempt.amount_inr,
    'period_days', v_attempt.period_days,
    'status', v_attempt.status,
    'provider', v_attempt.provider,
    'upi_id', btrim(v_cfg.upi_id),
    'payee_name', coalesce(nullif(btrim(v_cfg.payee_name), ''), 'ClinicOS'),
    'instructions', coalesce(v_cfg.instructions, '')
  );
end;
$$;

create or replace function public.submit_upi_utr(
  p_attempt_id uuid,
  p_utr text,
  p_payer_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.subscription_payment_attempts%rowtype;
  v_clean_utr text;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  select * into v_attempt from public.subscription_payment_attempts where id = p_attempt_id;
  if not found then
    raise exception 'Payment attempt not found';
  end if;
  if public.get_clinic_role(v_attempt.clinic_id) is distinct from 'owner' then
    raise exception 'Only the clinic owner can submit payment references';
  end if;
  if v_attempt.status in ('verified', 'rejected', 'expired', 'cancelled') then
    raise exception 'This payment attempt is already finalized (%)', v_attempt.status;
  end if;

  v_clean_utr := upper(regexp_replace(coalesce(p_utr, ''), '\s+', '', 'g'));
  if length(v_clean_utr) < 6 or length(v_clean_utr) > 36 or v_clean_utr !~ '^[A-Z0-9-]+$' then
    raise exception 'Enter a valid UTR / bank reference number (6-36 alphanumeric characters).';
  end if;

  -- Prevent duplicate UTR claim on another active/verified attempt
  if exists (
    select 1 from public.subscription_payment_attempts
    where id <> v_attempt.id
      and upper(coalesce(utr, '')) = v_clean_utr
      and status in ('pending_verification', 'under_investigation', 'verified')
  ) then
    raise exception 'This UTR reference has already been submitted. Please verify or contact support.';
  end if;

  update public.subscription_payment_attempts
  set utr = v_clean_utr,
      payer_note = left(coalesce(btrim(p_payer_note), ''), 300),
      status = 'pending_verification'
  where id = v_attempt.id
  returning * into v_attempt;

  return jsonb_build_object(
    'id', v_attempt.id,
    'order_code', v_attempt.order_code,
    'utr', v_attempt.utr,
    'status', v_attempt.status
  );
end;
$$;

create or replace function public.list_clinic_payment_attempts(
  p_clinic_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not (public.is_platform_admin() or public.get_clinic_role(p_clinic_id) = 'owner') then
    raise exception 'Owner access required';
  end if;

  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.created_at desc)
    from (
      select
        a.id,
        a.order_code,
        a.plan_id,
        coalesce(p.name, a.plan_id) as plan_name,
        a.billing_cycle,
        a.amount_inr,
        a.period_days,
        a.provider,
        a.status,
        a.utr,
        a.youpi_payment_id,
        a.youpi_checkout_url,
        a.youpi_event,
        a.payer_note,
        a.admin_note,
        a.reviewed_at,
        a.created_at
      from public.subscription_payment_attempts a
      left join public.plans p on p.id = a.plan_id
      where a.clinic_id = p_clinic_id
      order by a.created_at desc
      limit 50
    ) t
  ), '[]'::jsonb);
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. SERVICE-ROLE WEBHOOK RPC (called ONLY by Supabase Edge Function youpi-webhook)
--    Always leaves payment in 'pending_verification' (never auto-activates).
-- -----------------------------------------------------------------------------

create or replace function public.record_youpi_webhook_event(
  p_delivery_id text,
  p_order_code text,
  p_youpi_payment_id text,
  p_event text,
  p_amount_paise bigint,
  p_utr text default '',
  p_raw_status text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.subscription_payment_attempts%rowtype;
  v_clean_utr text;
  v_evt text;
begin
  if p_delivery_id is null or btrim(p_delivery_id) = '' then
    raise exception 'Missing delivery ID';
  end if;

  -- Idempotency: ignore duplicate deliveries
  insert into public.payment_webhook_events (
    delivery_id, provider, event_type, youpi_payment_id, order_code, amount_paise, utr, signature_valid
  ) values (
    btrim(p_delivery_id), 'youpi_pg', coalesce(p_event, 'UNKNOWN'), p_youpi_payment_id, p_order_code, p_amount_paise, nullif(btrim(coalesce(p_utr, '')), ''), true
  )
  on conflict (delivery_id) do nothing;

  if not found then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  select * into v_attempt
  from public.subscription_payment_attempts
  where (p_youpi_payment_id is not null and p_youpi_payment_id <> '' and youpi_payment_id = p_youpi_payment_id)
     or (p_order_code is not null and p_order_code <> '' and order_code = p_order_code)
  limit 1;

  if not found then
    return jsonb_build_object('ok', true, 'matched', false);
  end if;

  -- Never modify already finalized decisions
  if v_attempt.status in ('verified', 'rejected') then
    return jsonb_build_object('ok', true, 'matched', true, 'finalized', true, 'status', v_attempt.status);
  end if;

  -- Verify exact amount match before storing UTR
  if p_amount_paise is not null and p_amount_paise > 0 and p_amount_paise <> v_attempt.amount_paise then
    update public.subscription_payment_attempts
    set status = 'under_investigation',
        youpi_event = coalesce(p_event, youpi_event),
        admin_note = case
          when admin_note = '' then format('Webhook amount mismatch: expected %s paise, received %s paise.', v_attempt.amount_paise, p_amount_paise)
          else admin_note
        end
    where id = v_attempt.id;
    return jsonb_build_object('ok', true, 'matched', true, 'mismatch', true);
  end if;

  v_clean_utr := nullif(upper(regexp_replace(coalesce(p_utr, ''), '\s+', '', 'g')), '');
  v_evt := upper(coalesce(p_event, ''));

  update public.subscription_payment_attempts
  set youpi_payment_id = coalesce(nullif(youpi_payment_id, ''), p_youpi_payment_id),
      youpi_event = coalesce(nullif(v_evt, ''), youpi_event),
      utr = coalesce(v_clean_utr, utr),
      status = case
        when v_evt in ('MANUAL_REVIEW', 'OBSERVED_SUCCESS', 'RECONCILED', 'SUCCESS') then 'pending_verification'
        when v_evt in ('SUSPICIOUS', 'FLAGGED') then 'under_investigation'
        when v_evt in ('FAILED', 'EXPIRED', 'CANCELLED') and status = 'initiated' then lower(v_evt)
        else status
      end
  where id = v_attempt.id;

  return jsonb_build_object('ok', true, 'matched', true, 'attempt_id', v_attempt.id);
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. SUPER ADMIN RPCs (Settings + Review Queue + Atomic Plan Activation)
-- -----------------------------------------------------------------------------

create or replace function public.admin_get_payment_settings()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.platform_payment_settings%rowtype;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required';
  end if;
  select * into v_row from public.platform_payment_settings where id = 1;
  return jsonb_build_object(
    'upi_id', coalesce(v_row.upi_id, ''),
    'payee_name', coalesce(v_row.payee_name, 'ClinicOS'),
    'instructions', coalesce(v_row.instructions, ''),
    'youpi_enabled', coalesce(v_row.youpi_enabled, false),
    'annual_multiplier', coalesce(v_row.annual_multiplier, 10),
    'updated_at', v_row.updated_at
  );
end;
$$;

create or replace function public.admin_update_payment_settings(
  p_upi_id text,
  p_payee_name text,
  p_instructions text,
  p_youpi_enabled boolean,
  p_annual_multiplier integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required';
  end if;
  if p_annual_multiplier < 1 or p_annual_multiplier > 12 then
    raise exception 'Annual multiplier must be between 1 and 12 months';
  end if;

  insert into public.platform_payment_settings (id, upi_id, payee_name, instructions, youpi_enabled, annual_multiplier, updated_at)
  values (
    1,
    btrim(coalesce(p_upi_id, '')),
    coalesce(nullif(btrim(coalesce(p_payee_name, '')), ''), 'ClinicOS'),
    btrim(coalesce(p_instructions, '')),
    coalesce(p_youpi_enabled, false),
    p_annual_multiplier,
    now()
  )
  on conflict (id) do update set
    upi_id = excluded.upi_id,
    payee_name = excluded.payee_name,
    instructions = excluded.instructions,
    youpi_enabled = excluded.youpi_enabled,
    annual_multiplier = excluded.annual_multiplier,
    updated_at = now();

  return public.admin_get_payment_settings();
end;
$$;

create or replace function public.admin_list_payment_attempts(
  p_status text default 'all',
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required';
  end if;

  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.sort_rank asc, t.created_at desc)
    from (
      select
        a.id,
        a.clinic_id,
        coalesce(c.name, 'Clinic') as clinic_name,
        coalesce(c.city, '') as clinic_city,
        coalesce(u.email, '') as owner_email,
        a.order_code,
        a.plan_id,
        coalesce(p.name, a.plan_id) as plan_name,
        a.billing_cycle,
        a.amount_inr,
        a.period_days,
        a.provider,
        a.status,
        a.utr,
        a.youpi_payment_id,
        a.youpi_event,
        a.payer_note,
        a.bank_evidence,
        a.admin_note,
        a.reviewed_at,
        a.invoice_id,
        a.created_at,
        case a.status
          when 'pending_verification' then 1
          when 'under_investigation' then 2
          when 'initiated' then 3
          else 4
        end as sort_rank
      from public.subscription_payment_attempts a
      left join public.clinics c on c.id = a.clinic_id
      left join public.plans p on p.id = a.plan_id
      left join auth.users u on u.id = a.requested_by
      where (p_status is null or p_status = 'all' or a.status = p_status)
      order by sort_rank asc, a.created_at desc
      limit greatest(1, least(coalesce(p_limit, 100), 300))
    ) t
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_review_payment_attempt(
  p_attempt_id uuid,
  p_decision text,
  p_bank_evidence text default '',
  p_admin_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.subscription_payment_attempts%rowtype;
  v_existing_end timestamptz;
  v_period_start date;
  v_period_end date;
  v_invoice_id uuid;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required';
  end if;
  if p_decision not in ('verified', 'rejected', 'under_investigation') then
    raise exception 'Invalid decision. Choose verified, rejected, or under_investigation.';
  end if;

  select * into v_attempt from public.subscription_payment_attempts where id = p_attempt_id for update;
  if not found then
    raise exception 'Payment attempt not found';
  end if;
  if v_attempt.status in ('verified', 'rejected') then
    raise exception 'This payment attempt is already finalized (%)', v_attempt.status;
  end if;
  if p_decision = 'rejected' and btrim(coalesce(p_admin_note, '')) = '' then
    raise exception 'A rejection reason is required.';
  end if;

  if p_decision = 'under_investigation' then
    update public.subscription_payment_attempts
    set status = 'under_investigation',
        bank_evidence = btrim(coalesce(p_bank_evidence, bank_evidence)),
        admin_note = btrim(coalesce(p_admin_note, admin_note)),
        reviewed_by = auth.uid(),
        reviewed_at = now()
    where id = v_attempt.id;

    return jsonb_build_object('ok', true, 'status', 'under_investigation');
  end if;

  if p_decision = 'rejected' then
    update public.subscription_payment_attempts
    set status = 'rejected',
        bank_evidence = btrim(coalesce(p_bank_evidence, '')),
        admin_note = btrim(p_admin_note),
        reviewed_by = auth.uid(),
        reviewed_at = now()
    where id = v_attempt.id;

    return jsonb_build_object('ok', true, 'status', 'rejected');
  end if;

  -- VERIFIED: Atomically extend entitlement + record paid invoice
  select valid_until into v_existing_end
  from public.clinic_entitlements
  where clinic_id = v_attempt.clinic_id;

  v_period_start := greatest(current_date, coalesce((v_existing_end at time zone 'Asia/Kolkata')::date, current_date));
  v_period_end := v_period_start + v_attempt.period_days;

  insert into public.clinic_entitlements (clinic_id, plan_id, status, valid_until, note, updated_by, updated_at)
  values (
    v_attempt.clinic_id,
    v_attempt.plan_id,
    'active',
    (v_period_end::text || 'T23:59:59+05:30')::timestamptz,
    format('Activated via %s %s (UTR: %s)', v_attempt.provider, v_attempt.order_code, coalesce(v_attempt.utr, 'manual')),
    auth.uid(),
    now()
  )
  on conflict (clinic_id) do update set
    plan_id = excluded.plan_id,
    status = 'active',
    valid_until = excluded.valid_until,
    note = excluded.note,
    updated_by = excluded.updated_by,
    updated_at = now();

  insert into public.subscription_invoices (
    clinic_id, plan_id, amount_inr, status, period_start, period_end,
    paid_at, payment_mode, payment_ref, note, created_by
  ) values (
    v_attempt.clinic_id,
    v_attempt.plan_id,
    v_attempt.amount_inr,
    'paid',
    v_period_start,
    v_period_end,
    now(),
    'upi',
    coalesce(nullif(v_attempt.utr, ''), v_attempt.order_code),
    btrim(concat_ws(' | ',
      format('Order %s (%s, %s)', v_attempt.order_code, v_attempt.billing_cycle, v_attempt.provider),
      nullif(btrim(coalesce(p_bank_evidence, '')), ''),
      nullif(btrim(coalesce(p_admin_note, '')), '')
    )),
    auth.uid()
  )
  returning id into v_invoice_id;

  update public.subscription_payment_attempts
  set status = 'verified',
      bank_evidence = btrim(coalesce(p_bank_evidence, '')),
      admin_note = btrim(coalesce(p_admin_note, '')),
      reviewed_by = auth.uid(),
      reviewed_at = now(),
      invoice_id = v_invoice_id
  where id = v_attempt.id;

  return jsonb_build_object(
    'ok', true,
    'status', 'verified',
    'invoice_id', v_invoice_id,
    'valid_until', v_period_end
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. GRANTS (Strict Least Privilege)
-- -----------------------------------------------------------------------------

revoke all on function public.get_public_payment_settings() from public, anon;
grant execute on function public.get_public_payment_settings() to authenticated;

revoke all on function public.create_direct_upi_payment_attempt(uuid, text, text) from public, anon;
grant execute on function public.create_direct_upi_payment_attempt(uuid, text, text) to authenticated;

revoke all on function public.submit_upi_utr(uuid, text, text) from public, anon;
grant execute on function public.submit_upi_utr(uuid, text, text) to authenticated;

revoke all on function public.list_clinic_payment_attempts(uuid) from public, anon;
grant execute on function public.list_clinic_payment_attempts(uuid) to authenticated;

-- Webhook RPC is STRICTLY service_role ONLY (Edge Function)
revoke all on function public.record_youpi_webhook_event(text, text, text, text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.record_youpi_webhook_event(text, text, text, text, bigint, text, text) to service_role;

revoke all on function public.admin_get_payment_settings() from public, anon;
grant execute on function public.admin_get_payment_settings() to authenticated;

revoke all on function public.admin_update_payment_settings(text, text, text, boolean, integer) from public, anon;
grant execute on function public.admin_update_payment_settings(text, text, text, boolean, integer) to authenticated;

revoke all on function public.admin_list_payment_attempts(text, integer) from public, anon;
grant execute on function public.admin_list_payment_attempts(text, integer) to authenticated;

revoke all on function public.admin_review_payment_attempt(uuid, text, text, text) from public, anon;
grant execute on function public.admin_review_payment_attempt(uuid, text, text, text) to authenticated;

-- Notify PostgREST to reload schema cache
notify pgrst, 'reload schema';
