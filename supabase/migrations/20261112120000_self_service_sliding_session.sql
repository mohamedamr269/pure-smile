-- Sliding self-service session (issue #132, spec: verification recovery
-- follow-up to issues #122-#126).
--
-- The session token minted by the confirm endpoint is now ACTIVITY-BOUND
-- instead of confirm-bound: it stays valid for 15 minutes from the most
-- recent successful use, not from the moment the code was exchanged. Every
-- session-authenticated self-service operation that succeeds — lookup,
-- reschedule — refreshes the stored expiry to now + 15 minutes. Failed
-- attempts never refresh: a verdict like conflict, cutoff, or not_found is
-- not a use. A session left idle for the full window dies exactly as
-- before, answering the same not_found verdict, and its stale row is
-- dropped on the next call (the no-cron discipline).
--
-- Cancellation is now terminal for the session as well: the session rows
-- die together with the link-token rows, so nothing survives to poll a
-- dead booking (previously a session kept read-only power bounded by its
-- own expiry; with sliding refresh that residual power would never stop
-- renewing itself while polled — termination is the honest boundary).
--
-- The link-token branch never refreshes: the long-lived WhatsApp link is
-- not an activity signal for the session, and its own lifetime is
-- unchanged (single-use on cancel, otherwise unbounded).
--
-- The verification code itself is untouched: 10-minute expiry, single-use
-- consumption, hash-only storage, the 3-attempts lockout, and the
-- per-booking request throttles all keep their contracts (issues
-- #123-#125, ADR-0009). The confirm response keeps returning
-- `expires_in_seconds: 900`, now documented as the inactivity window.
--
-- Change-event attribution (the transaction-local GUC) is untouched: the
-- refresh is a credential-owned write and publishes no event of its own.

-- Lookup: identical envelope for either credential. The session branch
-- additionally refreshes the window on success — the resolution itself is
-- the use, so the refresh happens only after the not_found verdict is
-- ruled out.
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

  -- Sliding session (issue #132): a successful session lookup is a use —
  -- pay the inactivity window back in full. The link-token branch never
  -- touches the session row.
  if p_session_token is not null then
    update public.appointment_sessions
       set expires_at = now() + interval '15 minutes'
     where token_hash = v_hash;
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
-- token-row deletion under either credential. Issue #132 makes the
-- termination complete: the session rows are dropped with the link rows,
-- so a cancelled visit answers not_found under BOTH credentials from that
-- instant on (no residual read-only power survives a cancel).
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
  -- kills the link exactly as a link-driven one does.
  delete from public.appointment_access_tokens
   where appointment_id = v_id;

  -- Issue #132: terminal for the session as well — the session rows die
  -- with the link rows, so no residual power survives to poll a dead
  -- booking (with sliding refresh such a residual would never stop
  -- renewing itself while polled).
  delete from public.appointment_sessions
   where appointment_id = v_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;

-- Reschedule: every rule (until-visit-start cutoff, 2-hour lead, 30-day
-- horizon, 15-minute grid, bounded visit fit, hours, conflicts, exclusion
-- constraint) stays exactly as issued by 20261109200000. The sliding
-- window is the only behavioural addition: a SUCCESSFUL move (the final
-- ok verdict, past every gate) refreshes the session's expiry; any earlier
-- verdict leaves it untouched.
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

  -- Sliding session (issue #132): the move succeeded, so the session's
  -- inactivity window is paid back in full. The link-token branch never
  -- touches the session row.
  if p_session_token is not null then
    update public.appointment_sessions
       set expires_at = now() + interval '15 minutes'
     where token_hash = v_hash;
  end if;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz, text) from public;
grant execute on function public.self_service_reschedule(text, timestamptz, text) to anon, authenticated;
