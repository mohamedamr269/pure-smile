-- Patient-facing booking with idempotent retries (issue #65).
--
-- The patient booking API (public-clinic-api POST /v1/appointments/booking)
-- must survive network retries WITHOUT creating duplicate appointments, and
-- must reject an Idempotency-Key that is re-used with a DIFFERENT payload.
--
-- Design:
--   * A dedicated, bounded table `appointment_booking_idempotency` holds one
--     claim per SHA-256-hashed key (the raw key is never stored). The claim
--     is inserted and row-locked BEFORE the booking runs, so concurrent
--     retries of the same key serialize deterministically instead of each
--     calling `book_appointment`.
--   * Only a SUCCESSFUL attempt ever writes its response back to the claim.
--     A failed attempt (any `ok: false` verdict: conflict, too_soon, ...)
--     deletes its claim inside the same transaction, so a genuine retry
--     gets a fresh server-side availability check — nothing can ever be
--     replayed from a failed attempt, and a failed attempt can never have
--     created an appointment to duplicate.
--   * The claim carries a SHA-256 payload hash of the FULL canonicalized
--     request (doctor, services, start, contact data, notes). Re-using one
--     key with a different payload answers `idempotency_key_reuse` without
--     touching booking state.
--   * The whole claim (insert/update/delete) lives in the same transaction
--     as the booking: a crash rolls both back; a committed booking always
--     has its replayable response.
--   * Bounded storage: every call expires claims older than 7 days
--     (indexed on created_at; one row per key exactly). The table holds no
--     personal data beyond the booking response envelope (which carries only
--     the machine verdicts and the booking reference).
--
-- Availability itself stays exactly the existing atomic `book_appointment`
-- seam (issue #2/#27/#47): doctor-row serialization, the per-phone advisory
-- lock, published-hours/cutoff checks, and the overlap exclusion constraint.
-- RLS: the table is enabled for RLS with NO policies and all grants revoked
-- from anon/authenticated — it is reachable only inside this
-- security-definer RPC, so no caller can read, forge, or enumerate claims.

create table if not exists public.appointment_booking_idempotency (
  key_hash text primary key check (key_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  appointment_id uuid references public.appointments (id) on delete cascade,
  response jsonb check (jsonb_typeof(response) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists appointment_booking_idempotency_created_idx
  on public.appointment_booking_idempotency (created_at);

alter table public.appointment_booking_idempotency enable row level security;
revoke all on table public.appointment_booking_idempotency
  from anon, authenticated, public;

create or replace function public.book_appointment_idempotent(
  p_idempotency_key text,
  p_doctor text,
  p_services text[],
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
  v_key text;
  v_key_hash text;
  v_payload_hash text;
  v_claim record;
  v_result jsonb;
begin
  -- Bounded storage: expire claims older than 7 days on any call (no cron;
  -- the created_at index keeps this cheap).
  delete from public.appointment_booking_idempotency
   where created_at < now() - interval '7 days';

  v_key := btrim(coalesce(p_idempotency_key, ''));
  if v_key = '' then
    return jsonb_build_object('ok', false, 'code', 'missing_idempotency_key');
  end if;
  if length(v_key) > 200 then
    return jsonb_build_object('ok', false, 'code', 'invalid_idempotency_key');
  end if;

  -- The scope salt pins this key namespace to the patient booking API; the
  -- canonicalized payload (jsonb sorts keys, array order preserved; the
  -- start instant rendered once at UTC) makes any different retry payload
  -- detectable at the byte level.
  v_key_hash := encode(
    extensions.digest('patient-booking/v1' || chr(10) || v_key, 'sha256'),
    'hex'
  );
  v_payload_hash := encode(
    extensions.digest(
      (select jsonb_build_object(
        'doctor', p_doctor,
        'services', to_jsonb(p_services),
        'start', to_char(p_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'full_name', p_full_name,
        'phone', p_phone,
        'email', p_email,
        'notes', p_notes
      ))::text,
      'sha256'
    ),
    'hex'
  );

  -- Claim FIRST: the row is reserved under our transaction before any
  -- booking work. A concurrent retry of the same key blocks here (FOR
  -- UPDATE) and sees our committed outcome instead of racing the slot.
  insert into public.appointment_booking_idempotency
    (key_hash, payload_hash)
  values (v_key_hash, v_payload_hash)
  on conflict (key_hash) do nothing;

  select payload_hash, response
    into v_claim
    from public.appointment_booking_idempotency
   where key_hash = v_key_hash
   for update;

  if not found then
    -- Unreachable without a bug (the insert above just created the row);
    -- fail closed rather than booking unkeyed.
    return jsonb_build_object('ok', false, 'code', 'idempotency_key_reuse');
  end if;

  -- Same key, different request: rejected without any booking work.
  if v_claim.payload_hash is distinct from v_payload_hash then
    return jsonb_build_object('ok', false, 'code', 'idempotency_key_reuse');
  end if;

  -- Committed outcome of our own payload: replay it exactly (no second
  -- appointment is ever created for a repeated identical request).
  if v_claim.response is not null then
    return v_claim.response || jsonb_build_object('replayed', true);
  end if;

  -- Our own fresh claim: run the UNCHANGED atomic availability seam.
  v_result := public.book_appointment(
    p_doctor, p_services, p_start, p_full_name, p_phone, p_email, p_notes
  );

  if coalesce((v_result ->> 'ok')::boolean, false) then
    update public.appointment_booking_idempotency
       set response = v_result,
           appointment_id = (v_result ->> 'id')::uuid
     where key_hash = v_key_hash;
    return v_result || jsonb_build_object('replayed', false);
  end if;

  -- Failed attempt: drop the claim so a genuine later retry re-checks
  -- availability fresh (failed attempts can never be replayed, and they
  -- never created an appointment to duplicate).
  delete from public.appointment_booking_idempotency
   where key_hash = v_key_hash;
  return v_result;
end;
$$;
revoke execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text)
  from public;
grant execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text)
  to anon, authenticated;

comment on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text) is
  'Patient booking with Idempotency-Key retries (issue #65). Delegates reservation to public.book_appointment unchanged; one claim row per hashed key, success responses replayed, different-payload key reuse rejected with idempotency_key_reuse. EXECUTE granted to anon/authenticated (the public-clinic-api edge function calls it under the anon role).';

comment on table public.appointment_booking_idempotency is
  'Idempotency claims for the patient booking API (issue #65). One row per SHA-256-hashed Idempotency-Key; no raw key or personal data beyond the booking response envelope. RLS enabled with no policies: reachable only inside book_appointment_idempotent.';
