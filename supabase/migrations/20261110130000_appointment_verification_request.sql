-- Verification-code request (issue #123, spec #122).
--
-- A patient holding only the readable Booking ID can ask for a 6-digit code
-- to be sent to the appointment's registered phone. The code exists in raw
-- form ONLY inside the webhook event delivered to the clinic's n8n flow:
-- this table stores its SHA-256 hash exclusively, so a database read can
-- never reveal a usable code.
--
-- The request RPC is granted to service_role ONLY: it is called by the
-- public-clinic-api Edge Function, which owns the rate limiting and answers
-- the patient with an indistinguishable envelope — the raw code never
-- crosses the anon boundary and never enters a queued-events table.

create table if not exists public.appointment_verifications (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete cascade,
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  lockout_until timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists appointment_verifications_appointment_idx
  on public.appointment_verifications (appointment_id, created_at);

alter table public.appointment_verifications enable row level security;
revoke all on table public.appointment_verifications from public, anon, authenticated;
grant select, insert, update, delete on table public.appointment_verifications to service_role;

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
  'Issues a 6-digit verification code for a confirmed booking (issue #123). Hash-only storage; raw code returns to the service-role Edge Function caller only. Per-booking throttles (1/60s, 3/hour) answer suppressed; unknown or non-confirmed references answer not_found.';
