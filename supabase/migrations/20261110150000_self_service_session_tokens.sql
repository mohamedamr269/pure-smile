-- Dual self-service credentials (issue #125, spec #122 slice 3).
--
-- Lookup, reschedule, and cancel accept either credential: the long-lived
-- WhatsApp-link token (unchanged behavior) or the 15-minute session token
-- minted by the confirm endpoint (issue #124). Exactly one per request —
-- the Edge Function's body validation rejects both/neither before this
-- layer runs. Eligibility, cutoffs, and verdicts stay computed in ONE
-- place: these same self-service RPCs, which gain session-token awareness.
--
-- Resolution discipline: the link token joins `appointment_access_tokens`
-- (as today); the session token joins `appointment_sessions` with its
-- expiry checked at use time. An expired or unknown session token answers
-- the SAME not_found verdict as an unknown link token — no oracle between
-- the credential classes.
--
-- Cancellation still deletes the long-token rows under either credential
-- (the link becomes single-use exactly as today); a session's residual
-- power is bounded by its own expiry and the same cutoffs, so it stays
-- readable until it expires and is never extended by any action.
--
-- Change-event attribution: the queued webhook event records the hash of
-- the credential the patient actually used. The self-service RPCs publish
-- it through a transaction-local GUC that the queue trigger prefers; the
-- legacy lookup (the appointment's link-token row) still answers when no
-- GUC is set — staff-driven and link-driven changes are unchanged.

create or replace function public.queue_appointment_change_webhook()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_type text;
  v_event_id uuid := gen_random_uuid();
  v_token_hash text;
  v_services jsonb;
  v_service jsonb;
  v_doctor jsonb;
  v_payload jsonb;
  v_booking_reference text;
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    v_event_type := 'appointment.cancelled';
  elsif new.starts_at is distinct from old.starts_at then
    v_event_type := 'appointment.rescheduled';
  else
    return new;
  end if;

  -- Attribution: the acting credential's hash when the self-service RPCs
  -- published one (session-driven changes — the patient may no longer hold
  -- the link at all); otherwise the appointment's own link-token row, the
  -- legacy behavior for link-driven and staff-driven changes.
  v_token_hash := nullif(current_setting('app.change_authorization_hash', true), '');
  if v_token_hash is null then
    select t.token_hash into v_token_hash
      from public.appointment_access_tokens t
     where t.appointment_id = new.id
     order by t.created_at desc
     limit 1;
  end if;

  select coalesce(
    jsonb_agg(jsonb_build_object(
      'slug', s.slug,
      'name_en', s.name_en,
      'name_ar', s.name_ar
    ) order by aps.position),
    '[]'::jsonb
  ) into v_services
    from public.appointment_services aps
    left join public.services s on s.slug = aps.service
   where aps.appointment_id = new.id;

  if jsonb_array_length(v_services) = 0 and new.service is not null then
    select jsonb_build_object(
      'slug', s.slug,
      'name_en', s.name_en,
      'name_ar', s.name_ar
    ) into v_service
      from public.services s
     where s.slug = new.service;
    v_services := jsonb_build_array(coalesce(v_service, jsonb_build_object('slug', new.service)));
  end if;

  select jsonb_build_object(
    'slug', d.slug,
    'name_en', d.name_en,
    'name_ar', d.name_ar
  ) into v_doctor
    from public.doctors d
   where d.slug = new.doctor;
  v_doctor := coalesce(v_doctor, jsonb_build_object('slug', new.doctor));
  v_booking_reference := coalesce(new.booking_reference, new.id::text);

  v_payload := jsonb_build_object(
    'event_id', v_event_type || ':' || v_booking_reference || ':' || v_event_id::text,
    'event', v_event_type,
    'type', v_event_type,
    'booking_reference', new.booking_reference,
    'status', new.status,
    'patient', jsonb_strip_nulls(jsonb_build_object(
      'name', new.full_name,
      'phone', new.phone,
      'email', new.email
    )),
    'doctor', v_doctor,
    'services', v_services,
    'previous_schedule', jsonb_build_object(
      'starts_at', old.starts_at,
      'local_date', old.appointment_date,
      'local_time', old.appointment_time,
      'timezone', 'Africa/Cairo'
    ),
    'schedule', jsonb_build_object(
      'starts_at', new.starts_at,
      'local_date', new.appointment_date,
      'local_time', new.appointment_time,
      'timezone', 'Africa/Cairo'
    ),
    'occurred_at', clock_timestamp()
  );

  insert into public.appointment_webhook_events (
    id, appointment_id, event_type, payload, authorization_hash, actor_user_id
  ) values (
    v_event_id, new.id, v_event_type, v_payload, v_token_hash, auth.uid()
  );

  return new;
end;
$$;

revoke execute on function public.queue_appointment_change_webhook() from public, anon, authenticated;

-- Lookup: identical envelope for either credential — same view, same
-- failure verdict. Sessions expire at use time; expired/unknown session
-- tokens answer not_found exactly like unknown link tokens.
create or replace function public.self_service_get(p_token text, p_session_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_appointment_id uuid;
  v_row record;
begin
  -- Stale sessions expire on any call (no cron), the confirm RPC's own
  -- discipline applied to the consuming side.
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  if p_session_token is not null then
    select a.id into v_appointment_id
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now()
     limit 1;
  else
    select a.id into v_appointment_id
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash
     limit 1;
  end if;

  if v_appointment_id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

  select
    a.id,
    a.booking_reference,
    a.doctor as doctor_slug,
    d.name_ar as doctor_name_ar,
    d.name_en as doctor_name_en,
    a.service as service_slug,
    s.name_ar as service_name_ar,
    s.name_en as service_name_en,
    a.starts_at,
    a.status,
    a.full_name,
    a.total_price_egp,
    -- Itemized selection; legacy rows without itemized services fall back
    -- to the appointment's single-service column (issue #47).
    coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'service', i.service,
                 'service_l10n', jsonb_build_object('ar', si2.name_ar, 'en', si2.name_en),
                 'duration_minutes', i.duration_minutes,
                 'buffer_minutes', i.buffer_minutes,
                 'price_egp', i.price_egp
               ) order by i.position, i.service
             )
        from public.appointment_services i
        left join public.services si2 on si2.slug = i.service
       where i.appointment_id = a.id
    ), jsonb_build_array(
      jsonb_build_object(
        'service', a.service,
        'service_l10n', jsonb_build_object('ar', s.name_ar, 'en', s.name_en),
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes,
        'price_egp', null::numeric
      )
    )) as services
  into v_row
    from public.appointments a
    left join public.doctors d on d.slug = a.doctor
    left join public.services s on s.slug = a.service
   where a.id = v_appointment_id;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'appointment', jsonb_build_object(
      'id', v_row.id,
      'booking_reference', v_row.booking_reference,
      'status', v_row.status,
      'patient_name', v_row.full_name,
      'doctor_slug', v_row.doctor_slug,
      'services', v_row.services,
      -- Legacy single-service fields stay present for older readers.
      'service_slug', v_row.service_slug,
      'service', coalesce(v_row.service_name_en, v_row.service_slug),
      'service_l10n', jsonb_build_object('ar', v_row.service_name_ar, 'en', v_row.service_name_en),
      'doctor', coalesce(v_row.doctor_name_en, v_row.doctor_slug),
      'doctor_l10n', jsonb_build_object('ar', v_row.doctor_name_ar, 'en', v_row.doctor_name_en),
      'starts_at', to_char(v_row.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'local_date', (v_row.starts_at at time zone 'Africa/Cairo')::date,
      'local_time', to_char(v_row.starts_at at time zone 'Africa/Cairo', 'HH24:MI'),
      'total_price_egp', v_row.total_price_egp,
      'editable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now()),
      'cancellable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now() + interval '3 hours')
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text, text) from public;
grant execute on function public.self_service_get(text, text) to anon, authenticated;

-- Cancellation: the SAME >3-hour cutoff, status guard, and terminal
-- token-row deletion under either credential. A session-driven cancel
-- publishes the session credential's hash for the change-event trigger;
-- the link-token rows are still deleted (the link becomes single-use),
-- while the session's residual power stays bounded by its own expiry.
create or replace function public.self_service_cancel(p_token text, p_session_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_id uuid;
  v_status text;
  v_starts_at timestamptz;
begin
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  -- Row lock serializes concurrent self-service calls for one appointment
  -- (cancel vs cancel, cancel vs reschedule): the winner commits first and
  -- this transaction always re-reads its committed result before acting.
  if p_session_token is not null then
    select a.id, a.status, a.starts_at
      into v_id, v_status, v_starts_at
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now()
     for update of a;
  else
    select a.id, a.status, a.starts_at
      into v_id, v_status, v_starts_at
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash
      for update of a;
  end if;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33: cancel only while MORE than 3 hours remain; exactly 3 hours
  -- (or anything less) is rejected server-side. An unanchored appointment
  -- (no starts_at, e.g. a legacy row) cannot prove the window, so it fails
  -- closed here and the patient is directed to the clinic.
  if v_starts_at is null or v_starts_at <= now() + interval '3 hours' then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- The change-event trigger records the credential the patient used, so
  -- the clinic's n8n workflow learns about session-driven changes too
  -- (transaction-local; a rollback discards it).
  if p_session_token is not null then
    perform set_config('app.change_authorization_hash', v_hash, true);
  end if;

  -- Status guarded at write time: even if the state changed while this call
  -- was waiting a commit (staff panel or a racing self-service call), a
  -- non-confirmed visit is never cancelled again.
  update public.appointments
     set status = 'cancelled'
   where id = v_id
     and status = 'confirmed';
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Cancellation is terminal: drop the token rows so the e-mailed link
  -- becomes single-use and can no longer probe appointment state. This is
  -- credential-independent (issue #125): a session-driven cancellation
  -- kills the link exactly as a link-driven one does. Session rows stay —
  -- their residual power is bounded by their own expiry.
  delete from public.appointment_access_tokens
   where appointment_id = v_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;

-- Reschedule: every rule (until-visit-start cutoff, 2-hour lead, 30-day
-- horizon, 15-minute grid, bounded visit fit, hours, conflicts, exclusion
-- constraint) stays exactly as issued by 20261109200000 — the ONLY change
-- is which table the credential resolves against. Cutoffs are therefore
-- credential-independent by construction: one code path, one place.
create or replace function public.self_service_reschedule(
  p_token text,
  p_start timestamptz,
  p_session_token text default null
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
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  if p_session_token is not null then
    select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
      into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now();
  else
    select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
      into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash;
  end if;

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

  -- The change-event trigger records the credential the patient used, so
  -- the clinic's n8n workflow learns about session-driven changes too.
  if p_session_token is not null then
    perform set_config('app.change_authorization_hash', v_hash, true);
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
revoke execute on function public.self_service_reschedule(text, timestamptz, text) from public;
grant execute on function public.self_service_reschedule(text, timestamptz, text) to anon, authenticated;

-- The superseded single-credential signatures are dead surface: the Edge
-- Function now always states which credential it carries. Direct anon RPC
-- callers keep the exact same power through the new signatures (the
-- credential still has to exist and be live), so nothing widens.
drop function if exists public.self_service_get(text);
drop function if exists public.self_service_cancel(text);
drop function if exists public.self_service_reschedule(text, timestamptz);
