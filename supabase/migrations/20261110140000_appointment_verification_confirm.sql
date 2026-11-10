-- Verification-code confirm (issue #124, spec #122 slice 2).
--
-- The patient exchanges the delivered 6-digit code for a bounded session
-- token: 15 minutes, scoped to exactly one appointment. Wrong, expired, and
-- consumed codes are indistinguishable in the failure envelope; the third
-- wrong attempt locks verification for the whole booking for 15 minutes;
-- a successful confirm consumes the code so replay never works.
--
-- Sessions follow the self-service token discipline: random 32-byte
-- base64url, stored hash-only, expiry checked at use time. Both RPCs are
-- granted to service_role ONLY (called by the public-clinic-api Edge
-- Function); anon keys can never mint or read sessions.

create table if not exists public.appointment_sessions (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete cascade,
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create unique index if not exists appointment_sessions_token_hash_key
  on public.appointment_sessions (token_hash);

create index if not exists appointment_sessions_appointment_idx
  on public.appointment_sessions (appointment_id, created_at);

alter table public.appointment_sessions enable row level security;
revoke all on table public.appointment_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.appointment_sessions to service_role;

-- The request RPC gains one rule with slice 2: while the booking's
-- verification is locked out (3 wrong confirms), no new code is minted —
-- silently, so the patient envelope stays indistinguishable. The rest is
-- unchanged from migration 20261110130000.
create or replace function public.appointment_verification_request(p_booking_reference text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reference text;
  v_appointment public.appointments;
  v_recent integer;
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

  -- Serialize per booking: the throttle check and the code insert must be
  -- atomic — duplicates are made impossible at the storage layer, never by
  -- sender discipline (the repo's doctrine for one-live-row resources).
  perform pg_advisory_xact_lock(hashtextextended(v_appointment.id::text, 0));

  -- Stale rows expire on any call (no cron), BEFORE the throttle counts: an
  -- expired code no longer consumes the rolling-hour budget.
  delete from public.appointment_verifications
   where expires_at < now();

  -- A booking-wide lockout (3 wrong confirms) also suppresses new codes:
  -- a fresh row must never become the brute-force side door around the
  -- lock. Suppression is silent and answers the same not_found shape.
  if exists (
    select 1
      from public.appointment_verifications
     where appointment_id = v_appointment.id
       and lockout_until > now()
  ) then
    return jsonb_build_object('ok', false, 'code', 'suppressed');
  end if;

  -- Per-booking throttles (spec #122): at most one code per 60 seconds and
  -- at most three live codes per rolling hour. Suppression is silent and
  -- answers the same not_found shape — the Edge Function's patient envelope
  -- is byte-identical either way.
  select count(*) into v_recent
    from public.appointment_verifications
   where appointment_id = v_appointment.id
     and created_at >= now() - interval '1 hour';
  if v_recent >= 3 then
    return jsonb_build_object('ok', false, 'code', 'suppressed');
  end if;
  if exists (
    select 1
      from public.appointment_verifications
     where appointment_id = v_appointment.id
       and created_at >= now() - interval '60 seconds'
  ) then
    return jsonb_build_object('ok', false, 'code', 'suppressed');
  end if;

  -- Uniformly random 6-digit code: rejection-sample the 32-bit pool down to
  -- 4294 full cycles of 10^6 (rejects ~0.2%), so no modulo bias remains.
  loop
    v_raw := ('x' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8))::bit(32)::bigint;
    exit when v_raw < 4294000000;
  end loop;
  v_code := lpad((v_raw % 1000000)::text, 6, '0');
  v_expires_at := now() + interval '10 minutes';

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
  'Issues a 6-digit verification code for a confirmed booking (issue #123). Hash-only storage; raw code returns to the service-role Edge Function caller only. Per-booking throttles (1/60s, 3/hour) and a booking-wide lockout answer suppressed; unknown or non-confirmed references answer not_found.';

create or replace function public.appointment_verification_confirm(p_booking_reference text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reference text;
  v_code text;
  v_appointment_id uuid;
  v_verification public.appointment_verifications;
  v_lockout_until timestamptz;
  v_attempts integer;
  v_token text;
  v_session_id uuid;
  -- The wrong-attempt budget (spec #122): the 3rd wrong attempt starts the
  -- 15-minute booking-wide lockout. One constant, cited everywhere.
  v_max_attempts constant integer := 3;
begin
  -- Defensive shape check (the Edge Function validates first): a malformed
  -- reference or code answers the SAME failure envelope as a wrong code —
  -- no oracle distinguishes them.
  v_reference := upper(btrim(coalesce(p_booking_reference, '')));
  v_code := btrim(coalesce(p_code, ''));
  if v_reference !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' or v_code !~ '^\d{6}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code', 'attempts_left', v_max_attempts);
  end if;

  select id into v_appointment_id
    from public.appointments
   where booking_reference = v_reference
     and status = 'confirmed'
   limit 1;
  if v_appointment_id is null then
    -- An unknown (or non-confirmed) reference: the same envelope as any
    -- other failure, with the full fresh budget.
    return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code', 'attempts_left', v_max_attempts);
  end if;

  -- Serialize per booking: attempt counting, lockout, consumption, and the
  -- session insert must be atomic (no concurrent confirm can double-spend
  -- the code or race the lockout).
  perform pg_advisory_xact_lock(hashtextextended(v_appointment_id::text, 0));

  -- Stale rows expire on any call (no cron): sessions and codes that outlived
  -- their validity are dropped before any decision reads them.
  delete from public.appointment_sessions
   where expires_at < now();
  delete from public.appointment_verifications
   where expires_at < now();

  -- A lockout is booking-wide and resets once it passes: a moment of
  -- distraction must not lock the patient out forever.
  select max(lockout_until) into v_lockout_until
    from public.appointment_verifications
   where appointment_id = v_appointment_id;
  if v_lockout_until is not null and v_lockout_until <= now() then
    update public.appointment_verifications
       set attempts = 0, lockout_until = null
     where appointment_id = v_appointment_id
       and lockout_until is not null and lockout_until <= now();
    v_lockout_until := null;
  end if;

  -- The booking's live verification row: unconsumed and unexpired. The
  -- latest row is THE code the patient holds (request mints at most one
  -- live code per 60 seconds and clears consumed rows' purpose).
  select * into v_verification
    from public.appointment_verifications
   where appointment_id = v_appointment_id
     and consumed_at is null
     and expires_at > now()
   order by created_at desc
   limit 1;

  if v_verification.id is null then
    -- Expired or consumed code: indistinguishable from a wrong one. The
    -- reported budget comes from the booking's most recent row, or the
    -- fresh budget when no row exists.
    select coalesce(max(attempts), 0) into v_attempts
      from public.appointment_verifications
     where appointment_id = v_appointment_id;
    return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code',
      'attempts_left', greatest(v_max_attempts - v_attempts, 0));
  end if;

  if v_lockout_until is not null then
    -- Locked out: refuse without revealing more. attempts_left is already
    -- 0 on the locked row by construction.
    return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code', 'attempts_left', 0);
  end if;

  if encode(extensions.digest(v_code, 'sha256'), 'hex') <> v_verification.code_hash then
    -- Wrong code: count the attempt; the 3rd starts the 15-minute
    -- booking-wide lockout.
    update public.appointment_verifications
       set attempts = attempts + 1
     where id = v_verification.id
    returning attempts into v_attempts;
    if v_attempts >= v_max_attempts then
      update public.appointment_verifications
         set lockout_until = now() + interval '15 minutes'
       where id = v_verification.id;
      return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code', 'attempts_left', 0);
    end if;
    return jsonb_build_object('ok', false, 'code', 'invalid_or_expired_code',
      'attempts_left', v_max_attempts - v_attempts);
  end if;

  -- Correct code: consume it (single-use — replay never works) and mint
  -- the session token, stored hash-only, scoped to this one appointment.
  update public.appointment_verifications
     set consumed_at = now()
   where id = v_verification.id;

  v_token := rtrim(translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
  insert into public.appointment_sessions
    (appointment_id, token_hash, expires_at)
  values
    (v_appointment_id,
     encode(extensions.digest(v_token, 'sha256'), 'hex'),
     now() + interval '15 minutes')
  returning id into v_session_id;

  return jsonb_build_object(
    'ok', true,
    'session_token', v_token,
    'expires_in_seconds', 900,
    'appointment_id', v_appointment_id,
    'session_id', v_session_id
  );
end;
$$;

revoke execute on function public.appointment_verification_confirm(text, text) from public, anon, authenticated;
grant execute on function public.appointment_verification_confirm(text, text) to service_role;

comment on function public.appointment_verification_confirm(text, text) is
  'Exchanges a verification code for a 15-minute session token scoped to one appointment (issue #124). Wrong/expired/consumed/locked answers share one envelope with attempts_left; the 3rd wrong attempt locks the booking 15 minutes; codes are single-use; sessions are hash-only.';
