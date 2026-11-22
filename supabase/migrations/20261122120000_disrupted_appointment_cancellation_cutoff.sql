-- Issue #208: patients resolve disrupted (reschedule_required) appointments
-- through the existing secure self-service link/session.
--
-- The state transition and reschedule rules already live in
-- 20261121120000_schedule_exception_impact_confirmation.sql. This migration
-- re-creates only the read/cancel pair so a disrupted visit follows the SAME
-- cancellation window and credential-revocation rules as any confirmed visit
-- (issue #33): online cancellation stays open while MORE than three hours
-- remain, regardless of status. Rescheduling remains open until the visit
-- starts.
--
-- It also closes two reporting gaps in the previous self-service view:
--   * a cancelled (or completed) visit never reports itself "cancellable";
--   * "cancellable" now matches the exact cutoff the cancel RPC enforces, so
--     the patient is never offered an action the server will refuse.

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
      'editable', (v_row.status in ('confirmed', 'reschedule_required') and v_row.starts_at is not null and v_row.starts_at > now()),
      -- Issue #208: one cancellation window for every resolvable state. The
      -- exact same predicate guards self_service_cancel, so the offer and the
      -- verdict can never disagree.
      'cancellable', (
        v_row.status in ('confirmed', 'reschedule_required')
        and v_row.starts_at is not null
        and v_row.starts_at > now() + interval '3 hours'
      )
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text, text) from public;
grant execute on function public.self_service_get(text, text) to anon, authenticated;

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

  if v_status not in ('confirmed', 'reschedule_required') then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33 remains authoritative for EVERY resolvable state, including a
  -- disrupted visit (issue #208): cancel only while MORE than 3 hours remain;
  -- exactly 3 hours (or anything less) is rejected server-side. An unanchored
  -- appointment cannot prove the window, so it fails closed and the patient is
  -- directed to the clinic. Rescheduling above stays open until the visit.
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
  -- non-resolvable visit is never cancelled again.
  update public.appointments
     set status = 'cancelled'
   where id = v_id
     and status in ('confirmed', 'reschedule_required');
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Cancellation is terminal: drop the token rows so the delivered link
  -- becomes single-use and can no longer probe appointment state. This is
  -- credential-independent (issue #125): a session-driven cancellation
  -- kills the link exactly as a link-driven one does.
  delete from public.appointment_access_tokens
   where appointment_id = v_id;

  -- Issue #132: terminal for the session as well — the session rows die
  -- with the link rows, so no residual power survives to poll a dead
  -- booking.
  delete from public.appointment_sessions
   where appointment_id = v_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;
