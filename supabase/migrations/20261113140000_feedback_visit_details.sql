-- Feedback visit details (issue #159; parent spec #156).
--
-- The tracer slice (#157) stored only contact details and the overall
-- rating. This slice adds the visit context every submission carries from
-- now on:
--
--   * `service_slug` / `doctor_slug` — the existing clinic catalog's text
--     keys (public.services / public.doctors are slug-keyed). Referential
--     integrity holds at the FK level; ACTIVENESS and the doctor-service
--     membership are validated in the RPC (a FK alone would accept an
--     inactive row).
--   * `visit_date` — the Cairo-calendar day the visit happened. The RPC
--     refuses a future day; the check constraint refuses impossible days
--     is unnecessary (a real DATE column cannot hold 2026-02-30).
--   * The columns are NOT NULL: a submission without its visit context is
--     not a feedback row. The tracer is unshipped, so no backfill exists.
--
-- The storage RPC `submit_feedback` is widened in place: the extra
-- parameters re-validate the visit details defensively (the Edge Function
-- boundary is the primary gate; this keeps a direct anon RPC call honest)
-- and the old 7-parameter signature is dropped so exactly one write seam
-- remains.

alter table public.feedback_submissions
  add column service_slug text not null,
  add column doctor_slug text not null,
  add column visit_date date not null;

alter table public.feedback_submissions
  add constraint feedback_submissions_service_fk
    foreign key (service_slug) references public.services (slug)
    on delete restrict;
alter table public.feedback_submissions
  add constraint feedback_submissions_doctor_fk
    foreign key (doctor_slug) references public.doctors (slug)
    on delete restrict;

comment on column public.feedback_submissions.service_slug is
  'The clinic catalog service the visit was for (issue #159); activeness and doctor membership are validated at the write seam.';
comment on column public.feedback_submissions.doctor_slug is
  'The clinic catalog doctor of the visit (issue #159); must offer the service per public.doctor_services.';
comment on column public.feedback_submissions.visit_date is
  'The Cairo-calendar day of the visit (issue #159); never in the future.';

-- ---------------------------------------------------------------------------
-- submit_feedback: the single anonymous write seam, now carrying the visit
-- details. Same idempotency and consent rules as the tracer (#157); the
-- visit details are validated against the live catalog on every call.
-- ---------------------------------------------------------------------------
drop function if exists public.submit_feedback(text, text, text, text, text, int, boolean);

create or replace function public.submit_feedback(
  p_submission_token text,
  p_patient_name text,
  p_patient_phone text,
  p_patient_email text,
  p_language text,
  p_service_slug text,
  p_doctor_slug text,
  p_visit_date date,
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
  v_service_slug text;
  v_doctor_slug text;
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

  -- Visit details (issue #159): the service and doctor must exist AND be
  -- active, and the doctor must offer the service per the catalog's
  -- doctor_services relation. Unknown and inactive share one verdict so
  -- the public surface never reveals which catalog keys exist.
  v_service_slug := btrim(coalesce(p_service_slug, ''));
  if v_service_slug = '' or char_length(v_service_slug) > 120 then
    return jsonb_build_object('ok', false, 'code', 'invalid_service');
  end if;
  if not exists (
    select 1 from public.services
    where slug = v_service_slug and is_active
  ) then
    return jsonb_build_object('ok', false, 'code', 'invalid_service');
  end if;

  v_doctor_slug := btrim(coalesce(p_doctor_slug, ''));
  if v_doctor_slug = '' or char_length(v_doctor_slug) > 120 then
    return jsonb_build_object('ok', false, 'code', 'invalid_doctor');
  end if;
  if not exists (
    select 1 from public.doctors
    where slug = v_doctor_slug and is_active
  ) then
    return jsonb_build_object('ok', false, 'code', 'invalid_doctor');
  end if;

  if not exists (
    select 1 from public.doctor_services
    where doctor_slug = v_doctor_slug and service_slug = v_service_slug
  ) then
    return jsonb_build_object('ok', false, 'code', 'doctor_service_mismatch');
  end if;

  -- The visit already happened: never in the future on the clinic's Cairo
  -- calendar (the parameter arrives as a DATE; a malformed day never
  -- parses and PostgREST refuses it before this point).
  if p_visit_date is null
     or p_visit_date > (now() at time zone 'Africa/Cairo')::date then
    return jsonb_build_object('ok', false, 'code', 'invalid_visit_date');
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
    service_slug,
    doctor_slug,
    visit_date,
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
    v_service_slug,
    v_doctor_slug,
    p_visit_date,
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
revoke execute on function public.submit_feedback(text, text, text, text, text, text, text, date, int, boolean) from public;
grant execute on function public.submit_feedback(text, text, text, text, text, text, text, date, int, boolean) to anon, authenticated;

comment on function public.submit_feedback(text, text, text, text, text, text, text, date, int, boolean) is
  'The single anonymous feedback write seam (issues #157/#159): defensive re-validation incl. live-catalog visit details, server-stamped consent, hash-only idempotent insert-one-replay-rest.';
