-- Feedback submissions (issue #157; parent spec #156).
--
-- The tracer slice of the patient feedback feature: one public, anonymous
-- submission path that stores exactly one row per submission with
-- processing status `pending`. Analysis-webhook delivery, the analysis
-- table, conditional answers, and the staff dashboard arrive in later
-- slices of the parent spec â€” this migration carries only what the public
-- submission needs, so the stored shape stays extensible (answer columns
-- and tables can be added without touching these rules).
--
--   * `feedback_code` â€” a readable reference following the booking
--     reference pattern (issue #26): `FB-` + the Cairo calendar year + eight
--     characters from the visually-unambiguous alphabet (no O/0, I/1/L).
--     Random, unguessable, allocated SERVER-SIDE for every insert path via
--     a BEFORE INSERT trigger, with DB-level uniqueness (unique index +
--     format CHECK) and the same advisory-lock collision protocol.
--   * `submission_token` â€” a client-generated idempotency key. Stored
--     HASH-ONLY (SHA-256 hex) with a unique index: a double-click or a
--     network retry with the same token inserts exactly one row and replays
--     the committed answer. The token grants no read or manage access â€”
--     only staff can see submissions.
--   * Consent is a hard gate with a SERVER-stamped timestamp: the RPC
--     refuses every submission whose consent flag is not exactly true, and
--     `consented_at` records when the clinic was given the consent, not
--     what the client claimed.
--   * Contact fields re-validate at the database boundary (plausible
--     phone, plausible email), mirroring the website and Edge Function
--     checks. The phone arrives already normalized to E.164 (+20â€¦).
--   * RLS is deny-all: no policies exist, every grant to anon/authenticated
--     is revoked, and anonymous callers can write only through the
--     SECURITY DEFINER `submit_feedback` RPC â€” they can never read rows.

create or replace function public.generate_feedback_code(p_attempts integer default 25)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Read-aloud alphabet: digits 2-9 and letters minus I, L, O, 0, 1 â€” the
  -- same alphabet the booking references use (issue #26).
  v_alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_year text;
  v_code text;
  v_block text;
  v_bytes bytea;
  v_i int;
  v_j int;
  v_attempt int := 0;
begin
  v_year := to_char((now() at time zone 'Africa/Cairo')::date, 'YYYY');
  loop
    v_attempt := v_attempt + 1;
    if v_attempt > greatest(coalesce(p_attempts, 25), 1) then
      raise exception 'unable to allocate a unique feedback code after % attempts', v_attempt - 1;
    end if;
    v_bytes := extensions.gen_random_bytes(8);
    v_block := '';
    for v_i in 1..8 loop
      v_j := (get_byte(v_bytes, v_i - 1) % length(v_alphabet)) + 1;
      v_block := v_block || substr(v_alphabet, v_j, 1);
    end loop;
    v_code := 'FB-' || v_year || '-' || v_block;
    -- Serialize a same-code collision so the second generator sees the
    -- committed code and retries before the unique index is checked.
    perform pg_advisory_xact_lock(pg_catalog.hashtext(v_code)::bigint);
    exit when not exists (
      select 1 from public.feedback_submissions where feedback_code = v_code
    );
  end loop;
  return v_code;
end;
$$;
revoke execute on function public.generate_feedback_code(integer) from public, anon, authenticated;
grant execute on function public.generate_feedback_code(integer) to service_role;

create table if not exists public.feedback_submissions (
  id uuid primary key default extensions.gen_random_uuid(),
  feedback_code text,
  submission_token_hash text not null,
  patient_name text not null,
  patient_phone text not null,
  patient_email text,
  language text not null,
  overall_rating smallint not null,
  consented_at timestamptz not null,
  processing_status text not null default 'pending',
  created_at timestamptz not null default now()
);

-- The stored language is one of the two supported display languages.
alter table public.feedback_submissions
  add constraint feedback_submissions_language_check
  check (language in ('ar', 'en'));
alter table public.feedback_submissions
  add constraint feedback_submissions_rating_check
  check (overall_rating between 1 and 5);
-- Status vocabulary of the parent spec (#156): the analysis delivery moves
-- pending -> sent/failed, the analysis callback moves sent -> analyzed.
alter table public.feedback_submissions
  add constraint feedback_submissions_status_check
  check (processing_status in ('pending', 'sent', 'failed', 'analyzed'));

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.feedback_submissions'::regclass
      and conname = 'feedback_submissions_code_format'
  ) then
    alter table public.feedback_submissions
      add constraint feedback_submissions_code_format
      check (feedback_code ~ '^FB-[0-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$');
  end if;
end;
$$;

create unique index if not exists feedback_submissions_code_key
  on public.feedback_submissions (feedback_code);
create unique index if not exists feedback_submissions_token_hash_key
  on public.feedback_submissions (submission_token_hash);

alter table public.feedback_submissions alter column feedback_code set not null;

-- Every insert path gets a server-allocated code; changing one is refused.
create or replace function public.ensure_feedback_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.feedback_code := public.generate_feedback_code();
  return new;
end;
$$;
revoke execute on function public.ensure_feedback_code() from public, anon, authenticated;
drop trigger if exists feedback_submissions_ensure_code on public.feedback_submissions;
create trigger feedback_submissions_ensure_code
  before insert on public.feedback_submissions
  for each row
  execute function public.ensure_feedback_code();

create or replace function public.prevent_feedback_code_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.feedback_code is distinct from old.feedback_code then
    raise exception using errcode = 'check_violation', message = 'Feedback codes cannot be changed';
  end if;
  return new;
end;
$$;
revoke execute on function public.prevent_feedback_code_change() from public, anon, authenticated;
drop trigger if exists feedback_submissions_code_immutable on public.feedback_submissions;
create trigger feedback_submissions_code_immutable
  before update of feedback_code on public.feedback_submissions
  for each row
  execute function public.prevent_feedback_code_change();

-- Row level security: deny everything for every direct caller.
alter table public.feedback_submissions enable row level security;
revoke all on table public.feedback_submissions from anon, authenticated, public;
create policy "No direct feedback_submissions access"
  on public.feedback_submissions
  for all
  using (false)
  with check (false);

-- Contact plausibility at the storage boundary (mirrors the website and
-- Edge Function checks; the phone arrives in canonical +20â€¦ form).
create or replace function public.is_plausible_feedback_contact()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if not public.is_plausible_contact_phone(new.patient_phone) then
    raise check_violation using message = 'invalid_phone';
  end if;
  if new.patient_email is not null and btrim(new.patient_email) <> ''
     and new.patient_email !~* $email$^([A-Z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?(\.[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?)+$$email$ then
    raise check_violation using message = 'invalid_email';
  end if;
  return new;
end;
$function$;
drop trigger if exists validate_feedback_contact_fields on public.feedback_submissions;
create trigger validate_feedback_contact_fields
  before insert or update of patient_phone, patient_email on public.feedback_submissions
  for each row execute function public.is_plausible_feedback_contact();

-- ---------------------------------------------------------------------------
-- submit_feedback: the single anonymous write seam.
--
-- Re-validates everything defensively (the Edge Function boundary is the
-- primary gate; this is what keeps a direct anon RPC call honest), hashes
-- the submission token, and makes a retry with the same token replay the
-- committed row instead of inserting again. Consent is stamped server-side.
-- ---------------------------------------------------------------------------
create or replace function public.submit_feedback(
  p_submission_token text,
  p_patient_name text,
  p_patient_phone text,
  p_patient_email text,
  p_language text,
  p_overall_rating int,
  p_consented boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $feedback$
declare
  v_token text := coalesce(p_submission_token, '');
  v_hash text;
  v_name text;
  v_row public.feedback_submissions%rowtype;
begin
  -- Idempotency marker: opaque, bounded, URL-safe (hash-only storage).
  if v_token !~ '^[A-Za-z0-9_-]{16,200}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_token');
  end if;

  v_name := regexp_replace(coalesce(p_patient_name, ''), '[[:cntrl:]]', '', 'g');
  v_name := btrim(v_name);
  if char_length(v_name) < 2 or char_length(v_name) > 200 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;

  if not public.is_plausible_contact_phone(coalesce(p_patient_phone, '')) then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;

  if p_patient_email is not null and btrim(p_patient_email) <> ''
     and p_patient_email !~* $email$^([A-Z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?(\.[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?)+$$email$ then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  if p_language is null or p_language not in ('ar', 'en') then
    return jsonb_build_object('ok', false, 'code', 'invalid_language');
  end if;

  if p_overall_rating is null or p_overall_rating < 1 or p_overall_rating > 5
     or p_overall_rating::numeric <> floor(p_overall_rating) then
    return jsonb_build_object('ok', false, 'code', 'invalid_rating');
  end if;

  -- Consent is a hard requirement: nothing is stored without it.
  if p_consented is not true then
    return jsonb_build_object('ok', false, 'code', 'consent_required');
  end if;

  v_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  -- One row per submission token: the first write wins, every later
  -- replay of the same token returns the committed answer unchanged.
  insert into public.feedback_submissions (
    submission_token_hash,
    patient_name,
    patient_phone,
    patient_email,
    language,
    overall_rating,
    consented_at,
    processing_status
  ) values (
    v_hash,
    v_name,
    btrim(coalesce(p_patient_phone, '')),
    case when p_patient_email is null or btrim(p_patient_email) = '' then null
         else lower(btrim(p_patient_email)) end,
    p_language,
    p_overall_rating,
    now(),
    'pending'
  )
  on conflict (submission_token_hash) do nothing;

  if not found then
    select * into v_row from public.feedback_submissions
      where submission_token_hash = v_hash;
    if not found then
      -- Theoretically unreachable; refuse rather than fabricate a row.
      return jsonb_build_object('ok', false, 'code', 'invalid_submission');
    end if;
    return jsonb_build_object(
      'ok', true, 'code', null, 'duplicate', true,
      'feedback_code', v_row.feedback_code
    );
  end if;

  -- The freshly inserted row's code was allocated by the BEFORE INSERT
  -- trigger; read it back so the caller always receives the stored value.
  select * into v_row from public.feedback_submissions
    where submission_token_hash = v_hash;

  return jsonb_build_object(
    'ok', true, 'code', null, 'duplicate', false,
    'feedback_code', v_row.feedback_code
  );
end;
$feedback$;
revoke execute on function public.submit_feedback(text, text, text, text, text, int, boolean) from public;
grant execute on function public.submit_feedback(text, text, text, text, text, int, boolean) to anon, authenticated;

comment on table public.feedback_submissions is
  'Patient feedback submissions (issue #157): one anonymous-validated row per submission with a server-allocated readable FB code, hash-only idempotency token, and pending processing status.';
comment on function public.generate_feedback_code(integer) is
  'Readable feedback code allocator (FB-YYYY-XXXXXXXX, unambiguous alphabet, issue #26 pattern); serialized by advisory lock, retried on collision.';
comment on function public.submit_feedback(text, text, text, text, text, int, boolean) is
  'The single anonymous feedback write seam (issue #157): defensive re-validation, server-stamped consent, hash-only idempotent insert-one-replay-rest.';
