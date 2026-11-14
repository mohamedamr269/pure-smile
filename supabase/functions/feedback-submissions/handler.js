// Public patient feedback submission boundary (issue #157; parent spec #156).
//
// One purpose: accept a patient's minimal feedback submission (contact
// details, required consent, overall 1-5 rating) from the public feedback
// page, validate EVERYTHING server-side, and store exactly one row with
// processing status `pending`. The analysis-webhook delivery is deliberately
// NOT part of this tracer: an unconfigured or failing webhook never blocks
// the patient's success (spec #156 — the delivery slice arrives later).
//
//   * `POST /feedback-submissions` — a JSON body with exactly the allowlisted
//     fields: submission_token (client-generated idempotency key),
//     patient_name, patient_phone (Egyptian mobile, local or international,
//     normalized to E.164 server-side), patient_email (optional),
//     language ('ar'|'en'), service_slug + doctor_slug + visit_date
//     (issue #159 visit details: catalog slugs, a Cairo-calendar date that
//     cannot be in the future), overall_rating (1-5), consented (must be
//     true).
//
// Safety posture:
//   * Strict unknown-field rejection: anything beyond the allowlist is a
//     400 before any database work, so future columns can never be written
//     through this seam by accident.
//   * Free text has control characters stripped and hard length limits;
//     the phone is normalized to one canonical E.164 form.
//   * Consent is a hard requirement: a submission without explicit consent
//     is never stored, and the consent timestamp is stamped SERVER-side.
//   * Storage happens through `public.submit_feedback` — a SECURITY DEFINER
//     RPC that re-validates defensively, hashes the submission token
//     (hash-only storage), generates the readable feedback code, and makes
//     a retry with the same token replay the committed answer (one row per
//     token). The RPC runs under the ANON role so the table's RLS — no
//     policies, deny-all — is what keeps submissions invisible; anonymous
//     callers can write only through this RPC and can never read rows.
//   * Failures are safe machine codes, never raw database/provider errors.
//
// This module is deliberately dependency-free so it runs under BOTH the
// Deno edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response) for unit tests with injected fakes.
//
// Platform-provided env:
//   SUPABASE_URL      — the project's PostgREST base.
//   SUPABASE_ANON_KEY — used for the submit_feedback RPC so RLS stays the
//                       access authority (the table itself grants nothing).
//   SUPABASE_SERVICE_ROLE_KEY — used ONLY for the internal per-IP rate
//                       limiter RPC (issue #158); the platform injects it
//                       into the edge runtime and it never reaches a client.
//   FEEDBACK_RATE_LIMIT / FEEDBACK_RATE_LIMIT_WINDOW_SECONDS — optional
//                       knobs for the limiter's per-IP budget (default
//                       five submissions per ten minutes).

export const MAX_BODY_JSON_BYTES = 16384;

/** Spam hardening (issue #158): the per-IP budget and its window, plus the
 *  limiter's scope salt (the same DB fixed-window RPC the public clinic
 *  API uses, keyed by hash so no IP address is ever stored). */
export const RATE_LIMIT_SCOPE = 'feedback-submissions';
export const DEFAULT_RATE_LIMIT = 5;
export const DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 600;

/** The hidden honeypot field (issue #158): a real patient never fills it,
 *  so any non-empty value classifies the request as a bot — answered with
 *  the same success shape as a real submission, storing nothing. */
export const HONEYPOT_FIELD = 'website';

/** The exact field set a submission may carry; anything else is rejected. */
export const FEEDBACK_SUBMISSION_FIELDS = new Set([
  'submission_token',
  'patient_name',
  'patient_phone',
  'patient_email',
  'language',
  'service_slug',
  'doctor_slug',
  'visit_date',
  'answers',
  'free_text',
  'overall_rating',
  'consented',
  // The honeypot (issue #158): allowed but never stored.
  HONEYPOT_FIELD,
]);

/** A client submission token is an opaque idempotency marker, not data:
 *  bounded length, URL-safe characters (it is hashed server-side). */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,200}$/;

export const MAX_NAME_LENGTH = 200;
export const MAX_EMAIL_LENGTH = 200;

/** Catalog slugs (services, doctors) are the existing catalog's text keys:
 *  bounded, URL-safe identifier characters only. */
export const MAX_SLUG_LENGTH = 120;
export const SLUG_PATTERN = /^[A-Za-z0-9_-]+$/;

/** A visit date is a plain Cairo-calendar day, not a timestamp. */
export const VISIT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The base questions every patient answers (issue #160), keyed by stable
 *  question IDs. Each maps to its closed value vocabulary — fixed English
 *  identifiers, independent of the display language — except
 *  `contact_requested`, which is a boolean. `FEEDBACK_BASE_QUESTIONS` is
 *  the single source of truth for the handler, the RPC validation, and the
 *  page's option lists. */
export const FEEDBACK_BASE_QUESTIONS = Object.freeze({
  staff_satisfaction: Object.freeze([
    'very_satisfied', 'satisfied', 'neutral', 'dissatisfied', 'very_dissatisfied',
  ]),
  waiting_time: Object.freeze(['excellent', 'good', 'average', 'poor']),
  cleanliness: Object.freeze(['excellent', 'good', 'average', 'poor']),
  doctor_clear_helpful: Object.freeze(['yes_absolutely', 'somewhat', 'no', 'not_applicable']),
  recommend: Object.freeze(['definitely', 'probably', 'not_sure', 'probably_not', 'definitely_not']),
  contact_requested: 'boolean',
});

/** The optional additional-comments step (issue #160): hard character cap. */
export const MAX_FREE_TEXT_LENGTH = 1000;

/** Branch free-text caps and the negative-branch description minimum. */
export const MAX_BRANCH_TEXT_LENGTH = 1000;
export const MIN_PROBLEM_DESCRIPTION_LENGTH = 20;

/**
 * The rating-conditional branches (issue #161; parent spec #156). One branch
 * is active per rating, and its answers extend the `answers` object with
 * these stable question IDs:
 *
 *   * rating 4-5  -> `positive`: the optional "what did you like most"
 *                    free text (`liked_most`).
 *   * rating 3    -> `neutral`: the REQUIRED multi-select of improvement
 *                    areas (`improvement_areas`, fixed vocabulary below)
 *                    plus the optional improvement text
 *                    (`improvement_text`).
 *   * rating 1-2  -> `negative`: the REQUIRED multi-select of problem
 *                    categories (`problem_categories`), the REQUIRED
 *                    involved party (`involved_party`), the optional
 *                    name-or-role of the involved staff/reception person
 *                    (`involved_name`), and the REQUIRED problem
 *                    description (`problem_description`, minimum 20
 *                    characters after cleanup).
 *
 * Keys of inactive branches are REFUSED (the frontend omits them entirely,
 * so their presence is malformed input). Free-text answers share the
 * cleanup rules of `free_text` (trim, control characters stripped, hard
 * cap); the problem description additionally enforces its minimum.
 */
export const FEEDBACK_AREA_OPTIONS = Object.freeze([
  'waiting_time', 'staff', 'doctor_communication', 'facilities', 'pricing', 'cleanliness', 'other',
]);
export const FEEDBACK_INVOLVED_PARTIES = Object.freeze([
  'doctor', 'staff', 'reception', 'facilities', 'other',
]);
export const FEEDBACK_BRANCH_QUESTIONS = Object.freeze({
  positive: Object.freeze({
    liked_most: Object.freeze({ type: 'text', required: false }),
  }),
  neutral: Object.freeze({
    improvement_areas: Object.freeze({ type: 'multi', values: FEEDBACK_AREA_OPTIONS, required: true }),
    improvement_text: Object.freeze({ type: 'text', required: false }),
  }),
  negative: Object.freeze({
    problem_categories: Object.freeze({ type: 'multi', values: FEEDBACK_AREA_OPTIONS, required: true }),
    involved_party: Object.freeze({ type: 'single', values: FEEDBACK_INVOLVED_PARTIES, required: true }),
    involved_name: Object.freeze({ type: 'text', required: false }),
    problem_description: Object.freeze({ type: 'text', required: true, minLength: MIN_PROBLEM_DESCRIPTION_LENGTH }),
  }),
});

export const ratingBranch = (rating) => (rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative');

export const EMAIL_PATTERN = /^(?:[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)(?:\.(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?))+$/i;

/** Readable feedback code shape: `FB-` + year + 8 unambiguous characters
 *  (the same alphabet as the booking references; allocated server-side). */
export const FEEDBACK_CODE_PATTERN = /^FB-\d{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });

const errorJson = (code, status) => json({ ok: false, code }, status);

/** Business verdicts of the submit_feedback RPC -> safe HTTP statuses. */
export const FEEDBACK_VERDICT_STATUSES = {
  invalid_token: 400,
  invalid_name: 400,
  invalid_phone: 400,
  invalid_email: 400,
  invalid_language: 400,
  invalid_service: 400,
  invalid_doctor: 400,
  doctor_service_mismatch: 400,
  invalid_visit_date: 400,
  invalid_answers: 400,
  invalid_free_text: 400,
  invalid_staff_satisfaction: 400,
  invalid_waiting_time: 400,
  invalid_cleanliness: 400,
  invalid_doctor_clear_helpful: 400,
  invalid_recommend: 400,
  invalid_contact_requested: 400,
  invalid_liked_most: 400,
  invalid_improvement_areas: 400,
  invalid_improvement_text: 400,
  invalid_problem_categories: 400,
  invalid_involved_party: 400,
  invalid_involved_name: 400,
  invalid_problem_description: 400,
  invalid_rating: 400,
  consent_required: 400,
};

/** Any data-layer failure becomes one safe error — never an echo. */
class BackendUnavailable extends Error {}

/**
 * Egyptian mobile normalization: accepts the local form (01[0,1,2,5] + 8
 * digits) and international spellings (+20 / 0020, arbitrary spaces,
 * dashes and parentheses), and collapses them all to one canonical
 * E.164 value (+20…). Returns null for anything that is not an Egyptian
 * mobile number — the only accepted format for feedback contact.
 */
export const normalizeEgyptianPhone = (phone) => {
  if (typeof phone !== 'string') return null;
  // Control characters never belong in a phone number: normalization strips
  // separators (spaces, dashes, parentheses) but a tab or newline inside the
  // value is garbage input, not formatting.
  if (/[\u0000-\u001f\u007f]/.test(phone)) return null;
  const digits = phone.replace(/\D/g, '');
  // Local: 0 + 1X + 8 digits. International: 20 + 1X + 8 digits (a
  // leading 00 is the common international call prefix, already digits).
  const national =
    digits.length === 11 && digits.startsWith('0') ? digits.slice(1)
    : digits.length === 12 && digits.startsWith('20') ? digits.slice(2)
    : digits.length === 14 && digits.startsWith('0020') ? digits.slice(4)
    : null;
  if (national === null) return null;
  if (!/^1[0125][0-9]{8}$/.test(national)) return null;
  return `+20${national}`;
};

/** Free text is stored control-character-free: C0 controls (including tab
 *  and newline inside a one-line form field) never reach the database. */
export const stripControlCharacters = (text) =>
  typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, '') : text;

/** Today's date on the clinic's Cairo calendar, as `YYYY-MM-DD` (en-CA
 *  formats in ISO order). The visit date may never be in the future
 *  relative to this. */
export const cairoDateString = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(date);

/** `YYYY-MM-DD` is only valid if it is a real calendar day (the Date
 *  round-trip catches e.g. 2026-02-30, which rolls over to March). */
export const isCalendarDate = (value) => {
  if (typeof value !== 'string' || !VISIT_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
};

/** A catalog slug is a bounded, URL-safe identifier after control
 *  characters are stripped and whitespace is trimmed. Unlike free text, a
 *  control character inside an identifier is garbage input, not formatting:
 *  it is rejected rather than silently repaired. */
const normalizeCatalogSlug = (value) => {
  if (typeof value !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const slug = value.trim();
  if (slug.length < 1 || slug.length > MAX_SLUG_LENGTH || !SLUG_PATTERN.test(slug)) return null;
  return slug;
};

/** One free-text branch answer (issue #161): trimmed, control-character-
 *  free, capped; empty means the key is omitted, never stored as ''. */
const branchTextAnswer = (raw) => {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const text = stripControlCharacters(raw).trim();
  if (text.length > MAX_BRANCH_TEXT_LENGTH) return { ok: false };
  return { ok: true, value: text === '' ? null : text };
};

/** One multi-select branch answer (issue #161): a non-empty array of
 *  unique values from the fixed vocabulary, bounded by it. */
const branchMultiAnswer = (raw, vocabulary) => {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > vocabulary.length) return { ok: false };
  if (!raw.every((v) => vocabulary.includes(v))) return { ok: false };
  if (new Set(raw).size !== raw.length) return { ok: false };
  return { ok: true, value: raw };
};

/**
 * The base answers (issue #160) plus the rating-conditional branch answers
 * (issue #161): exactly the six stable base question IDs (all required),
 * plus exactly the active rating branch's keys — required ones present and
 * valid, optional ones either absent or valid. Any inactive-branch key is
 * refused. Returns `{ ok: true, value }` or `{ ok: false, code }` with a
 * per-question field code (`invalid_<question_id>`) or the structural
 * `invalid_answers`.
 */
export const validateFeedbackAnswers = (answers, rating) => {
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    return { ok: false, code: 'invalid_answers' };
  }
  const branch = ratingBranch(rating);
  const branchQuestions = FEEDBACK_BRANCH_QUESTIONS[branch];
  const known = new Set([...Object.keys(FEEDBACK_BASE_QUESTIONS), ...Object.keys(branchQuestions)]);
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) return { ok: false, code: 'invalid_answers' };
  }
  const value = {};
  for (const [question, vocabulary] of Object.entries(FEEDBACK_BASE_QUESTIONS)) {
    const answer = answers[question];
    const valid = vocabulary === 'boolean'
      ? typeof answer === 'boolean'
      : Object.values(vocabulary).includes(answer);
    if (!valid) return { ok: false, code: `invalid_${question}` };
    value[question] = answer;
  }
  for (const [question, spec] of Object.entries(branchQuestions)) {
    const answer = answers[question];
    if (answer === undefined) {
      if (spec.required) return { ok: false, code: `invalid_${question}` };
      continue;
    }
    if (spec.type === 'text') {
      const verdict = branchTextAnswer(answer);
      if (!verdict.ok) return { ok: false, code: `invalid_${question}` };
      if (verdict.value === null) {
        // A required text answer cannot hide as blank: present-but-empty
        // is a refusal, not an omission.
        if (spec.required) return { ok: false, code: `invalid_${question}` };
        continue;
      }
      if (spec.minLength !== undefined && verdict.value.length < spec.minLength) {
        return { ok: false, code: `invalid_${question}` };
      }
      value[question] = verdict.value;
    } else if (spec.type === 'single') {
      if (!spec.values.includes(answer)) return { ok: false, code: `invalid_${question}` };
      value[question] = answer;
    } else {
      const verdict = branchMultiAnswer(answer, spec.values);
      if (!verdict.ok) return { ok: false, code: `invalid_${question}` };
      value[question] = verdict.value;
    }
  }
  return { ok: true, value };
};

/**
 * Pure submission validation: the exact server-side gate for the public
 * form. Returns `{ ok: true, value }` with the cleaned canonical fields, or
 * `{ ok: false, code }` with one safe machine verdict. `todayCairo`
 * (optional, `YYYY-MM-DD`) anchors the visit-date rule deterministically;
 * it defaults to the real Cairo calendar today.
 */
export const validateFeedbackSubmission = (body, { todayCairo = cairoDateString() } = {}) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'invalid_json' };
  }
  for (const key of Object.keys(body)) {
    if (!FEEDBACK_SUBMISSION_FIELDS.has(key)) return { ok: false, code: 'unknown_field' };
  }

  const token = body.submission_token;
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    return { ok: false, code: 'invalid_token' };
  }

  const name = stripControlCharacters(body.patient_name)?.trim() ?? '';
  if (typeof body.patient_name !== 'string' || name.length < 2 || name.length > MAX_NAME_LENGTH) {
    return { ok: false, code: 'invalid_name' };
  }

  const phone = normalizeEgyptianPhone(body.patient_phone);
  if (phone === null) return { ok: false, code: 'invalid_phone' };

  let email = null;
  if (body.patient_email !== undefined && body.patient_email !== null && body.patient_email !== '') {
    if (typeof body.patient_email !== 'string') return { ok: false, code: 'invalid_email' };
    email = stripControlCharacters(body.patient_email).trim();
    if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
      return { ok: false, code: 'invalid_email' };
    }
  }

  if (body.language !== 'ar' && body.language !== 'en') {
    return { ok: false, code: 'invalid_language' };
  }

  const serviceSlug = normalizeCatalogSlug(body.service_slug);
  if (serviceSlug === null) return { ok: false, code: 'invalid_service' };

  const doctorSlug = normalizeCatalogSlug(body.doctor_slug);
  if (doctorSlug === null) return { ok: false, code: 'invalid_doctor' };

  // The visit already happened: a plain calendar day, never in the future
  // on the clinic's Cairo calendar (issue #159). Format, calendar reality,
  // and ordering are all checked here — shape errors and future dates share
  // one verdict so the form shows exactly one localized message.
  if (
    typeof body.visit_date !== 'string'
    || !isCalendarDate(body.visit_date)
    || body.visit_date > todayCairo
  ) {
    return { ok: false, code: 'invalid_visit_date' };
  }

  // The rating activates the conditional branch (issue #161): it must be
  // valid BEFORE the answers are judged, because requiredness and the
  // allowed key set both depend on it.
  const rating = body.overall_rating;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { ok: false, code: 'invalid_rating' };
  }

  const answersVerdict = validateFeedbackAnswers(body.answers, rating);
  if (!answersVerdict.ok) return { ok: false, code: answersVerdict.code };

  // The optional comments step (issue #160): trimmed, control-character-
  // free, hard-capped; empty means no comment (null, never '').
  let freeText = null;
  if (body.free_text !== undefined && body.free_text !== null && body.free_text !== '') {
    if (typeof body.free_text !== 'string') return { ok: false, code: 'invalid_free_text' };
    freeText = stripControlCharacters(body.free_text).trim();
    if (freeText === '') {
      freeText = null;
    } else if (freeText.length > MAX_FREE_TEXT_LENGTH) {
      return { ok: false, code: 'invalid_free_text' };
    }
  }

  // Consent is a hard boolean gate — strings, null, and absence all fail.
  if (body.consented !== true) return { ok: false, code: 'consent_required' };

  return {
    ok: true,
    value: {
      submission_token: token,
      patient_name: name,
      patient_phone: phone,
      patient_email: email,
      language: body.language,
      service_slug: serviceSlug,
      doctor_slug: doctorSlug,
      visit_date: body.visit_date,
      answers: answersVerdict.value,
      free_text: freeText,
      overall_rating: rating,
    },
  };
};

/** PostgREST RPC wrapper: every non-200 becomes one safe error. */
const restRpc = async (fetchImpl, url, anonKey, rpcName, body) => {
  let response;
  try {
    response = await fetchImpl(`${url.replace(/\/+$/, '')}/rest/v1/rpc/${rpcName}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${anonKey}`,
        apikey: anonKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new BackendUnavailable();
  }
  const text = await response.text().catch(() => '');
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!response.ok) {
    if (response.status === 400 && parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      return parsed; // RPC business verdict (e.g. { ok: false, code } via raise)
    }
    throw new BackendUnavailable();
  }
  return parsed;
};

/** SHA-256 hex of a string (WebCrypto, available in Deno and Node >= 15).
 *  Used to key the rate limiter: no IP address is ever stored, only this
 *  salted hash. */
const sha256Hex = async (raw) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export const makeHandler = (deps = {}) => {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = env;
  // The Cairo calendar "today" anchors the visit-date rule; tests inject a
  // fixed value so the future-date rejection is deterministic.
  const todayCairo = deps.todayCairo;

  // Spam hardening (issue #158): the per-IP budget and window, clamped by
  // the limiter RPC itself, overridable by deployment env.
  const clampInt = (raw, fallback) => {
    const value = Number(raw);
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(value) || value < 1) return fallback;
    return Math.floor(value);
  };
  const rateLimit = clampInt(env.FEEDBACK_RATE_LIMIT, DEFAULT_RATE_LIMIT);
  const rateWindow = clampInt(env.FEEDBACK_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_RATE_LIMIT_WINDOW_SECONDS);

  /** The internal limiter's credential: the platform-provided service-role
   *  key is sent once, inside this outbound header, and is never returned,
   *  logged, or echoed anywhere. */
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;

  /** One fixed-window bucket per salted client-key hash, through the same
   *  DB RPC the public clinic API uses. Transport or HTTP failure is a
   *  thrown error (fail loud -> 503); only an explicit `allowed: false`
   *  verdict throttles. */
  const checkRateLimit = async (clientKey) => {
    const verdict = await restRpc(fetchImpl, SUPABASE_URL, serviceRoleKey, 'check_public_api_rate_limit', {
      p_client_key: clientKey,
      p_limit: rateLimit,
      p_window_seconds: rateWindow,
    });
    if (verdict && typeof verdict === 'object' && verdict.allowed === false) {
      const retryAfter = Number(verdict.retry_after_seconds);
      return {
        allowed: false,
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter >= 1
          ? Math.ceil(retryAfter)
          : rateWindow,
      };
    }
    return { allowed: true };
  };

  return async function handler(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    if (req.method !== 'POST') return errorJson('method_not_allowed', 405);
    // The limiter runs under the service role: without that key the spam
    // gate cannot work, so the backend is not correctly configured.
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !serviceRoleKey) {
      return errorJson('backend_not_configured', 503);
    }

    let raw;
    try {
      raw = await req.text();
    } catch {
      return errorJson('invalid_json', 400);
    }
    // The limit is BYTES, not characters: a mostly-multibyte body of 16k
    // code units can carry far more than 16 KB.
    if (new TextEncoder().encode(raw).length > MAX_BODY_JSON_BYTES) {
      return errorJson('body_too_large', 413);
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return errorJson('invalid_json', 400);
    }

    // The honeypot (issue #158) is judged before anything else: a real
    // patient never fills an invisible field, so ANY non-empty value there
    // classifies the request as a bot. The bot gets the same success shape
    // as a real submission — but stores nothing and calls nothing, not
    // even the limiter.
    if (
      body !== null && typeof body === 'object' && !Array.isArray(body)
      && body[HONEYPOT_FIELD] !== undefined
      && body[HONEYPOT_FIELD] !== null
      && body[HONEYPOT_FIELD] !== ''
    ) {
      return json({ ok: true, code: null, data: { feedback_code: null, duplicate: false } });
    }

    const validated = validateFeedbackSubmission(
      body,
      todayCairo === undefined ? {} : { todayCairo },
    );
    if (!validated.ok) return errorJson(validated.code, 400);

    // Per-IP rate limiting (issue #158): the gateway-owned forwarded-for
    // header is the only client identity a public endpoint has. A blank
    // header cannot be allowed to share one unbounded bucket, so it is
    // refused; behind the platform's gateway every real request carries it.
    const forwardedFor = req.headers.get('x-forwarded-for');
    if (!forwardedFor || !forwardedFor.trim()) {
      return errorJson('invalid_client', 400);
    }
    let limiterVerdict;
    try {
      limiterVerdict = await checkRateLimit(
        await sha256Hex(`${forwardedFor.trim()}\n${RATE_LIMIT_SCOPE}`),
      );
    } catch {
      // Fail loud-but-safe: never store feedback when the spam gate is down.
      return errorJson('unavailable', 503);
    }
    if (!limiterVerdict.allowed) {
      return json(
        { ok: false, code: 'too_many_requests', retry_after_seconds: limiterVerdict.retryAfterSeconds },
        429,
        { 'retry-after': String(limiterVerdict.retryAfterSeconds) },
      );
    }

    const v = validated.value;
    let verdict;
    try {
      verdict = await restRpc(fetchImpl, SUPABASE_URL, SUPABASE_ANON_KEY, 'submit_feedback', {
        p_submission_token: v.submission_token,
        p_patient_name: v.patient_name,
        p_patient_phone: v.patient_phone,
        p_patient_email: v.patient_email,
        p_language: v.language,
        p_service_slug: v.service_slug,
        p_doctor_slug: v.doctor_slug,
        p_visit_date: v.visit_date,
        p_answers: v.answers,
        p_free_text: v.free_text,
        p_overall_rating: v.overall_rating,
        p_consented: true,
      });
    } catch {
      return errorJson('unavailable', 503);
    }

    if (
      verdict && typeof verdict === 'object' && verdict.ok === true
      && typeof verdict.feedback_code === 'string'
      && FEEDBACK_CODE_PATTERN.test(verdict.feedback_code)
    ) {
      return json({
        ok: true,
        code: null,
        data: {
          feedback_code: verdict.feedback_code,
          duplicate: verdict.duplicate === true,
        },
      });
    }

    const code = verdict && typeof verdict === 'object' ? verdict.code : null;
    const message = verdict && typeof verdict === 'object' ? verdict.message : null;
    // A raised database CHECK (e.g. the contact plausibility trigger)
    // arrives as PostgREST { code: <errclass>, message: <raise message> } —
    // the raise message is the safe verdict code.
    const verdictCode = [code, message].find(
      (candidate) => typeof candidate === 'string' && FEEDBACK_VERDICT_STATUSES[candidate],
    );
    if (typeof verdictCode === 'string') {
      return errorJson(verdictCode, FEEDBACK_VERDICT_STATUSES[verdictCode]);
    }
    // Any unmodeled RPC answer is a refusal, not a success.
    return errorJson('invalid_submission', 400);
  };
};
