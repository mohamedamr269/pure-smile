-- Reservation identity and same-patient overlap prevention (issue #27).
--
-- Enforced atomically at the database boundary for online AND staff creation:
--   * A patient may not hold two active reservations whose [starts_at, ends_at)
--     ranges overlap — even with different doctors. `ends_at` already includes
--     the configured service buffer (starts_at + duration + buffer, maintained
--     by the appointments_ensure_ends_at trigger), and the half-open interval
--     keeps clearly adjacent reservations allowed.
--   * Linked `patient_record_id` is the primary identity and is covered by a
--     DB exclusion constraint (same mechanism/race-safety as the existing
--     per-doctor constraint). Cancelled/completed rows never reserve
--     capacity (unchanged status predicate).
--   * Online bookings without a staff-selected record additively identify
--     same-person repeats by normalized phone AND equal e-mail inside the
--     booking transaction (serialized by an advisory lock keyed on the
--     normalized phone). Phone alone never blocks, distinct records are never
--     merged, and the explicit ambiguity handling of ADR-0003 is preserved.
--   * Pre-existing data is never silently altered: if legacy rows already
--     violate the rule, the migration aborts loudly listing them for operator
--     reconciliation instead of weakening the guarantee.
--   * RPC-level UX: staff linking/merging that would create an overlap
--     fails with a retryable `conflict` code.

create extension if not exists btree_gist;

-- Pre-check: existing overlapping same-patient reservations would make the
-- new constraint unenforceable. Surface them instead of guessing.
do $$
declare
  v_conflicts text;
begin
  select count(*) into v_conflicts
    from public.appointments a
   where a.patient_record_id is not null
     and a.status in ('confirmed', 'pending')
     and a.starts_at is not null
     and a.ends_at is not null
     and exists (
       select 1 from public.appointments b
        where b.patient_record_id = a.patient_record_id
          and b.status in ('confirmed', 'pending')
          and b.starts_at is not null
          and b.ends_at is not null
          and b.id < a.id
          and tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(a.starts_at, a.ends_at, '[)')
     );
  if v_conflicts is not null and v_conflicts::int > 0 then
    raise exception
      'issue #27: % existing same-patient reservation(s) overlap; reconcile them (cancel, complete, reschedule, or unlink) before re-running this migration', v_conflicts;
  end if;
end;
$$;

alter table public.appointments
  drop constraint if exists appointments_no_patient_record_overlap;

alter table public.appointments
  add constraint appointments_no_patient_record_overlap
  exclude using gist (
    patient_record_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  )
  where (status in ('confirmed', 'pending') and starts_at is not null
         and ends_at is not null and patient_record_id is not null);

-- ---------------------------------------------------------------------------
-- Online booking: booking reference in the response (issue #26), phone-keyed
-- serialization and phone+email repeat check for unselected records (issue #27).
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
  v_booking_reference text;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_doctor_name text;
  v_service_name text;

  v_norm_phone text;
  v_norm_email text;
  v_matching_count int;
  v_target_patient_id uuid := null;
  v_single_patient record;
  v_cand record;
  v_repeat_conflict boolean := false;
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

  -- Issue #27: serialize same-contact online attempts on the normalized
  -- phone BEFORE any read, so two concurrent bookings for the same person
  -- cannot both resolve to (or each create) their own patient record and
  -- both confirm. Consistent lock order (advisory -> doctor rows) avoids
  -- deadlocks. A shared phone alone is ONLY a serialization key here; it
  -- never merges anything and never blocks by itself (see the repeat check
  -- below, which additionally requires equal e-mail).
  v_norm_phone := public.normalize_phone(p_phone);
  if v_norm_phone <> '' then
    perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);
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
  -- Reusable patient record resolution (issue #15):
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

  -- Issue #27: repeat-identity check for online bookings without a
  -- staff-selected record. Same-record overlap is already prevented by the
  -- DB exclusion constraint; this closes the cross-record hole for people
  -- whose previous bookings live on OTHER records or on unlinked legacy
  -- rows. Identity = normalized phone AND equal e-mail (both required, so a
  -- shared phone alone never blocks distinct people, and records are never
  -- merged or auto-selected). Cancelled bookings do not block; the half-open
  -- buffered interval matches the constraint semantics ([start,end)).
  -- The verdict only gates the appointment insert below: returning from
  -- INSIDE this subtransaction would commit the already-created patient
  -- record/candidate reviews (a plain return never rolls back a block),
  -- so we flag instead and return after the block closes.
  v_norm_email := lower(nullif(btrim(p_email), ''));
  if v_norm_email is not null then
    perform 1
      from public.appointments a
     where a.status in ('confirmed', 'pending')
       and a.starts_at is not null
       and a.ends_at is not null
       and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
       and public.normalize_phone(a.phone) = v_norm_phone
       and lower(coalesce(a.email, '')) = v_norm_email
       and (a.patient_record_id is null or a.patient_record_id <> v_target_patient_id)
     order by a.id
     for update;
    if found then
      v_repeat_conflict := true;
    end if;
  end if;

  if not v_repeat_conflict then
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
    returning id, booking_reference into v_appointment_id, v_booking_reference;
  end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if v_repeat_conflict then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_appointment_id,
    'booking_reference', v_booking_reference
  );
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff creation: booking reference in the response (issue #26). The patient
-- identity is explicit for staff (selected record or newly created one), so
-- overlap prevention rides entirely on the DB exclusion constraints.
-- ---------------------------------------------------------------------------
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
  v_reference text;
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
    ) returning id, booking_reference into v_id, v_reference;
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
revoke execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Staff linking/merging: a same-patient overlap surfaced by an explicit
-- selection must fail cleanly with `conflict`, never bypass the constraint
-- and never leave a partial merge behind.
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

  begin
    update public.appointments
       set patient_record_id = p_patient_record_id
     where id = p_appointment_id;
  exception
    when exclusion_violation then
      -- The patient already holds an overlapping active reservation: staff
      -- must cancel/reschedule first instead of double-booking (issue #27).
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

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
declare
  v_moved uuid;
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

  -- Issue #27: a merge that would place two overlapping active reservations
  -- on the primary record is refused atomically (the failed reassignment
  -- rolls back within this subtransaction; nothing is merged).
  begin
    update public.appointments
       set patient_record_id = p_primary_patient_id
     where patient_record_id = p_secondary_patient_id
    returning id into v_moved;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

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
