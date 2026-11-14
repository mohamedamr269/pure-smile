-- Feedback base answers (issue #160; parent spec #156).
--
-- The visit-details slice (#159) added the visit context. This slice adds
-- what every patient ANSWERS:
--
--   * `answers` jsonb — exactly the six base questions keyed by stable
--     question IDs (staff_satisfaction, waiting_time, cleanliness,
--     doctor_clear_helpful, recommend, contact_requested). Stored values
--     are the fixed English identifiers of the parent spec's agreed
--     vocabulary, independent of the display language; the conditional
--     branch keys of #161 extend this same object later. All six are
--     REQUIRED, and the storage RPC refuses any other key.
--   * `contact_requested` boolean — mirrored out of the answers object so
--     the dashboard's contact-request metrics are plain column reads.
--   * `free_text` text — the optional additional-comments step of this
--     ticket (the #161 negative path reuses it as the problem
--     description). Capped at 1000 characters by a CHECK so even a
--     service-role insert cannot exceed the cap.
--
-- The storage RPC `submit_feedback` is widened in place again: it
-- re-validates the answers vocabulary defensively (the Edge Function
-- boundary is the primary gate; this keeps a direct anon RPC call honest)
-- and reports the same per-question field codes the validator uses.

alter table public.feedback_submissions
  add column answers jsonb not null default '{}'::jsonb,
  add column contact_requested boolean not null default false,
  add column free_text text;

alter table public.feedback_submissions
  add constraint feedback_submissions_free_text_len
    check (free_text is null or char_length(free_text) <= 1000);

comment on column public.feedback_submissions.answers is
  'Base question answers keyed by stable question IDs (issue #160); values are the fixed English identifiers of the parent spec vocabulary. Conditional branch keys extend this object from issue #161.';
comment on column public.feedback_submissions.contact_requested is
  'Whether management should contact the patient (issue #160); mirrored from answers.contact_requested for dashboard queries.';
comment on column public.feedback_submissions.free_text is
  'The optional free text of a submission (issue #160 comments; issue #161 problem description), control-character-free and capped at 1000 characters.';

-- ---------------------------------------------------------------------------
-- submit_feedback: the single anonymous write seam, now carrying the
-- answers object and the free text. Same idempotency, consent, and
-- visit-details rules as before (issues #157/#159).
-- ---------------------------------------------------------------------------
drop function if exists public.submit_feedback(text, text, text, text, text, text, text, date, int, boolean);

create or replace function public.submit_feedback(
  p_submission_token text,
  p_patient_name text,
  p_patient_phone text,
  p_patient_email text,
  p_language text,
  p_service_slug text,
  p_doctor_slug text,
  p_visit_date date,
  p_answers jsonb,
  p_free_text text,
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
  v_answers jsonb;
  v_free_text text;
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

  -- Visit details (issue #159), unchanged: live-catalog activeness and
  -- doctor-service membership, Cairo-calendar ordering.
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

  if p_visit_date is null
     or p_visit_date > (now() at time zone 'Africa/Cairo')::date then
    return jsonb_build_object('ok', false, 'code', 'invalid_visit_date');
  end if;

  -- Base answers (issue #160): an object with EXACTLY the six stable
  -- question IDs, all required, each inside its closed vocabulary. The
  -- per-question codes mirror the Edge Function validator exactly.
  if p_answers is null or jsonb_typeof(p_answers) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;
  v_answers := p_answers;
  if exists (
    select 1
    from jsonb_object_keys(v_answers) as known(key)
    where known.key not in (
      'staff_satisfaction', 'waiting_time', 'cleanliness',
      'doctor_clear_helpful', 'recommend', 'contact_requested'
    )
  ) then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;

  if not v_answers ? 'staff_satisfaction'
     or jsonb_typeof(v_answers -> 'staff_satisfaction') is distinct from 'string'
     or (v_answers ->> 'staff_satisfaction') not in
        ('very_satisfied', 'satisfied', 'neutral', 'dissatisfied', 'very_dissatisfied') then
    return jsonb_build_object('ok', false, 'code', 'invalid_staff_satisfaction');
  end if;

  if not v_answers ? 'waiting_time'
     or jsonb_typeof(v_answers -> 'waiting_time') is distinct from 'string'
     or (v_answers ->> 'waiting_time') not in ('excellent', 'good', 'average', 'poor') then
    return jsonb_build_object('ok', false, 'code', 'invalid_waiting_time');
  end if;

  if not v_answers ? 'cleanliness'
     or jsonb_typeof(v_answers -> 'cleanliness') is distinct from 'string'
     or (v_answers ->> 'cleanliness') not in ('excellent', 'good', 'average', 'poor') then
    return jsonb_build_object('ok', false, 'code', 'invalid_cleanliness');
  end if;

  if not v_answers ? 'doctor_clear_helpful'
     or jsonb_typeof(v_answers -> 'doctor_clear_helpful') is distinct from 'string'
     or (v_answers ->> 'doctor_clear_helpful') not in
        ('yes_absolutely', 'somewhat', 'no', 'not_applicable') then
    return jsonb_build_object('ok', false, 'code', 'invalid_doctor_clear_helpful');
  end if;

  if not v_answers ? 'recommend'
     or jsonb_typeof(v_answers -> 'recommend') is distinct from 'string'
     or (v_answers ->> 'recommend') not in
        ('definitely', 'probably', 'not_sure', 'probably_not', 'definitely_not') then
    return jsonb_build_object('ok', false, 'code', 'invalid_recommend');
  end if;

  if not v_answers ? 'contact_requested'
     or jsonb_typeof(v_answers -> 'contact_requested') is distinct from 'boolean' then
    return jsonb_build_object('ok', false, 'code', 'invalid_contact_requested');
  end if;

  -- The optional free text: control-character-free, trimmed, capped; empty
  -- means no comment (null, never '').
  if p_free_text is null or btrim(p_free_text) = '' then
    v_free_text := null;
  else
    v_free_text := btrim(regexp_replace(p_free_text, '[[:cntrl:]]', '', 'g'));
    if char_length(v_free_text) > 1000 then
      return jsonb_build_object('ok', false, 'code', 'invalid_free_text');
    end if;
    if v_free_text = '' then
      v_free_text := null;
    end if;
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
    answers,
    contact_requested,
    free_text,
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
    v_answers,
    (v_answers ->> 'contact_requested')::boolean,
    v_free_text,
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
revoke execute on function public.submit_feedback(text, text, text, text, text, text, text, date, jsonb, text, int, boolean) from public;
grant execute on function public.submit_feedback(text, text, text, text, text, text, text, date, jsonb, text, int, boolean) to anon, authenticated;

comment on function public.submit_feedback(text, text, text, text, text, text, text, date, jsonb, text, int, boolean) is
  'The single anonymous feedback write seam (issues #157/#159/#160): defensive re-validation incl. the base-answers vocabulary and capped free text, server-stamped consent, hash-only idempotent insert-one-replay-rest.';
