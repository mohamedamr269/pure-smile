-- Reusable patient records for receptionist workflows (issue #15).
--
-- Scope boundary:
--   * Staff-only reusable patient records with booking contact details ONLY:
--     full_name, phone, email.
--   * Clinical history, diagnoses, treatment plans, and staff notes are
--     deliberately excluded.
--   * Guarded by RLS: is_staff() is the policy gate (shared by receptionist
--     and clinic administrator). Anonymous visitors and non-staff authenticated
--     users are refused all read/write operations.
--   * Existing legacy appointments remain unmerged (patient_record_id is null)
--     until staff reviews and confirms a clear match.
--   * When an online booking occurs:
--       - No match -> create new record and link appointment.
--       - Unambiguous match (matching phone and clear matching name) ->
--         link appointment to existing record.
--       - Ambiguous match (matching phone with different name, or multiple
--         matching records) -> create separate record, link appointment,
--         and surface candidate in patient_candidate_reviews for later
--         receptionist review. Ambiguous matches are NEVER auto-merged.

-- ---------------------------------------------------------------------------
-- 1. Patient Records Table
-- ---------------------------------------------------------------------------
create table if not exists public.patient_records (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(btrim(full_name)) >= 2),
  phone text not null check (length(btrim(phone)) >= 6),
  email text check (email is null or email = '' or email ~* '^[^@]+@[^@]+\.[^@]+$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_patient_records_phone on public.patient_records (phone);
create index if not exists idx_patient_records_name on public.patient_records (lower(full_name));

alter table public.patient_records enable row level security;
revoke all on table public.patient_records from anon, authenticated;
grant select, insert, update, delete on table public.patient_records to authenticated;

drop policy if exists "Staff manage patient records" on public.patient_records;
create policy "Staff manage patient records"
  on public.patient_records for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------------------------------------------------------------------------
-- 2. Link Appointments to Patient Records
-- ---------------------------------------------------------------------------
alter table public.appointments
  add column if not exists patient_record_id uuid references public.patient_records (id) on delete set null;

create index if not exists idx_appointments_patient_record_id on public.appointments (patient_record_id);

-- Legacy preservation: existing appointments remain unmerged with
-- patient_record_id = NULL until explicitly confirmed by staff.

-- ---------------------------------------------------------------------------
-- 3. Ambiguous Candidate Reviews Table
-- ---------------------------------------------------------------------------
create table if not exists public.patient_candidate_reviews (
  id uuid primary key default gen_random_uuid(),
  patient_record_id uuid not null references public.patient_records (id) on delete cascade,
  candidate_patient_record_id uuid not null references public.patient_records (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'confirmed_match', 'dismissed_different')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users (id) on delete set null,
  unique (patient_record_id, candidate_patient_record_id),
  check (patient_record_id != candidate_patient_record_id)
);

create index if not exists idx_patient_candidate_reviews_status on public.patient_candidate_reviews (status);

alter table public.patient_candidate_reviews enable row level security;
revoke all on table public.patient_candidate_reviews from anon, authenticated;
grant select, insert, update, delete on table public.patient_candidate_reviews to authenticated;

drop policy if exists "Staff manage patient candidate reviews" on public.patient_candidate_reviews;
create policy "Staff manage patient candidate reviews"
  on public.patient_candidate_reviews for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------------------------------------------------------------------------
-- 4. Phone Normalization Helper
-- ---------------------------------------------------------------------------
create or replace function public.normalize_phone(p_phone text)
returns text
language sql
immutable
as $$
  select case
    when regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g') ~ '^20[0-9]{3,10}$'
      then '0' || substring(regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g') from 3)
    else regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g')
  end;
$$;
revoke execute on function public.normalize_phone(text) from public;
grant execute on function public.normalize_phone(text) to anon, authenticated;

create index if not exists idx_patient_records_normalized_phone
  on public.patient_records (public.normalize_phone(phone));

create or replace function public.search_patient_records(p_query text)
returns setof public.patient_records
language sql
stable
security definer
set search_path = ''
as $$
  with query as (
    select
      public.normalize_phone(p_query) as normalized_phone,
      regexp_replace(btrim(coalesce(p_query, '')), '[%_]', ' ', 'g') as name_query
  )
  select patient.*
    from public.patient_records as patient
    cross join query
   where public.is_staff()
     and (
       (query.normalized_phone <> '' and public.normalize_phone(patient.phone) like query.normalized_phone || '%')
       or (query.name_query <> '' and patient.full_name ilike '%' || query.name_query || '%')
     )
   order by
     case
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) = query.normalized_phone then 0
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) like query.normalized_phone || '%' then 1
       else 2
     end,
     lower(patient.full_name)
   limit 50;
$$;
revoke execute on function public.search_patient_records(text) from public, anon;
grant execute on function public.search_patient_records(text) to authenticated;

create or replace function public.find_unlinked_patient_appointments(p_patient_record_id uuid)
returns setof public.appointments
language sql
stable
security definer
set search_path = ''
as $$
  select appointment.*
    from public.appointments as appointment
    join public.patient_records as patient on patient.id = p_patient_record_id
   where public.is_staff()
     and appointment.patient_record_id is null
     and lower(btrim(appointment.full_name)) = lower(btrim(patient.full_name))
     and public.normalize_phone(appointment.phone) = public.normalize_phone(patient.phone)
   order by appointment.appointment_date desc, appointment.created_at desc;
$$;
revoke execute on function public.find_unlinked_patient_appointments(uuid) from public, anon;
grant execute on function public.find_unlinked_patient_appointments(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Updated book_appointment with Reusable Patient Record Resolution
-- ---------------------------------------------------------------------------
create or replace function public.book_appointment(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_appointment_id uuid;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_doctor_name text;
  v_service_name text;

  v_norm_phone text;
  v_matching_count int;
  v_target_patient_id uuid := null;
  v_single_patient record;
  v_cand record;
begin
  if length(btrim(coalesce(p_full_name, ''))) < 2 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  if length(btrim(coalesce(p_phone, ''))) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if p_email is not null and btrim(p_email) != '' and p_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  -- Lock doctor row to serialize reservations for this doctor
  select name_en into v_doctor_name
    from public.doctors
   where slug = p_doctor and is_active
     for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  select name_en, duration_minutes, buffer_minutes
    into v_service_name, v_duration, v_buffer
    from public.services
   where slug = p_service and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration');
  end if;

  if not exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;

  if not exists (
    select 1 from public.doctor_services
     where doctor_slug = p_doctor and service_slug = p_service
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
  end if;

  if p_start < now() + interval '2 hours' then
    return jsonb_build_object('ok', false, 'code', 'too_soon');
  end if;

  if p_start > now() + interval '30 days' then
    return jsonb_build_object('ok', false, 'code', 'out_of_range');
  end if;

  v_local_cairo := p_start at time zone 'Africa/Cairo';
  v_local_date := v_local_cairo::date;
  v_local_time := v_local_cairo::time;

  if extract(second from v_local_time)::int != 0 or
     (extract(minute from v_local_time)::int % 15) != 0 then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;

  v_total_duration := v_duration + v_buffer;
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = p_doctor
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Keep new records, candidate reviews, and the appointment in one
  -- subtransaction so a last-moment scheduling conflict leaves no orphaned
  -- patient data behind.
  begin
  -- Reusable patient record resolution:
  v_norm_phone := public.normalize_phone(p_phone);

  select count(*) into v_matching_count
    from public.patient_records
   where public.normalize_phone(phone) = v_norm_phone
      or btrim(phone) = btrim(p_phone);

  if v_matching_count = 0 then
    -- No match: create a new patient record
    insert into public.patient_records (full_name, phone, email)
    values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
    returning id into v_target_patient_id;
  elsif v_matching_count = 1 then
    select id, full_name into v_single_patient
      from public.patient_records
     where public.normalize_phone(phone) = v_norm_phone
        or btrim(phone) = btrim(p_phone)
     limit 1;

    if lower(btrim(v_single_patient.full_name)) = lower(btrim(p_full_name)) then
      -- Unambiguous match: link to existing record
      v_target_patient_id := v_single_patient.id;
    else
      -- Ambiguous phone match: different name!
      -- Create separate record and surface candidate for later receptionist review
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;

      insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
      values (v_target_patient_id, v_single_patient.id, 'pending')
      on conflict do nothing;
    end if;
  else
    -- Ambiguous match: multiple matching records exist with this phone
    -- Create separate record and surface candidate for later receptionist review
    insert into public.patient_records (full_name, phone, email)
    values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
    returning id into v_target_patient_id;

    for v_cand in
      select id from public.patient_records
       where (public.normalize_phone(phone) = v_norm_phone or btrim(phone) = btrim(p_phone))
         and id != v_target_patient_id
    loop
      insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
      values (v_target_patient_id, v_cand.id, 'pending')
      on conflict do nothing;
    end loop;
  end if;

    insert into public.appointments (
      full_name,
      phone,
      email,
      service,
      doctor,
      appointment_date,
      appointment_time,
      notes,
      status,
      starts_at,
      duration_minutes,
      buffer_minutes,
      patient_record_id
    ) values (
      btrim(p_full_name),
      btrim(p_phone),
      nullif(btrim(p_email), ''),
      p_service,
      p_doctor,
      v_local_date,
      to_char(v_local_cairo, 'HH12:MI AM'),
      nullif(btrim(p_notes), ''),
      'confirmed',
      p_start,
      v_duration,
      v_buffer,
      v_target_patient_id
    )
    returning id into v_appointment_id;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null, 'id', v_appointment_id);
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Staff Patient Record RPCs
-- ---------------------------------------------------------------------------
create or replace function public.link_appointment_to_patient(
  p_appointment_id uuid,
  p_patient_record_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing_patient_id uuid;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if not exists (select 1 from public.patient_records where id = p_patient_record_id) then
    return jsonb_build_object('ok', false, 'code', 'patient_not_found');
  end if;

  select patient_record_id into v_existing_patient_id
    from public.appointments
   where id = p_appointment_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'appointment_not_found');
  end if;
  if v_existing_patient_id is not null and v_existing_patient_id <> p_patient_record_id then
    return jsonb_build_object('ok', false, 'code', 'already_linked');
  end if;

  update public.appointments
     set patient_record_id = p_patient_record_id
   where id = p_appointment_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.link_appointment_to_patient(uuid, uuid) from public, anon;
grant execute on function public.link_appointment_to_patient(uuid, uuid) to authenticated;

create or replace function public.merge_patient_records(
  p_primary_patient_id uuid,
  p_secondary_patient_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_primary_patient_id = p_secondary_patient_id then
    return jsonb_build_object('ok', false, 'code', 'invalid_same_patient');
  end if;

  if not exists (select 1 from public.patient_records where id = p_primary_patient_id) or
     not exists (select 1 from public.patient_records where id = p_secondary_patient_id) then
    return jsonb_build_object('ok', false, 'code', 'patient_not_found');
  end if;

  -- Reassign all appointments from secondary to primary
  update public.appointments
     set patient_record_id = p_primary_patient_id
   where patient_record_id = p_secondary_patient_id;

  -- Preserve the secondary record's other review relationships while
  -- normalizing them to the primary ID. A merge can collapse duplicate pairs,
  -- so retain the existing review when one already exists.
  insert into public.patient_candidate_reviews (
    patient_record_id, candidate_patient_record_id, status, created_at, resolved_at, resolved_by
  )
  select
    case when patient_record_id = p_secondary_patient_id then p_primary_patient_id else patient_record_id end,
    case when candidate_patient_record_id = p_secondary_patient_id then p_primary_patient_id else candidate_patient_record_id end,
    status, created_at, resolved_at, resolved_by
    from public.patient_candidate_reviews
   where (patient_record_id = p_secondary_patient_id
      or candidate_patient_record_id = p_secondary_patient_id)
     and case when patient_record_id = p_secondary_patient_id then p_primary_patient_id else patient_record_id end
         <> case when candidate_patient_record_id = p_secondary_patient_id then p_primary_patient_id else candidate_patient_record_id end
  on conflict (patient_record_id, candidate_patient_record_id) do nothing;

  delete from public.patient_candidate_reviews
   where patient_record_id = p_secondary_patient_id
      or candidate_patient_record_id = p_secondary_patient_id;

  -- Remove secondary record
  delete from public.patient_records
   where id = p_secondary_patient_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.merge_patient_records(uuid, uuid) from public, anon;
grant execute on function public.merge_patient_records(uuid, uuid) to authenticated;

create or replace function public.resolve_patient_candidate_review(
  p_review_id uuid,
  p_resolution text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_review record;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_resolution not in ('confirmed_match', 'dismissed_different') then
    return jsonb_build_object('ok', false, 'code', 'invalid_resolution');
  end if;

  select * into v_review
    from public.patient_candidate_reviews
   where id = p_review_id
     and status = 'pending';
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if p_resolution = 'confirmed_match' then
    return public.merge_patient_records(v_review.patient_record_id, v_review.candidate_patient_record_id);
  end if;

  update public.patient_candidate_reviews
     set status = p_resolution,
         resolved_at = now(),
         resolved_by = auth.uid()
   where id = p_review_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.resolve_patient_candidate_review(uuid, text) from public, anon;
grant execute on function public.resolve_patient_candidate_review(uuid, text) to authenticated;
