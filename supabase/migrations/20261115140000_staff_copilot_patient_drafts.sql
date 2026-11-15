-- Issue #182: make patient-record drafts duplicate-aware and attribute staff writes.

create table if not exists public.patient_profile_audit (
  id bigint generated always as identity primary key,
  patient_record_id uuid references public.patient_records(id) on delete set null,
  patient_code text not null,
  actor_user_id uuid references auth.users(id) on delete set null,
  action text not null check (action in ('created', 'updated')),
  changed_fields text[] not null,
  created_at timestamptz not null default now(),
  constraint patient_profile_audit_fields_check check (
    cardinality(changed_fields) > 0
    and changed_fields <@ array['full_name', 'phone', 'email', 'date_of_birth', 'gender']::text[]
  )
);

alter table public.patient_profile_audit enable row level security;
revoke all on table public.patient_profile_audit from public, anon, authenticated;

create index if not exists patient_profile_audit_patient_created_idx
  on public.patient_profile_audit (patient_record_id, created_at desc);

create or replace function public.staff_find_patient_contact_matches(
  p_phone text default null,
  p_email text default null,
  p_exclude_patient_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_phone text := nullif(public.normalize_phone(coalesce(p_phone, '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_matches jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if v_phone is null and v_email is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_contact');
  end if;
  if v_phone is not null and length(v_phone) not between 6 and 15 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', patient.id,
    'patient_code', patient.patient_code,
    'full_name', patient.full_name,
    'phone', patient.phone,
    'email', patient.email
  ) order by lower(patient.full_name), patient.id), '[]'::jsonb)
    into v_matches
    from public.patient_records patient
   where (p_exclude_patient_id is null or patient.id <> p_exclude_patient_id)
     and ((v_phone is not null and public.normalize_phone(patient.phone) = v_phone)
       or (v_email is not null and lower(btrim(coalesce(patient.email, ''))) = v_email));

  return jsonb_build_object('ok', true, 'matches', v_matches);
end;
$$;
revoke execute on function public.staff_find_patient_contact_matches(text, text, uuid) from public, anon;
grant execute on function public.staff_find_patient_contact_matches(text, text, uuid) to authenticated;

-- Recreate the staff create wrapper so draft-confirmed creates carry the actor.
create or replace function public.staff_create_patient_profile(
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_date_of_birth date default null,
  p_gender text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_id uuid;
  v_patient jsonb;
  v_gender text := nullif(lower(btrim(coalesce(p_gender, ''))), '');
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_date_of_birth is not null and (p_date_of_birth > current_date or p_date_of_birth < date '1900-01-01') then
    return jsonb_build_object('ok', false, 'code', 'invalid_dob');
  end if;
  if v_gender is not null and v_gender not in ('male', 'female', 'other') then
    return jsonb_build_object('ok', false, 'code', 'invalid_gender');
  end if;

  v_result := public.staff_create_patient_record(p_full_name, p_phone, p_email);
  if v_result ->> 'ok' is distinct from 'true' then
    return v_result;
  end if;
  v_id := (v_result -> 'record' ->> 'id')::uuid;

  update public.patient_records
     set date_of_birth = p_date_of_birth,
         gender = v_gender,
         updated_at = now()
   where id = v_id;
  select jsonb_build_object(
    'id', patient.id, 'patient_code', patient.patient_code, 'full_name', patient.full_name,
    'phone', patient.phone, 'email', patient.email, 'date_of_birth', patient.date_of_birth,
    'gender', patient.gender, 'created_at', patient.created_at, 'updated_at', patient.updated_at
  ) into v_patient
    from public.patient_records patient
   where patient.id = v_id;

  insert into public.patient_profile_audit (patient_record_id, patient_code, actor_user_id, action, changed_fields)
  values (v_id, v_patient ->> 'patient_code', auth.uid(), 'created',
          array['full_name', 'phone'] ||
          case when nullif(btrim(coalesce(p_email, '')), '') is not null then array['email']::text[] else array[]::text[] end ||
          case when p_date_of_birth is not null then array['date_of_birth']::text[] else array[]::text[] end ||
          case when v_gender is not null then array['gender']::text[] else array[]::text[] end);

  return jsonb_build_object('ok', true, 'record', v_patient);
end;
$$;
revoke execute on function public.staff_create_patient_profile(text, text, text, date, text) from public, anon;
grant execute on function public.staff_create_patient_profile(text, text, text, date, text) to authenticated;

-- Updates re-check duplicate contacts under the same locks used by creates.
-- This closes the draft/confirm race without silently merging records.
create or replace function public.update_patient_profile(
  p_patient_id uuid,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_date_of_birth date default null,
  p_gender text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.patient_records%rowtype;
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_gender text := nullif(lower(btrim(coalesce(p_gender, ''))), '');
  v_norm_phone text;
  v_matches jsonb;
  v_changed text[] := array[]::text[];
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  select * into v_existing
    from public.patient_records
   where id = p_patient_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
  if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then return jsonb_build_object('ok', false, 'code', 'invalid_email'); end if;
  if p_date_of_birth is not null and (p_date_of_birth > current_date or p_date_of_birth < date '1900-01-01') then return jsonb_build_object('ok', false, 'code', 'invalid_dob'); end if;
  if v_gender is not null and v_gender not in ('male', 'female', 'other') then return jsonb_build_object('ok', false, 'code', 'invalid_gender'); end if;

  if public.normalize_phone(v_existing.phone) is distinct from public.normalize_phone(v_phone)
     or lower(btrim(coalesce(v_existing.email, ''))) is distinct from coalesce(v_email, '') then
    v_norm_phone := public.normalize_phone(v_phone);
    perform pg_advisory_xact_lock(hashtext('patient-phone:' || v_norm_phone)::bigint);
    if v_email is not null then
      perform pg_advisory_xact_lock(hashtext('patient-email:' || v_email)::bigint);
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', patient.id, 'patient_code', patient.patient_code, 'full_name', patient.full_name,
      'phone', patient.phone, 'email', patient.email
    ) order by lower(patient.full_name), patient.id), '[]'::jsonb)
      into v_matches
      from public.patient_records patient
     where patient.id <> p_patient_id
       and (public.normalize_phone(patient.phone) = v_norm_phone
         or (v_email is not null and lower(btrim(coalesce(patient.email, ''))) = v_email));
    if jsonb_array_length(v_matches) > 0 then
      return jsonb_build_object('ok', false, 'code', 'duplicate_contact', 'matches', v_matches);
    end if;
  end if;

  if v_existing.full_name is distinct from v_full_name then v_changed := array_append(v_changed, 'full_name'); end if;
  if v_existing.phone is distinct from v_phone then v_changed := array_append(v_changed, 'phone'); end if;
  if lower(btrim(coalesce(v_existing.email, ''))) is distinct from coalesce(v_email, '') then v_changed := array_append(v_changed, 'email'); end if;
  if v_existing.date_of_birth is distinct from p_date_of_birth then v_changed := array_append(v_changed, 'date_of_birth'); end if;
  if coalesce(v_existing.gender, '') is distinct from coalesce(v_gender, '') then v_changed := array_append(v_changed, 'gender'); end if;

  update public.patient_records
     set full_name = v_full_name,
         phone = v_phone,
         email = v_email,
         date_of_birth = p_date_of_birth,
         gender = v_gender,
         updated_at = now()
   where id = p_patient_id;

  if cardinality(v_changed) > 0 then
    insert into public.patient_profile_audit (patient_record_id, patient_code, actor_user_id, action, changed_fields)
    values (p_patient_id, v_existing.patient_code, auth.uid(), 'updated', v_changed);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.update_patient_profile(uuid, text, text, text, date, text) from public, anon;
grant execute on function public.update_patient_profile(uuid, text, text, text, date, text) to authenticated;
