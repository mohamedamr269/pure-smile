-- Require reception staff to explicitly select a clear existing patient match.
-- Online booking keeps its established same-identity resolution. This replaces
-- only the staff booking overload so the check is atomic with the phone lock.
create or replace function public.staff_create_appointment(
  p_doctor text,
  p_services text[],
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
  v_reference text;
  v_norm_phone text;
  v_match_count int;
  v_match record;
  v_candidate record;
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

  -- Keep the same lock ordering as public booking. This makes the identity
  -- recheck authoritative even when another receptionist books concurrently.
  v_norm_phone := public.normalize_phone(v_phone);
  perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);

  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;

  v_validation := public.staff_validate_appointment_slot(p_doctor, p_services, p_start);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_local := p_start at time zone 'Africa/Cairo';
  begin
    if v_patient_id is null then
      select count(*) into v_match_count
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone;

      if v_match_count = 0 then
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
      elsif v_match_count = 1 then
        select id, full_name into v_match
          from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
         limit 1;

        if lower(btrim(v_match.full_name)) = lower(btrim(v_full_name)) then
          -- Do not silently reuse a record when staff chose the new-patient
          -- path; require the existing record to be explicitly selected.
          return jsonb_build_object('ok', false, 'code', 'patient_selection_required');
        end if;

        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_patient_id, v_match.id, 'pending')
        on conflict do nothing;
      else
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
        for v_candidate in
          select id from public.patient_records
           where public.normalize_phone(phone) = v_norm_phone
             and id != v_patient_id
        loop
          insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
          values (v_patient_id, v_candidate.id, 'pending')
          on conflict do nothing;
        end loop;
      end if;
    end if;

    insert into public.appointments (
      full_name, phone, email, service, doctor, appointment_date, appointment_time,
      notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
    ) values (
      v_full_name, v_phone, v_email,
      v_validation -> 'services' ->> 0,
      p_doctor, v_local::date, to_char(v_local, 'HH12:MI AM'),
      null, 'confirmed', p_start,
      (v_validation ->> 'duration_minutes')::int,
      (v_validation ->> 'buffer_minutes')::int,
      v_patient_id
    ) returning id, booking_reference into v_id, v_reference;

    v_validation := public.stamp_appointment_services(
      v_id,
      array(select jsonb_array_elements_text(v_validation -> 'services'))
    );
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_id,
    'booking_reference', v_reference
  );
end;
$$;

revoke execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) to authenticated;
