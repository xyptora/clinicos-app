-- =============================================================================
-- ClinicOS — Multi-Clinic SaaS Plans (Starter / Growth / Pro) & Super-Admin
-- =============================================================================
-- Run this AFTER schema.sql and migration_permissions.sql in:
--   Supabase Dashboard -> SQL Editor -> New Query -> Run
--
-- Safe to re-run (idempotent).
--
-- Adds 2-layer feature control:
--   Layer 1 (Platform Super Admin via admin.html):
--     plans               : Starter / Growth / Pro templates
--     clinic_entitlements : Per-clinic plan, custom overrides, status, expiry, seat limit
--   Layer 2 (Clinic Owner via index.html -> Settings):
--     Owner can assign ONLY unlocked plan features to Manager/Doctor/Reception/Staff.
--
-- After running this SQL, make YOURSELF a Super Admin by running (replace email):
--   insert into public.platform_admins (user_id, email)
--   select id, email from auth.users where lower(email) = lower('YOUR_EMAIL@DOMAIN.COM')
--   on conflict (user_id) do nothing;
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

create table if not exists public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.plans (
  id text primary key,
  name text not null,
  description text not null default '',
  price_inr integer not null default 0,
  max_staff integer not null default 5,
  enabled_pages text[] not null default array[]::text[],
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.clinic_entitlements (
  clinic_id uuid primary key references public.clinics(id) on delete cascade,
  plan_id text not null references public.plans(id) default 'pro',
  custom_pages text[], -- NULL = use plan.enabled_pages; non-null = per-clinic custom override
  max_staff integer,   -- NULL = use plan.max_staff; non-null = per-clinic seat limit override
  status text not null default 'trial' check (status in ('trial', 'active', 'suspended')),
  valid_until timestamptz,
  notes text not null default '',
  updated_at timestamptz not null default now()
);

-- Seed Starter / Growth / Pro (won't overwrite customized plans on re-run)
insert into public.plans (id, name, description, price_inr, max_staff, enabled_pages, sort_order)
values
  (
    'starter',
    'Starter',
    'Essential front-desk operations for solo clinics.',
    999,
    5,
    array[
      'Overview','Patients','Appointments','Calendar','Queue',
      'Billing','Tasks & SOPs','Settings'
    ],
    1
  ),
  (
    'growth',
    'Growth',
    'Full clinical records, CRM, inventory, staff, and financial closing.',
    2499,
    15,
    array[
      'Overview','Patients','Appointments','Calendar','Queue',
      'Clinical','Documents','Prescriptions','CRM','Inventory',
      'Services','Staff','Tasks & SOPs','Billing','Expenses',
      'Day Closing','Reports','Settings'
    ],
    2
  ),
  (
    'pro',
    'Pro',
    'Complete ClinicOS command center with Owner Command, Growth Engine, AI Desk & Mini Website.',
    4999,
    100,
    array[
      'Overview','Owner Command','Growth Engine','Patients','Appointments',
      'Clinical','Documents','Prescriptions','Calendar','Queue','CRM',
      'AI Desk','Inventory','Website','Services','Staff','Tasks & SOPs',
      'Billing','Expenses','Day Closing','Reports','Settings'
    ],
    3
  )
on conflict (id) do nothing;

-- Backfill existing clinics onto 'pro' (active) so no existing clinic loses access
insert into public.clinic_entitlements (clinic_id, plan_id, status)
select id, 'pro', 'active' from public.clinics
on conflict (clinic_id) do nothing;

-- -----------------------------------------------------------------------------
-- 2. TRIGGERS (updated_at, auto-provision entitlement, seat limits)
-- -----------------------------------------------------------------------------

drop trigger if exists trg_plans_touch on public.plans;
create trigger trg_plans_touch
  before update on public.plans
  for each row execute function public.tg_touch_updated_at();

drop trigger if exists trg_clinic_entitlements_touch on public.clinic_entitlements;
create trigger trg_clinic_entitlements_touch
  before update on public.clinic_entitlements
  for each row execute function public.tg_touch_updated_at();

-- Auto-create entitlement row for every new clinic (14-day Pro trial by default)
create or replace function public.tg_provision_clinic_entitlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.clinic_entitlements (clinic_id, plan_id, status, valid_until)
  values (new.id, 'pro', 'trial', now() + interval '14 days')
  on conflict (clinic_id) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_provision_clinic_entitlement on public.clinics;
create trigger trg_provision_clinic_entitlement
  after insert on public.clinics
  for each row execute function public.tg_provision_clinic_entitlement();

-- Enforce active staff seat limit from plan/entitlement
create or replace function public.tg_enforce_staff_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit integer;
  v_active_count integer;
begin
  if new.active is distinct from true then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.active = true then
    return new;
  end if;

  select coalesce(ce.max_staff, p.max_staff, 100)
    into v_limit
  from public.clinic_entitlements ce
  left join public.plans p on p.id = ce.plan_id
  where ce.clinic_id = new.clinic_id;

  if v_limit is null then
    return new;
  end if;

  select count(*) into v_active_count
  from public.clinic_members
  where clinic_id = new.clinic_id
    and active = true
    and id <> coalesce(new.id, '00000000-0000-0000-0000-000000000000'::uuid);

  if v_active_count >= v_limit then
    raise exception 'Active staff seat limit reached (%/%). Upgrade your clinic plan to add more members.', v_active_count, v_limit;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_staff_limit on public.clinic_members;
create trigger trg_enforce_staff_limit
  before insert or update on public.clinic_members
  for each row execute function public.tg_enforce_staff_limit();

-- -----------------------------------------------------------------------------
-- 3. HELPER FUNCTIONS (Layer 1 Entitlements x Layer 2 Owner Permissions)
-- -----------------------------------------------------------------------------

create or replace function public.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.platform_admins where user_id = auth.uid()
  );
$$;

create or replace function public.get_clinic_unlocked_pages(p_clinic_id uuid)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ent record;
begin
  select ce.status, ce.valid_until, ce.custom_pages, p.enabled_pages
    into v_ent
  from public.clinic_entitlements ce
  left join public.plans p on p.id = ce.plan_id
  where ce.clinic_id = p_clinic_id
  limit 1;

  -- Legacy clinic with no entitlement row yet -> allow all pages
  if not found then
    return public.default_role_pages('owner');
  end if;

  -- Suspended or expired clinic -> lock all modules (Settings stays handled separately for Owner)
  if v_ent.status = 'suspended'
     or (v_ent.valid_until is not null and v_ent.valid_until < now()) then
    return array[]::text[];
  end if;

  if v_ent.custom_pages is not null then
    return v_ent.custom_pages;
  end if;

  return coalesce(v_ent.enabled_pages, public.default_role_pages('owner'));
end;
$$;

create or replace function public.get_clinic_entitlement(p_clinic_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ent record;
  v_active_staff integer;
  v_unlocked text[];
  v_is_active boolean := true;
begin
  if not (public.is_clinic_member(p_clinic_id) or public.is_platform_admin()) then
    raise exception 'Access denied.';
  end if;

  select ce.clinic_id, ce.plan_id, p.name as plan_name, p.price_inr,
         ce.custom_pages, coalesce(ce.max_staff, p.max_staff, 100) as effective_max_staff,
         p.max_staff as plan_max_staff, ce.status, ce.valid_until, ce.updated_at
    into v_ent
  from public.clinic_entitlements ce
  left join public.plans p on p.id = ce.plan_id
  where ce.clinic_id = p_clinic_id
  limit 1;

  select count(*) into v_active_staff
  from public.clinic_members
  where clinic_id = p_clinic_id and active = true;

  if not found then
    return jsonb_build_object(
      'clinic_id', p_clinic_id,
      'plan_id', 'pro',
      'plan_name', 'Pro',
      'status', 'active',
      'valid_until', null,
      'max_staff', 100,
      'active_staff', v_active_staff,
      'unlocked_pages', public.default_role_pages('owner'),
      'is_custom', false,
      'is_active', true
    );
  end if;

  v_unlocked := public.get_clinic_unlocked_pages(p_clinic_id);
  v_is_active := v_ent.status <> 'suspended' and (v_ent.valid_until is null or v_ent.valid_until >= now());

  return jsonb_build_object(
    'clinic_id', v_ent.clinic_id,
    'plan_id', v_ent.plan_id,
    'plan_name', coalesce(v_ent.plan_name, v_ent.plan_id),
    'price_inr', coalesce(v_ent.price_inr, 0),
    'status', v_ent.status,
    'valid_until', v_ent.valid_until,
    'max_staff', v_ent.effective_max_staff,
    'plan_max_staff', v_ent.plan_max_staff,
    'active_staff', v_active_staff,
    'unlocked_pages', v_unlocked,
    'is_custom', v_ent.custom_pages is not null,
    'is_active', v_is_active,
    'updated_at', v_ent.updated_at
  );
end;
$$;

-- Updated Layer 1 x Layer 2 page resolution
create or replace function public.get_member_allowed_pages(p_clinic_id uuid)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text;
  v_custom text[];
  v_doc_json jsonb;
  v_layer1 text[];
  v_layer2 text[];
begin
  select cm.role, cm.allowed_pages
    into v_role, v_custom
  from public.clinic_members cm
  where cm.clinic_id = p_clinic_id
    and cm.user_id = auth.uid()
    and cm.active = true
  limit 1;

  if v_role is null then
    return array[]::text[];
  end if;

  -- Layer 1: Plan / Super-Admin unlocked pages
  v_layer1 := public.get_clinic_unlocked_pages(p_clinic_id);

  -- Suspended/expired clinic: allow Owner into Settings only (backup/status)
  if array_length(v_layer1, 1) is null then
    if v_role = 'owner' then
      return array['Settings'];
    end if;
    return array[]::text[];
  end if;

  -- Owner always gets ALL unlocked plan pages
  if v_role = 'owner' then
    return v_layer1;
  end if;

  -- Layer 2: Owner-assigned member override OR role default template
  if v_custom is not null then
    v_layer2 := v_custom;
  else
    select cd.data -> v_role
      into v_doc_json
    from public.clinic_documents cd
    where cd.clinic_id = p_clinic_id
      and cd.doc_key = 'permissions'
    limit 1;

    if v_doc_json is not null and jsonb_typeof(v_doc_json) = 'array' then
      v_layer2 := array(select jsonb_array_elements_text(v_doc_json));
    else
      v_layer2 := public.default_role_pages(v_role);
    end if;
  end if;

  -- Strict intersection: Layer 1 ∩ Layer 2
  return coalesce(
    array(
      select unnest(v_layer2)
      intersect
      select unnest(v_layer1)
    ),
    array[]::text[]
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. SUPER-ADMIN RPCs (strictly guarded by is_platform_admin())
-- -----------------------------------------------------------------------------

create or replace function public.admin_list_clinics()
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
    select jsonb_agg(row_data order by created_at desc)
    from (
      select jsonb_build_object(
        'id', c.id,
        'name', c.name,
        'city', c.city,
        'phone', c.phone,
        'created_at', c.created_at,
        'owner_email', (
          select cm.email from public.clinic_members cm
          where cm.clinic_id = c.id and cm.role = 'owner' and cm.active = true
          order by cm.created_at asc limit 1
        ),
        'owner_name', (
          select cm.full_name from public.clinic_members cm
          where cm.clinic_id = c.id and cm.role = 'owner' and cm.active = true
          order by cm.created_at asc limit 1
        ),
        'active_staff', (
          select count(*) from public.clinic_members cm
          where cm.clinic_id = c.id and cm.active = true
        ),
        'pending_invites', (
          select count(*) from public.clinic_invites ci
          where ci.clinic_id = c.id and ci.status = 'pending'
        ),
        'plan_id', coalesce(ce.plan_id, 'pro'),
        'plan_name', coalesce(p.name, 'Pro'),
        'custom_pages', ce.custom_pages,
        'max_staff', ce.max_staff,
        'effective_max_staff', coalesce(ce.max_staff, p.max_staff, 100),
        'status', coalesce(ce.status, 'active'),
        'valid_until', ce.valid_until,
        'notes', coalesce(ce.notes, '')
      ) as row_data,
      c.created_at
      from public.clinics c
      left join public.clinic_entitlements ce on ce.clinic_id = c.id
      left join public.plans p on p.id = coalesce(ce.plan_id, 'pro')
    ) sub
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_update_entitlement(
  p_clinic_id uuid,
  p_plan_id text,
  p_custom_pages text[] default null,
  p_max_staff integer default null,
  p_status text default 'active',
  p_valid_until timestamptz default null,
  p_notes text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_admin_email text;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;

  if p_status not in ('trial', 'active', 'suspended') then
    raise exception 'Invalid status: %', p_status;
  end if;

  insert into public.clinic_entitlements (
    clinic_id, plan_id, custom_pages, max_staff, status, valid_until, notes
  )
  values (
    p_clinic_id, p_plan_id, p_custom_pages, p_max_staff, p_status, p_valid_until, coalesce(p_notes, '')
  )
  on conflict (clinic_id) do update
    set plan_id = excluded.plan_id,
        custom_pages = excluded.custom_pages,
        max_staff = excluded.max_staff,
        status = excluded.status,
        valid_until = excluded.valid_until,
        notes = excluded.notes,
        updated_at = now();

  select email into v_admin_email from public.platform_admins where user_id = auth.uid();

  insert into public.audit_logs (clinic_id, actor_id, actor_name, actor_role, action, summary)
  values (
    p_clinic_id, auth.uid(), coalesce(v_admin_email, 'Platform Admin'), 'super_admin',
    'entitlement.updated',
    format('Plan=%s, Status=%s, CustomPages=%s, MaxStaff=%s',
      p_plan_id, p_status,
      case when p_custom_pages is null then 'plan-default' else array_length(p_custom_pages, 1)::text end,
      coalesce(p_max_staff::text, 'plan-default')
    )
  );

  return public.get_clinic_entitlement(p_clinic_id);
end;
$$;

create or replace function public.admin_update_plan(
  p_plan_id text,
  p_name text,
  p_description text,
  p_price_inr integer,
  p_max_staff integer,
  p_enabled_pages text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.plans;
begin
  if not public.is_platform_admin() then
    raise exception 'Platform admin access required.';
  end if;

  update public.plans
     set name = coalesce(nullif(trim(p_name), ''), name),
         description = coalesce(p_description, description),
         price_inr = greatest(0, coalesce(p_price_inr, price_inr)),
         max_staff = greatest(1, coalesce(p_max_staff, max_staff)),
         enabled_pages = coalesce(p_enabled_pages, enabled_pages),
         updated_at = now()
   where id = p_plan_id
   returning * into v_row;

  if not found then
    raise exception 'Plan not found: %', p_plan_id;
  end if;

  return to_jsonb(v_row);
end;
$$;

-- Restrict RPC grants to authenticated users only
revoke all on function public.is_platform_admin() from public, anon;
grant execute on function public.is_platform_admin() to authenticated;

revoke all on function public.get_clinic_entitlement(uuid) from public, anon;
grant execute on function public.get_clinic_entitlement(uuid) to authenticated;

revoke all on function public.admin_list_clinics() from public, anon;
grant execute on function public.admin_list_clinics() to authenticated;

revoke all on function public.admin_update_entitlement(uuid, text, text[], integer, text, timestamptz, text) from public, anon;
grant execute on function public.admin_update_entitlement(uuid, text, text[], integer, text, timestamptz, text) to authenticated;

revoke all on function public.admin_update_plan(text, text, text, integer, integer, text[]) from public, anon;
grant execute on function public.admin_update_plan(text, text, text, integer, integer, text[]) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. ROW-LEVEL SECURITY (RLS)
-- -----------------------------------------------------------------------------

alter table public.platform_admins enable row level security;
alter table public.plans enable row level security;
alter table public.clinic_entitlements enable row level security;

-- platform_admins: users can only see their own row (no listing other admins)
drop policy if exists pa_select_self on public.platform_admins;
create policy pa_select_self on public.platform_admins
  for select to authenticated
  using (user_id = auth.uid());

-- plans: readable by authenticated users (for upgrade/plan badges), editable only by platform admin
drop policy if exists plans_select on public.plans;
create policy plans_select on public.plans
  for select to authenticated
  using (true);

drop policy if exists plans_write_admin on public.plans;
create policy plans_write_admin on public.plans
  for all to authenticated
  using (public.is_platform_admin())
  with check (public.is_platform_admin());

-- clinic_entitlements: readable by clinic members or platform admin, editable only by platform admin
drop policy if exists ent_select on public.clinic_entitlements;
create policy ent_select on public.clinic_entitlements
  for select to authenticated
  using (public.is_clinic_member(clinic_id) or public.is_platform_admin());

drop policy if exists ent_write_admin on public.clinic_entitlements;
create policy ent_write_admin on public.clinic_entitlements
  for all to authenticated
  using (public.is_platform_admin())
  with check (public.is_platform_admin());

-- -----------------------------------------------------------------------------
-- 6. REALTIME PUBLICATION
-- -----------------------------------------------------------------------------

alter table public.clinic_entitlements replica identity full;
alter table public.plans replica identity full;

do $$
begin
  alter publication supabase_realtime add table public.clinic_entitlements;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.plans;
exception when duplicate_object then null;
end $$;
