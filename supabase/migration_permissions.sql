-- =============================================================================
-- ClinicOS — Owner-Managed Feature Permissions Migration (Safe & Idempotent)
-- =============================================================================
-- Run this in Supabase Dashboard -> SQL Editor -> New Query -> Run
--
-- Adds:
--   1. public.clinic_members.allowed_pages (per-member custom feature override)
--   2. Trigger so ONLY clinic Owners can change allowed_pages
--   3. 'permissions' doc_key in public.clinic_documents (Owner-managed role defaults)
--   4. Database-level RLS updates so hidden features are blocked at the API layer too
-- =============================================================================

-- 1. Add per-member allowed_pages column (NULL = use clinic role default)
alter table public.clinic_members
  add column if not exists allowed_pages text[];

-- 2. Allow 'permissions' key in public.clinic_documents
do $$
declare
  r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.clinic_documents'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%doc_key%'
  loop
    execute format('alter table public.clinic_documents drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.clinic_documents
  add constraint clinic_documents_doc_key_check
  check (doc_key in ('profile', 'website', 'growthTargets', 'permissions'));

-- 3. Protect allowed_pages so ONLY an active clinic Owner can assign/change features
create or replace function public.tg_protect_allowed_pages()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null
     and new.allowed_pages is distinct from old.allowed_pages
     and public.get_clinic_role(old.clinic_id) <> 'owner' then
    raise exception 'Only the clinic owner can change assigned features.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_allowed_pages on public.clinic_members;
create trigger trg_protect_allowed_pages
  before update on public.clinic_members
  for each row execute function public.tg_protect_allowed_pages();

-- 4. Lock writing of 'permissions' document strictly to Owner
create or replace function public.can_write_document(p_clinic_id uuid, p_doc_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.get_clinic_role(p_clinic_id) = 'owner' then true
    when p_doc_key = 'permissions' then false
    when public.get_clinic_role(p_clinic_id) = 'manager'
      and p_doc_key in ('profile', 'website', 'growthTargets') then true
    else false
  end;
$$;

-- 5. Default role page templates (kept in sync with supabase-sync.js)
create or replace function public.default_role_pages(p_role text)
returns text[]
language sql
immutable
as $$
  select case p_role
    when 'owner' then array[
      'Overview','Owner Command','Growth Engine','Patients','Appointments',
      'Clinical','Documents','Prescriptions','Calendar','Queue','CRM',
      'AI Desk','Inventory','Website','Services','Staff','Tasks & SOPs',
      'Billing','Expenses','Day Closing','Reports','Settings'
    ]
    when 'manager' then array[
      'Overview','Patients','Appointments','Calendar','Queue','CRM',
      'Inventory','Services','Staff','Tasks & SOPs',
      'Billing','Expenses','Day Closing','Reports'
    ]
    when 'doctor' then array[
      'Overview','Patients','Appointments','Clinical','Documents',
      'Prescriptions','Calendar','Queue','Tasks & SOPs'
    ]
    when 'reception' then array[
      'Overview','Patients','Appointments','Calendar','Queue',
      'CRM','Billing','Tasks & SOPs'
    ]
    when 'staff' then array[
      'Overview','Queue','Tasks & SOPs','Inventory','Services'
    ]
    else array[]::text[]
  end;
$$;

-- 6. Resolve effective pages for the currently signed-in member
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

  if v_role = 'owner' then
    return public.default_role_pages('owner');
  end if;

  if v_custom is not null then
    return v_custom;
  end if;

  select cd.data -> v_role
    into v_doc_json
  from public.clinic_documents cd
  where cd.clinic_id = p_clinic_id
    and cd.doc_key = 'permissions'
  limit 1;

  if v_doc_json is not null and jsonb_typeof(v_doc_json) = 'array' then
    return array(select jsonb_array_elements_text(v_doc_json));
  end if;

  return public.default_role_pages(v_role);
end;
$$;

create or replace function public.member_has_any_page(p_clinic_id uuid, p_pages text[])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.get_member_allowed_pages(p_clinic_id) && p_pages;
$$;

-- 7. Enforce Owner-assigned feature permissions at the database RLS layer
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

  if v_role = 'owner' then
    return true;
  end if;

  return case p_collection
    when 'patients' then public.member_has_any_page(p_clinic_id, array['Patients','Appointments','Calendar','Queue','Clinical','Documents','Prescriptions','CRM','Billing','Owner Command','Growth Engine','Reports','Settings'])
    when 'appointments' then public.member_has_any_page(p_clinic_id, array['Appointments','Calendar','Queue','Patients','Owner Command','Growth Engine','Reports','AI Desk','Overview'])
    when 'waitlist' then public.member_has_any_page(p_clinic_id, array['Appointments','Calendar','Queue','Patients'])
    when 'queue' then public.member_has_any_page(p_clinic_id, array['Queue','Appointments','Calendar','Owner Command','Overview'])
    when 'clinicalRecords' then public.member_has_any_page(p_clinic_id, array['Clinical','Documents','Prescriptions','Patients','Owner Command'])
    when 'prescriptions' then public.member_has_any_page(p_clinic_id, array['Prescriptions','Clinical','Patients','Owner Command'])
    when 'documents' then public.member_has_any_page(p_clinic_id, array['Documents','Clinical','Patients'])
    when 'bills' then public.member_has_any_page(p_clinic_id, array['Billing','Day Closing','Reports','Owner Command','Growth Engine','Patients'])
    when 'expenses' then public.member_has_any_page(p_clinic_id, array['Expenses','Day Closing','Reports','Owner Command','Growth Engine'])
    when 'dayClosings' then public.member_has_any_page(p_clinic_id, array['Day Closing','Reports','Owner Command'])
    when 'leads' then public.member_has_any_page(p_clinic_id, array['CRM','Growth Engine','AI Desk','Owner Command','Reports'])
    when 'campaigns' then public.member_has_any_page(p_clinic_id, array['CRM','Growth Engine','Owner Command'])
    when 'contactLogs' then public.member_has_any_page(p_clinic_id, array['Patients','CRM','Appointments','Queue'])
    when 'inventory' then public.member_has_any_page(p_clinic_id, array['Inventory','Owner Command','Reports'])
    when 'services' then public.member_has_any_page(p_clinic_id, array['Services','Appointments','Calendar','Billing','Website','Owner Command','Growth Engine'])
    when 'staff' then public.member_has_any_page(p_clinic_id, array['Staff','Appointments','Calendar','Queue','Tasks & SOPs','Clinical','Prescriptions','Owner Command','Overview'])
    when 'staffLeaves' then public.member_has_any_page(p_clinic_id, array['Staff','Appointments','Calendar','Owner Command'])
    when 'tasks' then public.member_has_any_page(p_clinic_id, array['Tasks & SOPs','Owner Command','Overview'])
    when 'sops' then public.member_has_any_page(p_clinic_id, array['Tasks & SOPs','Owner Command'])
    when 'consents' then public.member_has_any_page(p_clinic_id, array['Patients','Clinical','Documents','Settings'])
    else false
  end;
end;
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

  if v_role = 'owner' then
    return true;
  end if;

  -- Check effective page access assigned by Owner
  return case p_collection
    when 'patients' then public.member_has_any_page(p_clinic_id, array['Patients','Appointments','Queue','CRM'])
    when 'appointments' then public.member_has_any_page(p_clinic_id, array['Appointments','Calendar','Queue'])
    when 'waitlist' then public.member_has_any_page(p_clinic_id, array['Appointments','Queue'])
    when 'queue' then public.member_has_any_page(p_clinic_id, array['Queue','Appointments'])
    when 'clinicalRecords' then public.member_has_any_page(p_clinic_id, array['Clinical'])
    when 'prescriptions' then public.member_has_any_page(p_clinic_id, array['Prescriptions','Clinical'])
    when 'documents' then public.member_has_any_page(p_clinic_id, array['Documents','Clinical'])
    when 'bills' then public.member_has_any_page(p_clinic_id, array['Billing'])
    when 'expenses' then public.member_has_any_page(p_clinic_id, array['Expenses'])
    when 'dayClosings' then public.member_has_any_page(p_clinic_id, array['Day Closing'])
    when 'leads' then public.member_has_any_page(p_clinic_id, array['CRM','Growth Engine'])
    when 'campaigns' then public.member_has_any_page(p_clinic_id, array['CRM','Growth Engine'])
    when 'contactLogs' then public.member_has_any_page(p_clinic_id, array['Patients','CRM','Appointments'])
    when 'inventory' then public.member_has_any_page(p_clinic_id, array['Inventory'])
    when 'services' then public.member_has_any_page(p_clinic_id, array['Services'])
    when 'staff' then public.member_has_any_page(p_clinic_id, array['Staff'])
    when 'staffLeaves' then public.member_has_any_page(p_clinic_id, array['Staff'])
    when 'tasks' then public.member_has_any_page(p_clinic_id, array['Tasks & SOPs'])
    when 'sops' then public.member_has_any_page(p_clinic_id, array['Tasks & SOPs'])
    when 'consents' then public.member_has_any_page(p_clinic_id, array['Patients','Clinical','Settings'])
    else false
  end;
end;
$$;
