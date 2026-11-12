-- Security-audit remediation (#97): bounded working-hours fit for both
-- patient-facing write paths.
--
-- The within-working-hours predicates compared `time + interval` against
-- bare `time` window ends. `time + interval` wraps modulo 24 h — the exact
-- semantics the available_slots hotfix (20261027101500) documented and fixed
-- for availability reads. The same defect remained in the two RPCs that
-- AUTHORITATIVELY confirm reservations:
--
--   * book_appointment: a 23:30 start whose duration+buffer span ended
--     00:10 satisfied `ends_at_local >= wrapped_end` against ANY window end,
--     persisting a `confirmed` appointment outside published hours.
--   * self_service_reschedule: a token holder calling the RPC directly
--     could move a confirmed appointment entirely outside the published
--     window the same way (e.g. 23:45 + 40 → 00:25).
--
-- Both functions are recreated here with the bounded integer-minutes-of-day
-- visit fit the hotfix already shipped: an explicit
-- `start + duration + buffer > 1440` refusal plus window comparisons in
-- integer minutes, so a wrapped span can never satisfy the gate. Only the
-- working-hours gates change: every other guard (token resolution, status,
-- cutoff, lead/horizon, grid, overlap, doctor-row serialization, patient
-- reconciliation, price revalidation), the signatures, and the grant
-- statements are preserved verbatim. The `reschedule_count` increment the
-- KPI-analytics migration (20261109120000) added to the self-service UPDATE
-- is carried over — that migration's self-service body (still wrap-defective
-- and re-emitted from 20261101120000) is what this file replaces as the live
-- definition, and the staff reschedule path it also touched is left exactly
-- as it emitted it. The applied versions of the defining migrations are
-- intentionally left untouched (checksum stability).

-- ---------------------------------------------------------------------------
-- book_appointment (multi-service array form): the single live body with the
-- within-hours gate; the legacy single-service overload delegates here.
-- ---------------------------------------------------------------------------
create or replace function public.book_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null,
  p_total_price_egp numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_total_duration int;
  v_ends_at timestamptz;
  v_appointment_id uuid;
  v_booking_reference text;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_start_min int;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_primary_service text;
  v_server_total numeric(12, 2);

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
  -- phone BEFORE any read.
  v_norm_phone := public.normalize_phone(p_phone);
  if v_norm_phone <> '' then
    perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);
  end if;

  -- Lock doctor row to serialize reservations for this doctor.
  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #85: pin the effective-price catalog rows BEFORE reading them, so
  -- a concurrent admin price write cannot commit between the quote
  -- revalidation below and the atomic snapshot stamp (see the catalog
  -- pricing locks comment above for the lock schedule).
  perform public.lock_catalog_pricing_rows(p_doctor, p_services);

  -- Reusable multi-service validation (active services, explicit durations
  -- AND buffers, all offered by the doctor) — now with effective prices.
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  v_total_duration := (v_validation ->> 'total_duration')::int
                    + (v_validation ->> 'total_buffer')::int;

  -- Issue #85: an unset effective price is not free — self-service booking
  -- is refused until the clinic configures pricing.
  if (v_validation ->> 'total_price_egp') is null then
    return jsonb_build_object('ok', false, 'code', 'price_not_set');
  end if;
  v_server_total := (v_validation ->> 'total_price_egp')::numeric(12, 2);

  -- Atomic quote revalidation: a changed amount never books silently. The
  -- refusal carries the fresh server quote so the patient can reconfirm.
  if p_total_price_egp is not null
     and p_total_price_egp is distinct from v_server_total then
    return jsonb_build_object(
      'ok', false,
      'code', 'price_changed',
      'items', v_validation -> 'items',
      'total_price_egp', v_server_total
    );
  end if;

  if not exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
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

  -- ONE contiguous interval for the whole visit: Σ durations + Σ buffers.
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  -- Bounded visit fit (security audit #97): `time + interval` wraps at
  -- midnight, so a late grid start whose whole span crosses 24:00 used to
  -- satisfy ANY published window (e.g. 23:30 + 40 min → 00:10 >= 17:00).
  -- Compare in integer minutes of day instead — the available_slots
  -- hotfix technique (20261027101500). A wrapped span is a scheduled-window
  -- failure by definition (published windows never span midnight), so the
  -- same business-safe rejection applies.
  v_start_min := extract(hour from v_local_time)::int * 60
               + extract(minute from v_local_time)::int;
  if v_start_min + v_total_duration > 1440 then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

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
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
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

  -- Keep new records, candidate reviews, itemized services, and the
  -- appointment in one subtransaction so a last-moment scheduling conflict
  -- leaves no orphaned patient data behind.
  begin
    -- Reusable patient record resolution (issue #15/#48): re-checked inside
    -- the phone-serialized transaction.
    select count(*) into v_matching_count
      from public.patient_records
     where public.normalize_phone(phone) = v_norm_phone;

    if v_matching_count = 0 then
      -- No match: create a new patient record.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;
    elsif v_matching_count = 1 then
      select id, full_name into v_single_patient
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone
       limit 1;

      if lower(btrim(v_single_patient.full_name)) = lower(btrim(p_full_name)) then
        -- Clear same-person match: reuse the existing record.
        v_target_patient_id := v_single_patient.id;
      else
        -- Shared phone, differing identity: separate record plus candidate
        -- review for reception — never auto-merged.
        insert into public.patient_records (full_name, phone, email)
        values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
        returning id into v_target_patient_id;

        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_single_patient.id, 'pending')
        on conflict do nothing;
      end if;
    else
      -- Ambiguous shared phone: separate record plus candidate reviews.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;

      for v_cand in
        select id from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
           and id != v_target_patient_id
      loop
        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_cand.id, 'pending')
        on conflict do nothing;
      end loop;
    end if;

    -- Issue #27: repeat-identity check for online bookings without a
    -- staff-selected record (normalized phone AND equal e-mail; a shared
    -- phone alone never blocks distinct people).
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
      -- Primary service = first selected service (legacy single-service
      -- column stays meaningful for older readers).
      v_primary_service := v_validation -> 'items' -> 0 ->> 'service';

      insert into public.appointments (
        full_name, phone, email, service, doctor, appointment_date, appointment_time,
        notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
      ) values (
        btrim(p_full_name),
        btrim(p_phone),
        nullif(btrim(p_email), ''),
        v_primary_service,
        p_doctor,
        v_local_date,
        to_char(v_local_cairo, 'HH12:MI AM'),
        nullif(btrim(p_notes), ''),
        'confirmed',
        p_start,
        (v_validation ->> 'total_duration')::int,
        (v_validation ->> 'total_buffer')::int,
        v_target_patient_id
      )
      returning id, booking_reference into v_appointment_id, v_booking_reference;

      -- Itemize the selection INSIDE the same atomic write: per-service
      -- price snapshots + the appointment total (issue #85).
      v_validation := public.stamp_appointment_services(
        v_appointment_id,
        array(select jsonb_array_elements_text(v_validation -> 'services'))
      );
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
    'booking_reference', v_booking_reference,
    'total_price_egp', v_server_total
  );
end;
$$;
revoke execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric) from public;
grant execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric) to anon, authenticated;

-- Legacy single-service overload: delegates into the array form with NO
-- accepted quote (unset-price rule still applies; shape otherwise unchanged).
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
begin
  return public.book_appointment(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start, p_full_name, p_phone, p_email, p_notes,
    null::numeric
  );
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- self_service_reschedule: same bounded fit for the token-holder path.
--
-- The KPI-analytics migration (20261109120000) recreated this function from
-- the 20261101120000 body with a single addition (the reschedule_count
-- counter, issue #94) — still wrap-defective. This recreation runs after it
-- on a fresh stack, is therefore the live definition, and keeps that counter
-- increment while bounding the within-hours gate.
-- ---------------------------------------------------------------------------
create or replace function public.self_service_reschedule(
  p_token text,
  p_start timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_id uuid;
  v_doctor text;
  v_service text;
  v_status text;
  v_old_starts_at timestamptz;
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_start_min int;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex');

  select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
    into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
    from public.appointments a
    join public.appointment_access_tokens t on t.appointment_id = a.id
   where t.token_hash = v_hash;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33 keeps rescheduling open until the visit itself starts: the
  -- three-hour cancellation cutoff must NOT apply here. A started/past
  -- appointment can no longer be moved by the patient link, and an
  -- unanchored appointment (no starts_at) cannot prove the window, so it
  -- fails closed too (staff assistance is the only path for those rows).
  if v_old_starts_at is null or v_old_starts_at <= now() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- No assumed duration/buffer: only rows anchored with explicit values can
  -- be moved (never shrink a reservation by inventing a default).
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'not_configured');
  end if;

  -- Serialize concurrent changes for the same doctor (patient and staff
  -- reschedules/bookings share this lock): the new interval is reserved
  -- against the exclusion constraint while the old interval is only released
  -- by this same atomic UPDATE, so no other confirmed visit can take either
  -- slot in between.
  perform 1 from public.doctors where slug = v_doctor for update;

  -- Re-verify under the appointment row lock: a commit that happened while
  -- this call was waiting (staff panel change, or a racing patient cancel)
  -- must not be overwritten — a cancelled/completed visit is never moved,
  -- and a visit that started during the wait respects the same boundary.
  select status, starts_at
    into v_status, v_old_starts_at
    from public.appointments a
   where a.id = v_id
     for update of a;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_old_starts_at is null or v_old_starts_at <= now() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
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

  -- Bounded visit fit (security audit #97): the token holder may call this
  -- RPC directly with any span; a wrapped 24:00-crossing end used to defeat
  -- the window comparison below (e.g. 20:00 + 300 min → 01:00). Compare in
  -- integer minutes of day and refuse wrapped spans — the available_slots
  -- hotfix technique (20261027101500).
  v_start_min := extract(hour from v_local_time)::int * 60
               + extract(minute from v_local_time)::int;
  if v_start_min + v_total_duration > 1440 then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = v_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = v_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = v_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = v_doctor
       and id != v_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Status guarded at write time: a visit that stopped being confirmed
  -- between validation and reservation is left untouched, and the patient
  -- gets the standard retired-state error instead of a ghost move.
  -- The reschedule counter added by 20261109120000 (issue #94) is preserved:
  -- the bounded-fit recreation changes only the within-hours gate.
  begin
    update public.appointments
       set starts_at = p_start,
           appointment_date = v_local_date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           reschedule_count = coalesce(reschedule_count, 0) + 1
     where id = v_id
       and status = 'confirmed';
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz) from public;
grant execute on function public.self_service_reschedule(text, timestamptz) to anon, authenticated;
