-- Feedback conditional rating branches (issue #161; parent spec #156).
--
-- The base answers slice (#160) added the six required base questions.
-- This slice adds what ONLY SOME patients answer, driven by the overall
-- rating — one active branch per rating:
--
--   * rating 4-5  -> `positive`: the optional "what did you like most"
--                    free text (`liked_most`).
--   * rating 3    -> `neutral`: the REQUIRED multi-select of improvement
--                    areas (`improvement_areas`, from a fixed
--                    seven-value vocabulary) plus the optional
--                    improvement text (`improvement_text`).
--   * rating 1-2  -> `negative`: the REQUIRED multi-select of problem
--                    categories (`problem_categories`), the REQUIRED
--                    involved party (`involved_party`), the optional
--                    name-or-role of the involved staff/reception person
--                    (`involved_name`), and the REQUIRED problem
--                    description (`problem_description`, minimum 20
--                    characters after cleanup).
--
-- Branch answers live inside the SAME `answers` jsonb object as the base
-- questions, keyed by stable question IDs with fixed English identifier
-- values. No schema change is needed: the column already holds any
-- object. The storage RPC `submit_feedback` is widened in place again
-- (same 12-arg signature, new body) to validate the branches:
--
--   * keys of INACTIVE branches are refused outright (`invalid_answers`)
--     — the frontend omits them entirely, so their presence is malformed
--     input, and stored answer objects stay clean for analysis;
--   * required branch answers must be present and inside their closed
--     vocabularies (`invalid_<question_id>`, mirroring the Edge Function
--     validator exactly);
--   * branch free texts share the `free_text` cleanup (trim, control
--     characters stripped, 1000-character cap) and are OMITTED when
--     blank, never stored as '';
--   * the problem description additionally enforces its 20-character
--     minimum AFTER cleanup.
--
-- The cleaned answers object (base keys + non-blank active-branch keys
-- only) is what the row stores.

-- ---------------------------------------------------------------------------
-- submit_feedback: the single anonymous write seam, now branch-aware.
-- Same idempotency, consent, visit-details, base-answers, and free-text
-- rules as before (issues #157/#159/#160).
-- ---------------------------------------------------------------------------
drop function if exists public.submit_feedback(text, text, text, text, text, text, text, date, jsonb, text, int, boolean);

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
  v_branch text;          -- 'positive' (4-5) / 'neutral' (3) / 'negative' (1-2)
  v_area int;             -- a multi-select duplicate count
  v_text text;            -- a branch free text being cleaned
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

  -- The rating activates the branch (issue #161): it must be valid BEFORE
  -- the answers are judged, because requiredness and the allowed key set
  -- both depend on it.
  if p_overall_rating is null or p_overall_rating < 1 or p_overall_rating > 5
     or p_overall_rating::numeric <> floor(p_overall_rating) then
    return jsonb_build_object('ok', false, 'code', 'invalid_rating');
  end if;
  v_branch := case when p_overall_rating >= 4 then 'positive'
                   when p_overall_rating = 3 then 'neutral'
                   else 'negative' end;

  -- Answers: an object with EXACTLY the six base keys (all required) plus
  -- at most the ACTIVE branch's keys. Unknown keys and inactive-branch
  -- keys are refused outright.
  if p_answers is null or jsonb_typeof(p_answers) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;
  v_answers := p_answers;
  if exists (
    select 1
    from jsonb_object_keys(v_answers) as known(key)
    where known.key not in (
      'staff_satisfaction', 'waiting_time', 'cleanliness',
      'doctor_clear_helpful', 'recommend', 'contact_requested',
      'liked_most', 'improvement_areas', 'improvement_text',
      'problem_categories', 'involved_party', 'involved_name', 'problem_description'
    )
  ) then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;

  -- Base questions (issue #160), unchanged rules.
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

  -- Rebuild the stored object with EXACTLY the six base keys, so no
  -- stray key can ever reach the row. Inactive-branch keys are REFUSED
  -- first (the frontend omits them entirely, so their presence is
  -- malformed input).
  if v_branch <> 'positive' and p_answers ? 'liked_most' then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;
  if v_branch <> 'neutral'
     and (p_answers ? 'improvement_areas' or p_answers ? 'improvement_text') then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;
  if v_branch <> 'negative'
     and (p_answers ? 'problem_categories' or p_answers ? 'involved_party'
       or p_answers ? 'involved_name' or p_answers ? 'problem_description') then
    return jsonb_build_object('ok', false, 'code', 'invalid_answers');
  end if;
  v_answers := jsonb_build_object(
    'staff_satisfaction', v_answers -> 'staff_satisfaction',
    'waiting_time', v_answers -> 'waiting_time',
    'cleanliness', v_answers -> 'cleanliness',
    'doctor_clear_helpful', v_answers -> 'doctor_clear_helpful',
    'recommend', v_answers -> 'recommend',
    'contact_requested', v_answers -> 'contact_requested'
  );

  -- ------------------------------------------------------------------
  -- Branch validation (issue #161). Each branch checks its own keys;
  -- the other branches' keys were already refused above.
  -- ------------------------------------------------------------------
  if v_branch = 'positive' then
    -- Optional "what did you like most" free text (read from the ORIGINAL
    -- answers object: the stored object was already rebuilt to the six
    -- base keys).
    if p_answers ? 'liked_most' then
      if jsonb_typeof(p_answers -> 'liked_most') is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_liked_most');
      end if;
      v_text := btrim(regexp_replace(p_answers ->> 'liked_most', '[[:cntrl:]]', '', 'g'));
      if char_length(v_text) > 1000 then
        return jsonb_build_object('ok', false, 'code', 'invalid_liked_most');
      end if;
      if v_text = '' then
        v_text := null;
      end if;
    else
      v_text := null;
    end if;
    if v_text is not null then
      v_answers := v_answers || jsonb_build_object('liked_most', to_jsonb(v_text));
    end if;

  elsif v_branch = 'neutral' then
    -- REQUIRED multi-select of improvement areas.
    if not p_answers ? 'improvement_areas'
       or jsonb_typeof(p_answers -> 'improvement_areas') is distinct from 'array'
       or jsonb_array_length(p_answers -> 'improvement_areas') not between 1 and 7 then
      return jsonb_build_object('ok', false, 'code', 'invalid_improvement_areas');
    end if;
    if exists (
      select 1
      from jsonb_array_elements_text(p_answers -> 'improvement_areas') as el(value)
      where el.value not in
        ('waiting_time', 'staff', 'doctor_communication', 'facilities', 'pricing', 'cleanliness', 'other')
    ) then
      return jsonb_build_object('ok', false, 'code', 'invalid_improvement_areas');
    end if;
    select count(distinct el.value)
      into v_area
      from jsonb_array_elements_text(p_answers -> 'improvement_areas') as el(value);
    if v_area <> jsonb_array_length(p_answers -> 'improvement_areas') then
      return jsonb_build_object('ok', false, 'code', 'invalid_improvement_areas');
    end if;
    v_answers := v_answers || jsonb_build_object('improvement_areas', p_answers -> 'improvement_areas');

    -- Optional improvement text.
    if p_answers ? 'improvement_text' then
      if jsonb_typeof(p_answers -> 'improvement_text') is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_improvement_text');
      end if;
      v_text := btrim(regexp_replace(p_answers ->> 'improvement_text', '[[:cntrl:]]', '', 'g'));
      if char_length(v_text) > 1000 then
        return jsonb_build_object('ok', false, 'code', 'invalid_improvement_text');
      end if;
      if v_text = '' then
        v_text := null;
      end if;
    else
      v_text := null;
    end if;
    if v_text is not null then
      v_answers := v_answers || jsonb_build_object('improvement_text', to_jsonb(v_text));
    end if;

  else
    -- REQUIRED multi-select of problem categories.
    if not p_answers ? 'problem_categories'
       or jsonb_typeof(p_answers -> 'problem_categories') is distinct from 'array'
       or jsonb_array_length(p_answers -> 'problem_categories') not between 1 and 7 then
      return jsonb_build_object('ok', false, 'code', 'invalid_problem_categories');
    end if;
    if exists (
      select 1
      from jsonb_array_elements_text(p_answers -> 'problem_categories') as el(value)
      where el.value not in
        ('waiting_time', 'staff', 'doctor_communication', 'facilities', 'pricing', 'cleanliness', 'other')
    ) then
      return jsonb_build_object('ok', false, 'code', 'invalid_problem_categories');
    end if;
    select count(distinct el.value)
      into v_area
      from jsonb_array_elements_text(p_answers -> 'problem_categories') as el(value);
    if v_area <> jsonb_array_length(p_answers -> 'problem_categories') then
      return jsonb_build_object('ok', false, 'code', 'invalid_problem_categories');
    end if;
    v_answers := v_answers || jsonb_build_object('problem_categories', p_answers -> 'problem_categories');

    -- REQUIRED involved party: one fixed identifier.
    if not p_answers ? 'involved_party'
       or jsonb_typeof(p_answers -> 'involved_party') is distinct from 'string'
       or (p_answers ->> 'involved_party') not in
          ('doctor', 'staff', 'reception', 'facilities', 'other') then
      return jsonb_build_object('ok', false, 'code', 'invalid_involved_party');
    end if;
    v_answers := v_answers || jsonb_build_object('involved_party', to_jsonb(p_answers ->> 'involved_party'));

    -- Optional name-or-role of the involved staff/reception person.
    if p_answers ? 'involved_name' then
      if jsonb_typeof(p_answers -> 'involved_name') is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_involved_name');
      end if;
      v_text := btrim(regexp_replace(p_answers ->> 'involved_name', '[[:cntrl:]]', '', 'g'));
      if char_length(v_text) > 1000 then
        return jsonb_build_object('ok', false, 'code', 'invalid_involved_name');
      end if;
      if v_text = '' then
        v_text := null;
      end if;
    else
      v_text := null;
    end if;
    if v_text is not null then
      v_answers := v_answers || jsonb_build_object('involved_name', to_jsonb(v_text));
    end if;

    -- REQUIRED problem description: present, non-blank after cleanup, and
    -- at least 20 characters (the cleanup happens first).
    if not p_answers ? 'problem_description'
       or jsonb_typeof(p_answers -> 'problem_description') is distinct from 'string' then
      return jsonb_build_object('ok', false, 'code', 'invalid_problem_description');
    end if;
    v_text := btrim(regexp_replace(p_answers ->> 'problem_description', '[[:cntrl:]]', '', 'g'));
    if v_text = '' or char_length(v_text) < 20 or char_length(v_text) > 1000 then
      return jsonb_build_object('ok', false, 'code', 'invalid_problem_description');
    end if;
    v_answers := v_answers || jsonb_build_object('problem_description', to_jsonb(v_text));
  end if;

  -- The optional free text (issue #160 comments): control-character-free,
  -- trimmed, capped; empty means no comment (null, never '').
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
  'The single anonymous feedback write seam (issues #157/#159/#160/#161): defensive re-validation incl. base answers, the rating-conditional branches (requiredness per branch, inactive keys refused), and capped free text; server-stamped consent; hash-only idempotent insert-one-replay-rest.';
