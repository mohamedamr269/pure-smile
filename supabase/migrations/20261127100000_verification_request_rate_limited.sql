-- Verification-request throttles become a distinguishable API verdict
-- (issue #172, spec #137 case `otp-request-throttling`).
--
-- The per-booking request budget was already enforced here (issue #123),
-- but its refusal verdict (`suppressed`) was deliberately indistinguishable:
-- the Edge Function answered the same `sent_if_found` envelope either way,
-- so no caller — and no acceptance case — could tell enforcement from its
-- absence, and a script could spam verification codes to any booking's
-- phone with no throttle signal at all (issue #172's observed failure:
-- four requests 600 ms apart, all "sent_if_found").
--
-- This migration replaces the function in place:
--   * the 60-second cooldown and the rolling-hour cap now answer
--     `{ok: false, code: 'rate_limited', retry_after_seconds: N}` — N is
--     the exact time until the NEXT request could succeed (the binding
--     constraint of the two budgets), computed from the stored request
--     timestamps, never guessed at the HTTP boundary;
--   * the rolling hour counts EVERY request inside the window, expired or
--     not, restoring the stated "3 per rolling hour" contract (issue
--     #172): previously expired codes were swept BEFORE counting, which
--     silently narrowed the budget to "3 live codes" (~10 minutes);
--   * the per-call sweep of expired rows stays (no cron; bounded storage
--     and expired codes stay unconfirmable), moved AFTER the budget count
--     so an expired code no longer refunds the hour;
--   * unknown/malformed references and non-confirmed bookings still answer
--     exactly `not_found` — no existence oracle — and the RPC remains
--     service-role-only.
--
-- Rollout order matters: apply THIS migration before deploying the
-- public-clinic-api function that maps `rate_limited` to the 429 envelope.
-- With the old function live, the new handler fail-closes (503) instead of
-- minting a code; with the new function live, the old handler keeps the old
-- silent behavior until it is redeployed. Neither window can mint codes
-- past the budget.

create or replace function public.appointment_verification_request(p_booking_reference text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reference text;
  v_appointment public.appointments;
  v_now timestamptz := now();
  v_recent integer;
  v_latest timestamptz;
  v_hour_gate timestamptz;
  v_code text;
  v_raw bigint;
  v_verification_id uuid;
  v_expires_at timestamptz;
begin
  -- Defensive shape check (the Edge Function validates first): any
  -- malformed or unknown reference answers the same not_found verdict —
  -- no oracle distinguishes them.
  v_reference := upper(btrim(coalesce(p_booking_reference, '')));
  if v_reference !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  select * into v_appointment
    from public.appointments
   where booking_reference = v_reference
   limit 1;
  if v_appointment.id is null or v_appointment.status <> 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- Serialize per booking: the budget check and the code insert must be
  -- atomic — duplicates are made impossible at the storage layer, never by
  -- sender discipline (the repo's doctrine for one-live-row resources).
  perform pg_advisory_xact_lock(hashtextextended(v_appointment.id::text, 0));

  -- Per-booking request budget (spec #122; surfaced distinguishably by
  -- issue #172): at most one request per 60 seconds and at most three per
  -- ROLLING hour. The rolling hour counts every request inside the window,
  -- expired or not, so an expired code never refunds the hour. The refusal
  -- reports the exact time until the next request could succeed.
  select count(*), max(created_at) into v_recent, v_latest
    from public.appointment_verifications
   where appointment_id = v_appointment.id
     and created_at >= v_now - interval '1 hour';

  if v_recent >= 3 then
    -- The third-newest request in the window leaves it exactly one hour
    -- after it was made — that is when a slot frees. The 60-second
    -- cooldown, when also violated, frees strictly earlier than this (the
    -- third-newest request is never younger than the newest), so this is
    -- always the binding constraint when both budgets are spent.
    select created_at into v_hour_gate
      from public.appointment_verifications
     where appointment_id = v_appointment.id
       and created_at >= v_now - interval '1 hour'
     order by created_at desc
     offset 2 limit 1;
    return jsonb_build_object(
      'ok', false,
      'code', 'rate_limited',
      'retry_after_seconds', greatest(1,
        ceil(extract(epoch from (v_hour_gate + interval '1 hour' - v_now)))::int));
  end if;

  if v_latest is not null and v_latest >= v_now - interval '60 seconds' then
    return jsonb_build_object(
      'ok', false,
      'code', 'rate_limited',
      'retry_after_seconds', greatest(1,
        ceil(extract(epoch from (v_latest + interval '60 seconds' - v_now)))::int));
  end if;

  -- Stale rows expire on any call (no cron), AFTER the budget counts: the
  -- sweep bounds storage and keeps expired codes unconfirmable, but an
  -- expired code no longer hides inside an unspent hour.
  delete from public.appointment_verifications
   where expires_at < v_now;

  -- Uniformly random 6-digit code: rejection-sample the 32-bit pool down to
  -- 4294 full cycles of 10^6 (rejects ~0.2%), so no modulo bias remains.
  loop
    v_raw := ('x' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8))::bit(32)::bigint;
    exit when v_raw < 4294000000;
  end loop;
  v_code := lpad((v_raw % 1000000)::text, 6, '0');
  v_expires_at := v_now + interval '10 minutes';

  insert into public.appointment_verifications
    (appointment_id, code_hash, expires_at)
  values
    (v_appointment.id,
     encode(extensions.digest(v_code, 'sha256'), 'hex'),
     v_expires_at)
  returning id into v_verification_id;

  -- The raw code returns ONLY to the service-role caller (the Edge
  -- Function), which forwards it into the verification.requested webhook
  -- event. It is never persisted raw and never returned to anon callers.
  return jsonb_build_object(
    'ok', true,
    'code', v_code,
    'appointment_id', v_appointment.id,
    'verification_id', v_verification_id,
    'expires_at', v_expires_at
  );
end;
$$;

revoke execute on function public.appointment_verification_request(text) from public, anon, authenticated;
grant execute on function public.appointment_verification_request(text) to service_role;

comment on function public.appointment_verification_request(text) is
  'Issues a 6-digit verification code for a confirmed booking (issue #123; #172 surfaces the request budget). Hash-only storage; raw code returns to the service-role Edge Function caller only. Per-booking budget (1/60s, 3/rolling hour) answers rate_limited with retry_after_seconds; unknown or non-confirmed references answer not_found.';
