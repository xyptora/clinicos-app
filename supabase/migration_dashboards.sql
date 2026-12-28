-- =============================================================================
-- ClinicOS — Phase 2 & 3 Dashboards Migration (Invoices, History & SaaS Metrics)
-- =============================================================================
-- Run AFTER schema.sql, migration_permissions.sql, and migration_saas_admin.sql
-- in: Supabase Dashboard -> SQL Editor -> New Query -> Run
--
-- Safe to re-run (idempotent).
--
-- Adds:
--   1. public.subscription_invoices  : Actual paid SaaS revenue tracking (INR)
--   2. public.entitlement_history    : Immutable MRR / plan / status transition log
--   3. Trigger auto-logging every plan upgrade, downgrade, trial->paid, or churn
--   4. public.admin_saas_metrics()   : DPDP-safe aggregated SaaS KPIs (ZERO PHI!)
--   5. Invoice & history RPCs strictly restricted to Platform Super Admins
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

create table if not exists public.subscription_invoices (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  plan_id text not null references public.plans(id),
  invoice_no text not null default ('SUB-' || to_char(now(), 'YYYYMM') || '-' || substr(md5(gen_random_uuid()::text), 1, 5)),
  amount_inr integer not null check (amount_inr >= 0),
  status text not null default 'paid' check (status in ('pending', 'paid', 'void')),
  period_start date not null default current_date,
  period_end date not null default (current_date + 30),
  payment_mode text not null default 'UPI',
  payment_ref text not null default '',
  notes text not null default '',
  paid_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_sub_invoices_clinic on public.subscription_invoices(clinic_id, created_at desc);
create index if not exists idx_sub_invoices_status_paid on public.subscription_invoices(status, paid_at desc);

create table if not exists public.entitlement_history (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  event_type text not null check (event_type in ('created', 'trial_converted', 'upgrade', 'downgrade', 'suspended', 'reactivated', 'override_updated', 'updated')),
  old_plan_id text,
  new_plan_id text,
  old_status text,
  new_status text,
  old_mrr integer not null default 0,
  new_mrr integer not null default 0,
  mrr_delta integer not null default 0,
  changed_by uuid references auth.users(id) on delete set null,
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_ent_history_created on public.entitlement_history(created_at desc);
create index if not exists idx_ent_history_clinic on public.entitlement_history(clinic_id, created_at desc);

-- -----------------------------------------------------------------------------
-- 2. AUTO-RECORD ENTITLEMENT HISTORY TRIGGER (Real MRR movement & churn)
-- -----------------------------------------------------------------------------

create or replace function public.tg_log_entitlement_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old_price integer := 0;
  v_new_price integer := 0;
  v_old_mrr integer := 0;
  v_new_mrr integer := 0;
  v_event text := 'updated';
begin
  select coalesce(price_inr, 0) into v_new_price from public.plans where id = new.plan_id;
  v_new_mrr := case when new.status = 'active' then v_new_price else 0 end;

  if tg_op = 'INSERT' then
    v_event := 'created';
    insert into public.entitlement_history (
      clinic_id, event_type, new_plan_id, new_status, old_mrr, new_mrr, mrr_delta, changed_by
    ) values (
      new.clinic_id, v_event, new.plan_id, new.status, 0, v_new_mrr, v_new_mrr, auth.uid()
    );
    return new;
  end if;

  -- Skip no-op updates
  if old.plan_id is not distinct from new.plan_id
     and old.status is not distinct from new.status
     and old.custom_pages is not distinct from new.custom_pages then
    return new;
  end if;

  select coalesce(price_inr, 0) into v_old_price from public.plans where id = old.plan_id;
  v_old_mrr := case when old.status = 'active' then v_old_price else 0 end;

  if old.status = 'trial' and new.status = 'active' then
    v_event := 'trial_converted';
  elsif old.status <> 'suspended' and new.status = 'suspended' then
    v_event := 'suspended';
  elsif old.status = 'suspended' and new.status in ('active', 'trial') then
    v_event := 'reactivated';
  elsif old.plan_id <> new.plan_id and v_new_price > v_old_price then
    v_event := 'upgrade';
  elsif old.plan_id <> new.plan_id and v_new_price < v_old_price then
    v_event := 'downgrade';
  elsif old.custom_pages is distinct from new.custom_pages then
    v_event := 'override_updated';
  end if;

  insert into public.entitlement_history (
    clinic_id, event_type, old_plan_id, new_plan_id, old_status, new_status,
    old_mrr, new_mrr, mrr_delta, changed_by
  ) values (
    new.clinic_id, v_event, old.plan_id, new.plan_id, old.status, new.status,
    v_old_mrr, v_new_mrr, v_new_mrr - v_old_mrr, auth.uid()
  );

  return new;
end;
$$;

drop trigger if exists trg_log_entitlement_history on public.clinic_entitlements;
create trigger trg_log_entitlement_history
  after insert or update on public.clinic_entitlements
  for each row execute function public.tg_log_entitlement_history();

-- -----------------------------------------------------------------------------
-- 3. DPDP-SAFE AGGREGATED SAAS METRICS RPC (Super Admin only — ZERO PHI!)
-- -----------------------------------------------------------------------------

create or replace function public.admin_saas_metrics(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_days integer := greatest(1, least(365, coalesce(p_days, 30)));
  v_since timestamptz := now() - make_interval(days => v_days);
  v_mrr integer := 0;
  v_mrr_at_risk integer := 0;
  v_collected integer := 0;
  v_collected_total integer := 0;
  v_pending_invoices integer := 0;
  v_total_clinics integer := 0;
  v_active_clinics integer := 0;
  v_trial_clinics integer := 0;
  v_suspended_clinics integer := 0;
  v_custom_overrides integer := 0;
  v_total_invites integer := 0;
  v_accepted_invites integer := 0;
  v_dau integer := 0;
  v_wau integer := 0;
  v_mau integer := 0;
  v_trials_converted integer := 0;
  v_trials_ended integer := 0;
  v_churned_period integer := 0;
  v_active_start integer := 0;
  v_mrr_net_delta integer := 0;
  v_plan_mix jsonb := '[]'::jsonb;
  v_monthly_signups jsonb := '[]'::jsonb;
  v_module_adoption jsonb := '[]'::jsonb;
  v_clinic_activity jsonb := '[]'::jsonb;
  v_funnel jsonb := '[]'::jsonb;
  v_mrr_history jsonb := '[]'::jsonb;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;

  -- Clinic & MRR totals
  select
    count(*),
    count(*) filter (where coalesce(ce.status, 'active') = 'active' and (ce.valid_until is null or ce.valid_until >= now())),
    count(*) filter (where ce.status = 'trial'),
    count(*) filter (where ce.status = 'suspended'),
    count(*) filter (where ce.custom_pages is not null),
    coalesce(sum(p.price_inr) filter (where coalesce(ce.status, 'active') = 'active' and (ce.valid_until is null or ce.valid_until >= now())), 0),
    coalesce(sum(p.price_inr) filter (where coalesce(ce.status, 'active') = 'active' and ce.valid_until is not null and ce.valid_until between now() and now() + interval '14 days'), 0)
  into v_total_clinics, v_active_clinics, v_trial_clinics, v_suspended_clinics, v_custom_overrides, v_mrr, v_mrr_at_risk
  from public.clinics c
  left join public.clinic_entitlements ce on ce.clinic_id = c.id
  left join public.plans p on p.id = coalesce(ce.plan_id, 'pro');

  -- Invoices revenue
  select
    coalesce(sum(amount_inr) filter (where status = 'paid' and coalesce(paid_at, created_at) >= v_since), 0),
    coalesce(sum(amount_inr) filter (where status = 'paid'), 0),
    coalesce(sum(amount_inr) filter (where status = 'pending'), 0)
  into v_collected, v_collected_total, v_pending_invoices
  from public.subscription_invoices;

  -- Invites acceptance
  select count(*), count(*) filter (where status = 'accepted')
    into v_total_invites, v_accepted_invites
  from public.clinic_invites;

  -- Active users (DAU / WAU / MAU from audit_logs)
  select
    count(distinct actor_id) filter (where created_at >= now() - interval '1 day'),
    count(distinct actor_id) filter (where created_at >= now() - interval '7 days'),
    count(distinct actor_id) filter (where created_at >= now() - interval '30 days')
  into v_dau, v_wau, v_mau
  from public.audit_logs
  where actor_id is not null;

  -- Conversion, churn & MRR delta from entitlement_history
  select
    count(distinct clinic_id) filter (where event_type = 'trial_converted'),
    count(distinct clinic_id) filter (where old_status = 'trial' and new_status in ('active', 'suspended')),
    count(distinct clinic_id) filter (where event_type = 'suspended' and created_at >= v_since),
    coalesce(sum(mrr_delta) filter (where created_at >= v_since), 0)
  into v_trials_converted, v_trials_ended, v_churned_period, v_mrr_net_delta
  from public.entitlement_history;

  v_active_start := greatest(1, v_active_clinics + v_churned_period);

  -- Plan Mix
  select coalesce(jsonb_agg(row_to_json(pm) order by pm.sort_order), '[]'::jsonb)
    into v_plan_mix
  from (
    select
      p.id as plan_id,
      p.name as plan_name,
      p.price_inr,
      p.sort_order,
      count(c.id) as clinics,
      count(c.id) filter (where coalesce(ce.status, 'active') = 'active' and (ce.valid_until is null or ce.valid_until >= now())) as active_paid,
      coalesce(sum(p.price_inr) filter (where coalesce(ce.status, 'active') = 'active' and (ce.valid_until is null or ce.valid_until >= now())), 0) as mrr,
      count(c.id) filter (where ce.custom_pages is not null) as custom_overrides
    from public.plans p
    left join public.clinic_entitlements ce on ce.plan_id = p.id
    left join public.clinics c on c.id = ce.clinic_id
    group by p.id, p.name, p.price_inr, p.sort_order
  ) pm;

  -- Monthly signups & collected invoices (last 6 months)
  select coalesce(jsonb_agg(jsonb_build_object(
    'month', to_char(m.month_start, 'Mon'),
    'month_key', to_char(m.month_start, 'YYYY-MM'),
    'clinics', (select count(*) from public.clinics c where date_trunc('month', c.created_at) = m.month_start),
    'collected', (select coalesce(sum(si.amount_inr), 0) from public.subscription_invoices si where si.status = 'paid' and date_trunc('month', coalesce(si.paid_at, si.created_at)) = m.month_start)
  ) order by m.month_start), '[]'::jsonb)
    into v_monthly_signups
  from generate_series(date_trunc('month', now()) - interval '5 months', date_trunc('month', now()), interval '1 month') as m(month_start);

  -- Anonymized Module Adoption (count of distinct clinics with >= 1 live record per collection)
  select coalesce(jsonb_agg(jsonb_build_object(
    'collection', col.c,
    'clinics_using', (
      select count(distinct cr.clinic_id)
      from public.clinic_records cr
      where cr.collection = col.c and cr.deleted_at is null
    ),
    'total_records', (
      select count(*)
      from public.clinic_records cr
      where cr.collection = col.c and cr.deleted_at is null
    )
  )), '[]'::jsonb)
    into v_module_adoption
  from unnest(array[
    'patients','appointments','queue','clinicalRecords','prescriptions','documents',
    'bills','expenses','dayClosings','leads','campaigns','contactLogs',
    'inventory','services','staff','staffLeaves','tasks','sops','waitlist','consents'
  ]) as col(c);

  -- Per-clinic anonymized activity counts & health score (NO PHI!)
  select coalesce(jsonb_agg(jsonb_build_object(
    'clinic_id', c.id,
    'clinic_name', c.name,
    'city', c.city,
    'plan_id', coalesce(ce.plan_id, 'pro'),
    'plan_name', coalesce(p.name, 'Pro'),
    'status', coalesce(ce.status, 'active'),
    'valid_until', ce.valid_until,
    'mrr', case when coalesce(ce.status, 'active') = 'active' and (ce.valid_until is null or ce.valid_until >= now()) then coalesce(p.price_inr, 0) else 0 end,
    'active_staff', (select count(*) from public.clinic_members cm where cm.clinic_id = c.id and cm.active = true),
    'max_staff', coalesce(ce.max_staff, p.max_staff, 100),
    'patients_count', (select count(*) from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'patients' and cr.deleted_at is null),
    'appointments_30d', (select count(*) from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'appointments' and cr.deleted_at is null and cr.created_at >= now() - interval '30 days'),
    'bills_30d', (select count(*) from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'bills' and cr.deleted_at is null and cr.created_at >= now() - interval '30 days'),
    'modules_used', (select count(distinct cr.collection) from public.clinic_records cr where cr.clinic_id = c.id and cr.deleted_at is null),
    'active_users_7d', (select count(distinct al.actor_id) from public.audit_logs al where al.clinic_id = c.id and al.created_at >= now() - interval '7 days'),
    'last_activity_at', (select max(al.created_at) from public.audit_logs al where al.clinic_id = c.id),
    'days_inactive', coalesce(extract(day from now() - (select max(al.created_at) from public.audit_logs al where al.clinic_id = c.id))::integer, extract(day from now() - c.created_at)::integer),
    'health_score', least(100, greatest(0,
      (case when exists (select 1 from public.audit_logs al where al.clinic_id = c.id and al.created_at >= now() - interval '7 days') then 30 else 0 end)
      + (case when exists (select 1 from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'patients' and cr.deleted_at is null) then 20 else 0 end)
      + (case when exists (select 1 from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'bills' and cr.deleted_at is null) then 20 else 0 end)
      + (case when (select count(*) from public.clinic_members cm where cm.clinic_id = c.id and cm.active = true) >= 2 then 15 else 5 end)
      + least(15, ((select count(distinct cr.collection) from public.clinic_records cr where cr.clinic_id = c.id and cr.deleted_at is null) * 2)::integer)
    ))
  ) order by c.created_at desc), '[]'::jsonb)
    into v_clinic_activity
  from public.clinics c
  left join public.clinic_entitlements ce on ce.clinic_id = c.id
  left join public.plans p on p.id = coalesce(ce.plan_id, 'pro');

  -- Activation Funnel
  select jsonb_build_array(
    jsonb_build_object('label', 'Total Clinics', 'count', v_total_clinics),
    jsonb_build_object('label', 'Invited Team (>=2 Staff)', 'count', (select count(*) from public.clinics c where (select count(*) from public.clinic_members cm where cm.clinic_id = c.id and cm.active = true) >= 2 or exists (select 1 from public.clinic_invites ci where ci.clinic_id = c.id))),
    jsonb_build_object('label', 'Added 5+ Patients', 'count', (select count(*) from public.clinics c where (select count(*) from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'patients' and cr.deleted_at is null) >= 5)),
    jsonb_build_object('label', 'Created First Bill', 'count', (select count(*) from public.clinics c where exists (select 1 from public.clinic_records cr where cr.clinic_id = c.id and cr.collection = 'bills' and cr.deleted_at is null))),
    jsonb_build_object('label', 'Active Paid Plan', 'count', v_active_clinics),
    jsonb_build_object('label', 'Growth / Pro Paid', 'count', (select count(*) from public.clinic_entitlements ce where ce.status = 'active' and ce.plan_id in ('growth', 'pro')))
  ) into v_funnel;

  -- Recent MRR / entitlement history
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', h.id,
    'clinic_name', c.name,
    'event_type', h.event_type,
    'old_plan_id', h.old_plan_id,
    'new_plan_id', h.new_plan_id,
    'old_status', h.old_status,
    'new_status', h.new_status,
    'mrr_delta', h.mrr_delta,
    'created_at', h.created_at
  ) order by h.created_at desc), '[]'::jsonb)
    into v_mrr_history
  from (select * from public.entitlement_history order by created_at desc limit 30) h
  left join public.clinics c on c.id = h.clinic_id;

  return jsonb_build_object(
    'period_days', v_days,
    'mrr', v_mrr,
    'arr', v_mrr * 12,
    'arpc', case when v_active_clinics > 0 then round(v_mrr::numeric / v_active_clinics)::integer else 0 end,
    'mrr_at_risk', v_mrr_at_risk,
    'mrr_net_delta', v_mrr_net_delta,
    'collected_period', v_collected,
    'collected_total', v_collected_total,
    'pending_invoices', v_pending_invoices,
    'total_clinics', v_total_clinics,
    'active_clinics', v_active_clinics,
    'trial_clinics', v_trial_clinics,
    'suspended_clinics', v_suspended_clinics,
    'custom_overrides', v_custom_overrides,
    'trial_conversion_pct', case when v_trials_ended > 0 then round((v_trials_converted::numeric / v_trials_ended) * 100, 1) else 0 end,
    'churn_pct', case when v_active_start > 0 then round((v_churned_period::numeric / v_active_start) * 100, 1) else 0 end,
    'invite_acceptance_pct', case when v_total_invites > 0 then round((v_accepted_invites::numeric / v_total_invites) * 100, 1) else 0 end,
    'dau', v_dau,
    'wau', v_wau,
    'mau', v_mau,
    'plan_mix', v_plan_mix,
    'monthly_signups', v_monthly_signups,
    'module_adoption', v_module_adoption,
    'clinic_activity', v_clinic_activity,
    'funnel', v_funnel,
    'mrr_history', v_mrr_history
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. INVOICE MANAGEMENT RPCs (Super Admin only)
-- -----------------------------------------------------------------------------

create or replace function public.admin_list_invoices(p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', si.id,
      'clinic_id', si.clinic_id,
      'clinic_name', c.name,
      'plan_id', si.plan_id,
      'invoice_no', si.invoice_no,
      'amount_inr', si.amount_inr,
      'status', si.status,
      'period_start', si.period_start,
      'period_end', si.period_end,
      'payment_mode', si.payment_mode,
      'payment_ref', si.payment_ref,
      'notes', si.notes,
      'paid_at', si.paid_at,
      'created_at', si.created_at
    ) order by si.created_at desc)
    from (select * from public.subscription_invoices order by created_at desc limit least(500, greatest(1, p_limit))) si
    left join public.clinics c on c.id = si.clinic_id
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_record_invoice(
  p_clinic_id uuid,
  p_plan_id text,
  p_amount_inr integer,
  p_status text default 'paid',
  p_period_start date default current_date,
  p_period_end date default (current_date + 30),
  p_payment_mode text default 'UPI',
  p_payment_ref text default '',
  p_notes text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.subscription_invoices;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;
  if p_status not in ('pending', 'paid', 'void') then
    raise exception 'Invalid invoice status.';
  end if;

  insert into public.subscription_invoices (
    clinic_id, plan_id, amount_inr, status, period_start, period_end,
    payment_mode, payment_ref, notes, paid_at, created_by
  ) values (
    p_clinic_id, p_plan_id, greatest(0, p_amount_inr), p_status,
    coalesce(p_period_start, current_date), coalesce(p_period_end, current_date + 30),
    coalesce(nullif(trim(p_payment_mode), ''), 'UPI'), coalesce(p_payment_ref, ''),
    coalesce(p_notes, ''),
    case when p_status = 'paid' then now() else null end,
    auth.uid()
  ) returning * into v_row;

  -- If paid invoice recorded, automatically extend clinic validity & mark active
  if p_status = 'paid' then
    update public.clinic_entitlements
       set status = 'active',
           plan_id = p_plan_id,
           valid_until = greatest(coalesce(valid_until, now()), (v_row.period_end::timestamptz + interval '23 hours 59 minutes'))
     where clinic_id = p_clinic_id;
  end if;

  return to_jsonb(v_row);
end;
$$;

create or replace function public.admin_update_invoice_status(p_invoice_id uuid, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.subscription_invoices;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;
  if p_status not in ('pending', 'paid', 'void') then
    raise exception 'Invalid invoice status.';
  end if;

  update public.subscription_invoices
     set status = p_status,
         paid_at = case when p_status = 'paid' then coalesce(paid_at, now()) else paid_at end
   where id = p_invoice_id
   returning * into v_row;

  if not found then
    raise exception 'Invoice not found.';
  end if;

  return to_jsonb(v_row);
end;
$$;

-- Restrict RPC execution strictly to authenticated users
revoke all on function public.admin_saas_metrics(integer) from public, anon;
grant execute on function public.admin_saas_metrics(integer) to authenticated;

revoke all on function public.admin_list_invoices(integer) from public, anon;
grant execute on function public.admin_list_invoices(integer) to authenticated;

revoke all on function public.admin_record_invoice(uuid, text, integer, text, date, date, text, text, text) from public, anon;
grant execute on function public.admin_record_invoice(uuid, text, integer, text, date, date, text, text, text) to authenticated;

revoke all on function public.admin_update_invoice_status(uuid, text) from public, anon;
grant execute on function public.admin_update_invoice_status(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. ROW-LEVEL SECURITY (RLS)
-- -----------------------------------------------------------------------------

alter table public.subscription_invoices enable row level security;
alter table public.entitlement_history enable row level security;

drop policy if exists sub_inv_select on public.subscription_invoices;
create policy sub_inv_select on public.subscription_invoices
  for select to authenticated
  using (public.is_platform_admin() or public.get_clinic_role(clinic_id) = 'owner');

drop policy if exists sub_inv_admin_write on public.subscription_invoices;
create policy sub_inv_admin_write on public.subscription_invoices
  for all to authenticated
  using (public.is_platform_admin())
  with check (public.is_platform_admin());

drop policy if exists ent_hist_select on public.entitlement_history;
create policy ent_hist_select on public.entitlement_history
  for select to authenticated
  using (public.is_platform_admin() or public.get_clinic_role(clinic_id) = 'owner');

-- -----------------------------------------------------------------------------
-- 6. REALTIME
-- -----------------------------------------------------------------------------

alter table public.subscription_invoices replica identity full;
do $$
begin
  alter publication supabase_realtime add table public.subscription_invoices;
exception when duplicate_object then null;
end $$;
