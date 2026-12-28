-- =============================================================================
-- ClinicOS — Supabase Schema, RBAC, Row-Level Security (RLS) & Realtime Setup
-- =============================================================================
-- Run this entire file in: Supabase Dashboard -> SQL Editor -> New Query -> Run
-- Safe to re-run (uses IF NOT EXISTS / CREATE OR REPLACE / idempotent guards).
--
-- Roles supported:
--   owner     : Full control over clinic, billing, settings, team, & audit logs
--   manager   : Operations, staff, invites (non-owner), billing, expenses, reports
--   doctor    : Patients, appointments, clinical records, Rx, documents, queue, tasks
--   reception : Patients, appointments, queue, waitlist, CRM, billing, tasks, consents
--   staff     : Operational view + queue/task updates + read SOPs/inventory/services
-- =============================================================================

-- Extensions
create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

create table if not exists public.clinics (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  city text not null default '',
  phone text not null default '',
  owner_user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.clinic_members (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null default '',
  role text not null check (role in ('owner', 'manager', 'doctor', 'reception', 'staff')),
  active boolean not null default true,
  linked_staff_id text,
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (clinic_id, user_id)
);

create index if not exists idx_clinic_members_user on public.clinic_members(user_id) where active;
create index if not exists idx_clinic_members_clinic on public.clinic_members(clinic_id);

create table if not exists public.clinic_invites (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  email text not null,
  full_name text not null default '',
  role text not null check (role in ('owner', 'manager', 'doctor', 'reception', 'staff')),
  token uuid not null default gen_random_uuid(),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'revoked')),
  expires_at timestamptz not null default (now() + interval '14 days'),
  created_by uuid references auth.users(id) on delete set null,
  accepted_by uuid references auth.users(id) on delete set null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_clinic_invites_email on public.clinic_invites(lower(email)) where status = 'pending';
create index if not exists idx_clinic_invites_clinic on public.clinic_invites(clinic_id);

-- Singleton clinic config documents (profile, website, growthTargets)
create table if not exists public.clinic_documents (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  doc_key text not null check (doc_key in ('profile', 'website', 'growthTargets')),
  data jsonb not null default '{}'::jsonb,
  version integer not null default 1,
  updated_by uuid references auth.users(id) on delete set null,
  updated_by_name text not null default '',
  updated_at timestamptz not null default now(),
  unique (clinic_id, doc_key)
);

create index if not exists idx_clinic_documents_clinic on public.clinic_documents(clinic_id);

-- Normalized per-record storage for all 20 ClinicOS collections
create table if not exists public.clinic_records (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  collection text not null check (collection in (
    'patients',
    'staff',
    'services',
    'appointments',
    'tasks',
    'bills',
    'expenses',
    'sops',
    'dayClosings',
    'clinicalRecords',
    'prescriptions',
    'leads',
    'queue',
    'campaigns',
    'consents',
    'inventory',
    'documents',
    'staffLeaves',
    'waitlist',
    'contactLogs'
  )),
  record_id text not null,
  data jsonb not null default '{}'::jsonb,
  version integer not null default 1,
  deleted_at timestamptz,
  updated_by uuid references auth.users(id) on delete set null,
  updated_by_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (clinic_id, collection, record_id)
);

create index if not exists idx_clinic_records_clinic_col on public.clinic_records(clinic_id, collection) where deleted_at is null;
create index if not exists idx_clinic_records_updated on public.clinic_records(clinic_id, updated_at desc);

-- Append-only audit log for owners & managers
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  actor_name text not null default '',
  actor_role text not null default '',
  action text not null,
  collection text,
  record_id text,
  summary text not null default '',
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_logs_clinic_created on public.audit_logs(clinic_id, created_at desc);

-- -----------------------------------------------------------------------------
-- 2. UPDATED_AT & VERSION TRIGGERS
-- -----------------------------------------------------------------------------

create or replace function public.tg_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.tg_bump_version()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    new.version := coalesce(old.version, 0) + 1;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_clinics_touch on public.clinics;
create trigger trg_clinics_touch
  before update on public.clinics
  for each row execute function public.tg_touch_updated_at();

drop trigger if exists trg_clinic_members_touch on public.clinic_members;
create trigger trg_clinic_members_touch
  before update on public.clinic_members
  for each row execute function public.tg_touch_updated_at();

drop trigger if exists trg_clinic_documents_ver on public.clinic_documents;
create trigger trg_clinic_documents_ver
  before update on public.clinic_documents
  for each row execute function public.tg_bump_version();

drop trigger if exists trg_clinic_records_ver on public.clinic_records;
create trigger trg_clinic_records_ver
  before update on public.clinic_records
  for each row execute function public.tg_bump_version();

-- Prevent removing or demoting the last active owner of a clinic
create or replace function public.tg_protect_last_owner()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  remaining_owners integer;
begin
  if (tg_op = 'DELETE' and old.role = 'owner' and old.active)
     or (tg_op = 'UPDATE' and old.role = 'owner' and old.active and (new.role <> 'owner' or not new.active)) then
    select count(*) into remaining_owners
    from public.clinic_members
    where clinic_id = old.clinic_id
      and role = 'owner'
      and active
      and id <> old.id;
    if remaining_owners = 0 then
      raise exception 'Cannot remove or demote the last active clinic owner.';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

drop trigger if exists trg_protect_last_owner on public.clinic_members;
create trigger trg_protect_last_owner
  before update or delete on public.clinic_members
  for each row execute function public.tg_protect_last_owner();

-- -----------------------------------------------------------------------------
-- 3. SECURITY DEFINER HELPER FUNCTIONS (non-recursive RLS checks)
-- -----------------------------------------------------------------------------

create or replace function public.get_clinic_role(p_clinic_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select cm.role
  from public.clinic_members cm
  where cm.clinic_id = p_clinic_id
    and cm.user_id = auth.uid()
    and cm.active = true
  limit 1;
$$;

create or replace function public.is_clinic_member(p_clinic_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.get_clinic_role(p_clinic_id) is not null;
$$;

create or replace function public.is_clinic_admin(p_clinic_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.get_clinic_role(p_clinic_id) in ('owner', 'manager');
$$;

create or replace function public.can_write_collection(p_clinic_id uuid, p_collection text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  v_role := public.get_clinic_role(p_clinic_id);
  if v_role is null then
    return false;
  end if;

  if v_role in ('owner', 'manager') then
    return true;
  end if;

  if v_role = 'doctor' then
    return p_collection in (
      'patients', 'appointments', 'queue', 'tasks',
      'clinicalRecords', 'prescriptions', 'documents',
      'consents', 'contactLogs', 'waitlist', 'staffLeaves'
    );
  end if;

  if v_role = 'reception' then
    return p_collection in (
      'patients', 'appointments', 'queue', 'waitlist',
      'contactLogs', 'leads', 'bills', 'tasks', 'consents', 'campaigns'
    );
  end if;

  if v_role = 'staff' then
    return p_collection in ('queue', 'tasks', 'inventory', 'waitlist', 'contactLogs');
  end if;

  return false;
end;
$$;

create or replace function public.can_read_collection(p_clinic_id uuid, p_collection text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  v_role := public.get_clinic_role(p_clinic_id);
  if v_role is null then
    return false;
  end if;

  if v_role in ('owner', 'manager') then
    return true;
  end if;

  -- Restrict sensitive financial closing/expenses from non-admin staff
  if v_role = 'doctor' then
    return p_collection not in ('expenses', 'dayClosings', 'campaigns');
  end if;

  if v_role = 'reception' then
    return p_collection not in ('clinicalRecords', 'prescriptions', 'expenses', 'dayClosings');
  end if;

  if v_role = 'staff' then
    return p_collection in (
      'patients', 'appointments', 'queue', 'waitlist', 'tasks',
      'sops', 'services', 'staff', 'staffLeaves', 'inventory'
    );
  end if;

  return false;
end;
$$;

create or replace function public.can_write_document(p_clinic_id uuid, p_doc_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.get_clinic_role(p_clinic_id) = 'owner' then true
    when public.get_clinic_role(p_clinic_id) = 'manager' then p_doc_key in ('profile', 'website', 'growthTargets')
    else false
  end;
$$;

-- -----------------------------------------------------------------------------
-- 4. RPC FUNCTIONS (onboarding, invites, bulk migration)
-- -----------------------------------------------------------------------------

create or replace function public.bootstrap_clinic(
  p_name text,
  p_city text default '',
  p_phone text default '',
  p_owner_name text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text := coalesce(lower(auth.jwt() ->> 'email'), '');
  v_name text := nullif(trim(p_name), '');
  v_owner_name text := coalesce(nullif(trim(p_owner_name), ''), split_part(v_email, '@', 1), 'Owner');
  v_clinic public.clinics;
begin
  if v_uid is null then
    raise exception 'Authentication required.';
  end if;
  if v_name is null then
    raise exception 'Clinic name is required.';
  end if;

  insert into public.clinics (name, city, phone, owner_user_id)
  values (v_name, coalesce(trim(p_city), ''), coalesce(trim(p_phone), ''), v_uid)
  returning * into v_clinic;

  insert into public.clinic_members (clinic_id, user_id, email, full_name, role, active, invited_by)
  values (v_clinic.id, v_uid, v_email, v_owner_name, 'owner', true, v_uid);

  insert into public.clinic_documents (clinic_id, doc_key, data, updated_by, updated_by_name)
  values
    (v_clinic.id, 'profile', jsonb_build_object(
      'clinic', v_clinic.name,
      'owner', v_owner_name,
      'phone', v_clinic.phone,
      'city', v_clinic.city
    ), v_uid, v_owner_name),
    (v_clinic.id, 'website', jsonb_build_object(
      'tagline', 'Compassionate care. Conveniently connected.',
      'headline', 'Quality care, centred around you',
      'about', 'Welcome to our clinic. Book appointments and explore our services.',
      'theme', 'blue',
      'publicPhone', v_clinic.phone,
      'email', '',
      'address', '',
      'bookingEnabled', true
    ), v_uid, v_owner_name),
    (v_clinic.id, 'growthTargets', jsonb_build_object(
      'monthlyCollections', 0,
      'newEnquiries', 0,
      'completedVisits', 0,
      'conversionRate', 0
    ), v_uid, v_owner_name)
  on conflict (clinic_id, doc_key) do nothing;

  insert into public.audit_logs (clinic_id, actor_id, actor_name, actor_role, action, summary)
  values (v_clinic.id, v_uid, v_owner_name, 'owner', 'clinic.created', 'Created clinic workspace: ' || v_clinic.name);

  return to_jsonb(v_clinic);
end;
$$;

create or replace function public.accept_pending_invites()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_inv record;
  v_count integer := 0;
  v_name text;
begin
  if v_uid is null or v_email = '' then
    return 0;
  end if;

  for v_inv in
    select *
    from public.clinic_invites
    where lower(email) = v_email
      and status = 'pending'
      and expires_at > now()
    for update
  loop
    v_name := coalesce(nullif(trim(v_inv.full_name), ''), split_part(v_email, '@', 1));

    insert into public.clinic_members (clinic_id, user_id, email, full_name, role, active, invited_by)
    values (v_inv.clinic_id, v_uid, v_email, v_name, v_inv.role, true, v_inv.created_by)
    on conflict (clinic_id, user_id) do update
      set active = true,
          role = case when public.clinic_members.role = 'owner' then 'owner' else excluded.role end,
          email = excluded.email,
          updated_at = now();

    update public.clinic_invites
      set status = 'accepted',
          accepted_by = v_uid,
          accepted_at = now()
      where id = v_inv.id;

    insert into public.audit_logs (clinic_id, actor_id, actor_name, actor_role, action, summary)
    values (v_inv.clinic_id, v_uid, v_name, v_inv.role, 'invite.accepted', v_email || ' joined as ' || v_inv.role);

    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

-- Atomic bulk sync helper for migrating local data / restoring backups into Supabase
create or replace function public.bulk_sync_clinic(
  p_clinic_id uuid,
  p_docs jsonb default '{}'::jsonb,
  p_records jsonb default '[]'::jsonb,
  p_replace_existing boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_name text;
  v_doc_key text;
  v_doc_val jsonb;
  v_rec jsonb;
  v_doc_count integer := 0;
  v_rec_count integer := 0;
begin
  v_role := public.get_clinic_role(p_clinic_id);
  if v_role not in ('owner', 'manager') then
    raise exception 'Only owners or managers can run bulk sync.';
  end if;

  if p_replace_existing and v_role <> 'owner' then
    raise exception 'Only the clinic owner can replace existing cloud data.';
  end if;

  select full_name into v_name
  from public.clinic_members
  where clinic_id = p_clinic_id and user_id = v_uid
  limit 1;
  v_name := coalesce(v_name, '');

  if p_replace_existing then
    update public.clinic_records
      set deleted_at = now(), updated_by = v_uid, updated_by_name = v_name
      where clinic_id = p_clinic_id and deleted_at is null;
  end if;

  for v_doc_key, v_doc_val in select key, value from jsonb_each(coalesce(p_docs, '{}'::jsonb))
  loop
    if v_doc_key in ('profile', 'website', 'growthTargets') then
      insert into public.clinic_documents (clinic_id, doc_key, data, updated_by, updated_by_name)
      values (p_clinic_id, v_doc_key, v_doc_val, v_uid, v_name)
      on conflict (clinic_id, doc_key) do update
        set data = excluded.data,
            updated_by = excluded.updated_by,
            updated_by_name = excluded.updated_by_name;
      v_doc_count := v_doc_count + 1;
    end if;
  end loop;

  for v_rec in select value from jsonb_array_elements(coalesce(p_records, '[]'::jsonb))
  loop
    if v_rec ? 'collection' and v_rec ? 'record_id' and v_rec ? 'data' then
      insert into public.clinic_records (clinic_id, collection, record_id, data, deleted_at, updated_by, updated_by_name)
      values (
        p_clinic_id,
        v_rec ->> 'collection',
        v_rec ->> 'record_id',
        v_rec -> 'data',
        null,
        v_uid,
        v_name
      )
      on conflict (clinic_id, collection, record_id) do update
        set data = excluded.data,
            deleted_at = null,
            updated_by = excluded.updated_by,
            updated_by_name = excluded.updated_by_name;
      v_rec_count := v_rec_count + 1;
    end if;
  end loop;

  insert into public.audit_logs (clinic_id, actor_id, actor_name, actor_role, action, summary)
  values (
    p_clinic_id, v_uid, v_name, v_role,
    case when p_replace_existing then 'sync.replace' else 'sync.bulk_import' end,
    format('Synced %s docs and %s records', v_doc_count, v_rec_count)
  );

  return jsonb_build_object('docs', v_doc_count, 'records', v_rec_count);
end;
$$;

-- Restrict RPC execution to authenticated users only
revoke all on function public.bootstrap_clinic(text, text, text, text) from public, anon;
grant execute on function public.bootstrap_clinic(text, text, text, text) to authenticated;

revoke all on function public.accept_pending_invites() from public, anon;
grant execute on function public.accept_pending_invites() to authenticated;

revoke all on function public.bulk_sync_clinic(uuid, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.bulk_sync_clinic(uuid, jsonb, jsonb, boolean) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. ROW-LEVEL SECURITY (RLS) POLICIES
-- -----------------------------------------------------------------------------

alter table public.clinics enable row level security;
alter table public.clinic_members enable row level security;
alter table public.clinic_invites enable row level security;
alter table public.clinic_documents enable row level security;
alter table public.clinic_records enable row level security;
alter table public.audit_logs enable row level security;

-- clinics
drop policy if exists clinics_select on public.clinics;
create policy clinics_select on public.clinics
  for select to authenticated
  using (public.is_clinic_member(id));

drop policy if exists clinics_update on public.clinics;
create policy clinics_update on public.clinics
  for update to authenticated
  using (public.is_clinic_admin(id))
  with check (public.is_clinic_admin(id));

-- clinic_members
drop policy if exists members_select on public.clinic_members;
create policy members_select on public.clinic_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_clinic_member(clinic_id));

drop policy if exists members_insert on public.clinic_members;
create policy members_insert on public.clinic_members
  for insert to authenticated
  with check (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  );

drop policy if exists members_update on public.clinic_members;
create policy members_update on public.clinic_members
  for update to authenticated
  using (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
    or (user_id = auth.uid())
  )
  with check (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
    or (user_id = auth.uid() and role = public.get_clinic_role(clinic_id) and active = true)
  );

drop policy if exists members_delete on public.clinic_members;
create policy members_delete on public.clinic_members
  for delete to authenticated
  using (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  );

-- clinic_invites
drop policy if exists invites_select on public.clinic_invites;
create policy invites_select on public.clinic_invites
  for select to authenticated
  using (
    public.is_clinic_admin(clinic_id)
    or lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );

drop policy if exists invites_insert on public.clinic_invites;
create policy invites_insert on public.clinic_invites
  for insert to authenticated
  with check (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  );

drop policy if exists invites_update on public.clinic_invites;
create policy invites_update on public.clinic_invites
  for update to authenticated
  using (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  )
  with check (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  );

drop policy if exists invites_delete on public.clinic_invites;
create policy invites_delete on public.clinic_invites
  for delete to authenticated
  using (
    public.get_clinic_role(clinic_id) = 'owner'
    or (public.get_clinic_role(clinic_id) = 'manager' and role in ('doctor', 'reception', 'staff'))
  );

-- clinic_documents
drop policy if exists docs_select on public.clinic_documents;
create policy docs_select on public.clinic_documents
  for select to authenticated
  using (public.is_clinic_member(clinic_id));

drop policy if exists docs_insert on public.clinic_documents;
create policy docs_insert on public.clinic_documents
  for insert to authenticated
  with check (public.can_write_document(clinic_id, doc_key));

drop policy if exists docs_update on public.clinic_documents;
create policy docs_update on public.clinic_documents
  for update to authenticated
  using (public.can_write_document(clinic_id, doc_key))
  with check (public.can_write_document(clinic_id, doc_key));

drop policy if exists docs_delete on public.clinic_documents;
create policy docs_delete on public.clinic_documents
  for delete to authenticated
  using (public.get_clinic_role(clinic_id) = 'owner');

-- clinic_records
drop policy if exists records_select on public.clinic_records;
create policy records_select on public.clinic_records
  for select to authenticated
  using (public.can_read_collection(clinic_id, collection));

drop policy if exists records_insert on public.clinic_records;
create policy records_insert on public.clinic_records
  for insert to authenticated
  with check (public.can_write_collection(clinic_id, collection));

drop policy if exists records_update on public.clinic_records;
create policy records_update on public.clinic_records
  for update to authenticated
  using (public.can_write_collection(clinic_id, collection))
  with check (public.can_write_collection(clinic_id, collection));

drop policy if exists records_delete on public.clinic_records;
create policy records_delete on public.clinic_records
  for delete to authenticated
  using (public.get_clinic_role(clinic_id) = 'owner');

-- audit_logs (append-only for members, readable by owner & manager)
drop policy if exists audit_select on public.audit_logs;
create policy audit_select on public.audit_logs
  for select to authenticated
  using (public.is_clinic_admin(clinic_id));

drop policy if exists audit_insert on public.audit_logs;
create policy audit_insert on public.audit_logs
  for insert to authenticated
  with check (public.is_clinic_member(clinic_id) and actor_id = auth.uid());

-- -----------------------------------------------------------------------------
-- 6. REALTIME PUBLICATION
-- -----------------------------------------------------------------------------

alter table public.clinic_records replica identity full;
alter table public.clinic_documents replica identity full;
alter table public.clinic_members replica identity full;
alter table public.clinic_invites replica identity full;

do $$
begin
  alter publication supabase_realtime add table public.clinic_records;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.clinic_documents;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.clinic_members;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.clinic_invites;
exception when duplicate_object then null;
end $$;

-- -----------------------------------------------------------------------------
-- 7. OPTIONAL: PRIVATE STORAGE BUCKET FOR CLINICAL DOCUMENTS / ATTACHMENTS
-- -----------------------------------------------------------------------------
-- Uncomment below if you want to store uploaded PDFs/images per clinic:
--
-- insert into storage.buckets (id, name, public)
-- values ('clinic-files', 'clinic-files', false)
-- on conflict (id) do nothing;
--
-- create policy "clinic_files_read" on storage.objects
--   for select to authenticated
--   using (bucket_id = 'clinic-files' and public.is_clinic_member((storage.foldername(name))[1]::uuid));
--
-- create policy "clinic_files_write" on storage.objects
--   for insert to authenticated
--   with check (bucket_id = 'clinic-files' and public.is_clinic_member((storage.foldername(name))[1]::uuid));
--
-- create policy "clinic_files_delete" on storage.objects
--   for delete to authenticated
--   using (bucket_id = 'clinic-files' and public.is_clinic_admin((storage.foldername(name))[1]::uuid));
