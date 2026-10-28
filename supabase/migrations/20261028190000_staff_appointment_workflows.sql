-- Staff appointment workflows (issue #16).
-- Receptionists and administrators use the same guarded operations. All
-- availability checks and writes stay server-authoritative; staff changes do
-- not invoke the optional patient confirmation email function.

-- Keep receptionist patient lookup consistent across the roster and booking
-- workflows: e-mail is a searchable contact detail alongside name and phone.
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
      regexp_replace(btrim(coalesce(p_query, '')), '[%_]', ' ', 'g') as text_query
  )
  select patient.*
    from public.patient_records as patient
    cross join query
   where public.is_staff()
     and (
       (query.normalized_phone <> '' and public.normalize_phone(patient.phone) like query.normalized_phone || '%')
       or (query.text_query <> '' and patient.full_name ilike '%' || query.text_query || '%')
       or (query.text_query <> '' and coalesce(patient.email, '') ilike '%' || query.text_query || '%')
     )
   order by
     case
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) = query.normalized_phone then 0
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) like query.normalized_phone || '%' then 1
       when coalesce(patient.email, '') ilike query.text_query then 2
       else 3
     end,
     lower(patient.full_name)
   limit 50;
$$;
revoke execute on function public.search_patient_records(text) from public, anon;
grant execute on function public.search_patient_records(text) to authenticated;

create or replace function public.staff_validate_appointment_slot(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_duration int;
  v_buffer int;
  v_local timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_ends_at timestamptz;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  select duration_minutes, buffer_minutes
    into v_duration, v_buffer
    from public.services
   where slug = p_service and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration');
  end if;
  if not exists (
    select 1 from public.doctor_services
     where doctor_slug = p_doctor and service_slug = p_service
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
  end if;
  if not exists (select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;
  if p_start is null or p_start < now() + interval '2 hours' then
    return jsonb_build_object('ok', false, 'code', 'too_soon');
  end if;
  if p_start > now() + interval '30 days' then
    return jsonb_build_object('ok', false, 'code', 'out_of_range');
  end if;

  v_local := p_start at time zone 'Africa/Cairo';
  v_local_date := v_local::date;
  v_local_time := v_local::time;
  if extract(second from v_local_time)::int != 0
     or extract(minute from v_local_time)::int % 15 != 0 then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;

  v_ends_at := p_start + ((v_duration + v_buffer) * interval '1 minute');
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
         and ends_at_local >= v_local_time + ((v_duration + v_buffer) * interval '1 minute')
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= v_local_time + ((v_duration + v_buffer) * interval '1 minute')
    ) into v_within_hours;
  end if;
  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = p_doctor
       and id is distinct from p_exclude_appointment_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'duration_minutes', v_duration,
    'buffer_minutes', v_buffer,
    'ends_at', v_ends_at
  );
end;
$$;
revoke execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid) from public, anon;
grant execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid) to authenticated;

create or replace function public.staff_available_slots(
  p_doctor text,
  p_service text,
  p_day date,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_last_day date := ((now() + interval '30 days') at time zone 'Africa/Cairo')::date;
  v_duration int;
  v_buffer int;
  v_exception_kind text;
  v_has_hours boolean;
  v_window record;
  v_start_min int;
  v_slot_local timestamp;
  v_slot_start timestamptz;
  v_validation jsonb;
  v_slots jsonb := '[]'::jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'slots', '[]'::jsonb);
  end if;
  if p_exclude_appointment_id is not null and not exists (
    select 1 from public.appointments
     where id = p_exclude_appointment_id and status = 'confirmed'
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'slots', '[]'::jsonb);
  end if;
  if p_day < v_today or p_day > v_last_day then
    return jsonb_build_object('ok', false, 'code', 'out_of_range', 'slots', '[]'::jsonb);
  end if;
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;
  select duration_minutes, buffer_minutes into v_duration, v_buffer
    from public.services where slug = p_service and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration', 'slots', '[]'::jsonb);
  end if;
  if not exists (select 1 from public.doctor_services where doctor_slug = p_doctor and service_slug = p_service) then
    return jsonb_build_object('ok', false, 'code', 'not_offered', 'slots', '[]'::jsonb);
  end if;
  select exists (select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor)
    into v_has_hours;
  if not v_has_hours then
    return jsonb_build_object('ok', false, 'code', 'not_published', 'slots', '[]'::jsonb);
  end if;
  select kind into v_exception_kind from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = p_day limit 1;
  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed', 'slots', '[]'::jsonb);
  end if;

  for v_window in
    select starts_at_local, ends_at_local
      from public.schedule_exceptions
     where v_exception_kind = 'hours'
       and doctor_slug = p_doctor and exception_date = p_day and kind = 'hours'
    union all
    select starts_at_local, ends_at_local
      from public.doctor_weekly_hours
     where v_exception_kind is distinct from 'hours'
       and doctor_slug = p_doctor and weekday = extract(dow from p_day)::int
    order by starts_at_local
  loop
    v_start_min := extract(hour from v_window.starts_at_local)::int * 60
                 + extract(minute from v_window.starts_at_local)::int;
    if extract(second from v_window.starts_at_local)::int > 0 then
      v_start_min := v_start_min + 1;
    end if;
    v_start_min := ((v_start_min + 14) / 15) * 15;
    v_slot_local := p_day::timestamp + make_interval(mins => v_start_min);

    while v_slot_local + ((v_duration + v_buffer) * interval '1 minute')
          <= p_day::timestamp + v_window.ends_at_local loop
      v_slot_start := v_slot_local at time zone 'Africa/Cairo';
      v_validation := public.staff_validate_appointment_slot(
        p_doctor, p_service, v_slot_start, p_exclude_appointment_id
      );
      if coalesce((v_validation ->> 'ok')::boolean, false)
         and not exists (
           select 1
             from jsonb_array_elements(v_slots) as existing(slot)
            where existing.slot ->> 'start' = to_char(v_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
         ) then
        v_slots := v_slots || jsonb_build_object(
          'start', to_char(v_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'label', to_char(v_slot_local::time, 'HH24:MI')
        );
      end if;
      v_slot_local := v_slot_local + interval '15 minutes';
    end loop;
  end loop;

  if jsonb_array_length(v_slots) = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', '[]'::jsonb);
  end if;
  return jsonb_build_object('ok', true, 'code', null, 'slots', v_slots);
end;
$$;
revoke execute on function public.staff_available_slots(text, text, date, uuid) from public, anon;
grant execute on function public.staff_available_slots(text, text, date, uuid) to authenticated;

create or replace function public.staff_create_appointment(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_patient_record_id uuid default null,
  p_full_name text default null,
  p_phone text default null,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_full_name text;
  v_phone text;
  v_email text;
  v_patient_id uuid := p_patient_record_id;
  v_local timestamp;
  v_id uuid;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_patient_record_id is not null then
    select full_name, phone, email into v_full_name, v_phone, v_email
      from public.patient_records where id = p_patient_record_id;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'patient_not_found');
    end if;
  else
    v_full_name := btrim(coalesce(p_full_name, ''));
    v_phone := btrim(coalesce(p_phone, ''));
    v_email := nullif(btrim(p_email), '');
    if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
    if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
    if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_email');
    end if;
  end if;

  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;
  v_validation := public.staff_validate_appointment_slot(p_doctor, p_service, p_start);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  v_local := p_start at time zone 'Africa/Cairo';
  begin
    if v_patient_id is null then
      insert into public.patient_records (full_name, phone, email)
      values (v_full_name, v_phone, v_email)
      returning id into v_patient_id;
    end if;
    insert into public.appointments (
      full_name, phone, email, service, doctor, appointment_date, appointment_time,
      notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
    ) values (
      v_full_name, v_phone, v_email, p_service, p_doctor, v_local::date,
      to_char(v_local, 'HH12:MI AM'), null, 'confirmed', p_start,
      (v_validation ->> 'duration_minutes')::int,
      (v_validation ->> 'buffer_minutes')::int,
      v_patient_id
    ) returning id into v_id;
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;
  return jsonb_build_object('ok', true, 'code', null, 'id', v_id);
end;
$$;
revoke execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) to authenticated;

create or replace function public.staff_update_appointment(
  p_id uuid,
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.appointments%rowtype;
  v_validation jsonb;
  v_schedule_changed boolean;
  v_duration int;
  v_buffer int;
  v_end timestamptz;
  v_local timestamp;
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_email text := nullif(btrim(p_email), '');
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
  if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  select * into v_old from public.appointments where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_old.status <> 'confirmed' then return jsonb_build_object('ok', false, 'code', 'invalid_status'); end if;

  v_schedule_changed := v_old.doctor is distinct from p_doctor
                     or v_old.service is distinct from p_service
                     or v_old.starts_at is distinct from p_start;
  if v_schedule_changed then
    perform 1 from public.doctors
     where slug in (v_old.doctor, p_doctor) and is_active
     order by slug for update;
    v_validation := public.staff_validate_appointment_slot(p_doctor, p_service, p_start, p_id);
    if not coalesce((v_validation ->> 'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
    end if;
    v_duration := (v_validation ->> 'duration_minutes')::int;
    v_buffer := (v_validation ->> 'buffer_minutes')::int;
    v_end := (v_validation ->> 'ends_at')::timestamptz;
    v_local := p_start at time zone 'Africa/Cairo';
  else
    v_duration := v_old.duration_minutes;
    v_buffer := v_old.buffer_minutes;
    v_end := v_old.ends_at;
    v_local := v_old.starts_at at time zone 'Africa/Cairo';
  end if;

  if v_old.patient_record_id is not null then
    update public.patient_records
       set full_name = v_full_name, phone = v_phone, email = v_email, updated_at = now()
     where id = v_old.patient_record_id;
  end if;
  update public.appointments
     set full_name = v_full_name,
         phone = v_phone,
         email = v_email,
         doctor = case when v_schedule_changed then p_doctor else v_old.doctor end,
         service = case when v_schedule_changed then p_service else v_old.service end,
         starts_at = case when v_schedule_changed then p_start else v_old.starts_at end,
         ends_at = case when v_schedule_changed then v_end else v_old.ends_at end,
         appointment_date = case when v_schedule_changed then v_local::date else v_old.appointment_date end,
         appointment_time = case when v_schedule_changed then to_char(v_local, 'HH12:MI AM') else v_old.appointment_time end,
         duration_minutes = case when v_schedule_changed then v_duration else v_old.duration_minutes end,
         buffer_minutes = case when v_schedule_changed then v_buffer else v_old.buffer_minutes end
   where id = p_id;

  return jsonb_build_object('ok', true, 'code', null);
exception when exclusion_violation then
  return jsonb_build_object('ok', false, 'code', 'conflict');
end;
$$;
revoke execute on function public.staff_update_appointment(uuid, text, text, timestamptz, text, text, text) from public, anon;
grant execute on function public.staff_update_appointment(uuid, text, text, timestamptz, text, text, text) to authenticated;

create or replace function public.staff_cancel_appointment(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  select status into v_status from public.appointments where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_status <> 'confirmed' then return jsonb_build_object('ok', false, 'code', 'invalid_status'); end if;

  update public.appointments set status = 'cancelled' where id = p_id;
  delete from public.appointment_access_tokens where appointment_id = p_id;
  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_cancel_appointment(uuid) from public, anon;
grant execute on function public.staff_cancel_appointment(uuid) to authenticated;
