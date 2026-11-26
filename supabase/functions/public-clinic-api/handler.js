// Public clinic discovery, availability, booking & self-service API
// (issues #64 and #65, shared core).
//
// Read-only, patient-facing, versioned (`/v1/...`) endpoints over the already
// public catalog data and the server-authoritative availability rules:
//
//   * `GET /v1/doctors`            — active doctors, each with the services
//                                   that doctor offers.
//   * `GET /v1/doctors/<slug>`     — one active doctor + eligible services.
//   * `GET /v1/services`           — active (published) services.
//   * `GET /v1/clinic`             — published clinic information.
//   * `GET /v1/faqs`               — published FAQs.
//   * `GET /v1/availability`       — bookable slot listing for one doctor,
//                                   one set of services, and a bounded date
//                                   range, via `public.available_slots`
//                                   (Africa/Cairo clock, published schedule +
//                                   exceptions, real service durations and
//                                   buffers, 2-hour lead, 30-day horizon).
//
// Patient appointment routes (issue #65; POST with a JSON body):
//
//   * `POST /v1/appointments/booking`    — book a service visit for a patient
//     contact (doctor + eligible services + available time + contact data)
//     through `public.book_appointment_idempotent`: the unchanged atomic
//     availability seam of issue #2/#27/#47 plus Idempotency-Key semantics
//     (retries replay the committed answer; key reuse with a different
//     payload is refused). Confirms and returns the readable Booking ID.
//   * `POST /v1/appointments/lookup`     — appointment self-service view.
//   * `POST /v1/appointments/cancel`     — terminal cancellation.
//   * `POST /v1/appointments/reschedule` — move the visit to a new time.
//     Lookup/cancel/reschedule resolve EXCLUSIVELY through the unguessable
//     self-service token taken from the request body (never the URL):
//     `self_service_get` / `self_service_cancel` /
//     `self_service_reschedule`, which hash the token and join it against
//     `appointment_access_tokens`. A Booking ID or appointment UUID alone
//     is never an access credential and is never accepted; their server-side
//     cutoffs (cancel >3h before start, reschedule until start) are the
//     RPCs' own verdicts, surfaced as documented conflict/cutoff codes.
//
// Safety posture:
//   * Every DB read/written RPC runs under the ANON role, so RLS — not this
//     handler — is what keeps patient records, schedule internals, idempotency
//     claims, and unpublished rows invisible. This boundary additionally
//     narrows every entity to an explicit field allowlist: no appointment
//     UUID, phone, notes, timestamps, publication flags, or other internal
//     columns ever cross it.
//   * Responses never expose appointment contact details or token material:
//     the lookup response carries the same minimal fields as the website's
//     self-service view (never phone or notes), and the raw self-service
//     token is accepted on the boundary and never echoed back.
//
// This module is deliberately dependency-free so it runs under BOTH the Deno
// edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response/webcrypto) for unit tests with injected fakes. All external
// effects are injected: environment variables, `fetch`, and the clock used
// for the availability horizon.
//
// Platform-provided env:
//   SUPABASE_URL            — the project's PostgREST base.
//   SUPABASE_ANON_KEY       — used for ALL catalog/availability reads and
//                             the patient appointment RPCs (booking +
//                             self-service) so RLS stays authoritative.
//   SUPABASE_SERVICE_ROLE_KEY — used ONLY for the internal rate-limit RPC,
//                             whose EXECUTE privilege is granted to
//                             service_role alone; the key is held in this
//                             module's outbound headers and never returned,
//                             logged, or otherwise exposed.
// Deployment-tunable (optional; clamped inside the rate-limit RPC):
//   PUBLIC_API_RATE_LIMIT                — per-client hits per window (default 60).
//   PUBLIC_API_RATE_LIMIT_GLOBAL         — global hits per window (default 600).
//   PUBLIC_API_RATE_LIMIT_WINDOW_SECONDS — window length (default 60).

export const API_VERSION = 'v1';
export const MAX_URL_LENGTH = 2048;

// Carefully allowlisted response shapes: exactly the fields a patient page
// may see, never a whole row (created_at, is_active, is_published, ids, and
// other internal columns never cross the boundary).
export const SERVICE_FIELDS = [
  'slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
  'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
  'price_egp', 'deposit_percentage',
];
export const DOCTOR_FIELDS = [
  'slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
  'bio_ar', 'bio_en', 'years_experience', 'image_url',
];
export const DOCTOR_SERVICE_SUMMARY_FIELDS = [
  'slug', 'name_ar', 'name_en', 'icon', 'duration_minutes', 'pain_level',
  'price_egp', 'deposit_percentage',
];
export const FAQ_FIELDS = [
  'question_ar', 'question_en', 'answer_ar', 'answer_en', 'display_order',
];
// clinic_info columns -> API fields (socials are flat columns, hours a JSON
// list of operator-authored display strings).
export const CLINIC_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'map_embed_url', 'payment_method_name',
  'payment_method_account', 'payment_instructions_ar', 'payment_instructions_en',
];
export const CLINIC_SOCIAL_FIELDS = ['facebook_url', 'instagram_url', 'twitter_url', 'youtube_url'];
export const CLINIC_HOUR_KEYS = ['day', 'dayEn', 'time', 'timeEn'];

// Slot rows from `available_slots`: start instant + Cairo wall label, nothing else.
export const SLOT_FIELDS = ['start', 'label'];

/** Public display labels use the site's unambiguous English 12-hour format.
 *  The database label remains a Cairo-local HH24:MI value for booking math. */
export const formatAvailabilityLabel = (label) => {
  const match = /^(?:([01]\d|2[0-3])):([0-5]\d)$/.exec(label);
  if (!match) throw new BackendUnavailable('slot label');
  const hour = Number(match[1]);
  const hour12 = hour % 12 || 12;
  return `${hour12}:${match[2]} ${hour < 12 ? 'AM' : 'PM'}`;
};

// Availability/request bounds (the server-authoritative rules live in the
// SQL RPCs; these are request-shape bounds on top).
export const MAX_SERVICES_PER_QUERY = 6;
export const MAX_RANGE_DAYS = 7; // at most seven dates per availability request
export const AVAILABILITY_HORIZON_DAYS = 30;

export const DOCTOR_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
export const SERVICE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Known (safe) availability codes from `public.available_slots`:
//   * validation verdicts that invalidate EVERY day of the request —
//     surfaced once as an HTTP 422, never retried per day;
//   * day-level verdicts (closed day, no fitting slot, day beyond horizon) —
//     kept inside the per-day result with that code.
export const AVAILABILITY_VALIDATION_CODES = new Set([
  'unavailable', 'duplicate_service', 'no_duration', 'not_offered', 'not_published',
]);
export const AVAILABILITY_DAY_CODES = new Set(['closed', 'no_slots', 'out_of_range']);

export const DEFAULT_RATE_LIMIT = 60;
export const DEFAULT_RATE_LIMIT_GLOBAL = 600;
export const DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 60;

// --- patient appointment routes (issue #65) ---------------------------------

/** POST-only route table: `/v1/appointments/<action>`. */
export const APPOINTMENT_ACTIONS = new Set(['booking', 'lookup', 'cancel', 'reschedule']);

/** POST-only route table: `/v1/appointments/verification/<action>` (issue #123).
 *  The executor map inside the handler (request now; confirm with #124)
 *  defines which actions exist — unknown actions answer 404. */

/** Readable Booking ID shape (the same alphabet the booking route returns;
 *  uppercase, 8 characters, no confusable digits). */
export const BOOKING_REFERENCE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;
// Patients may read or dictate the eight-character reference in either case.
// Validate the same unambiguous alphabet case-insensitively, then canonicalize
// before calling the database RPC (which stores uppercase references).
const BOOKING_REFERENCE_INPUT_PATTERN = new RegExp(BOOKING_REFERENCE_PATTERN.source, 'i');

/** Verification endpoints carry their own tighter IP budget (spec #122):
 *  the per-client fixed window is 20 requests/minute. */
export const VERIFICATION_RATE_LIMIT = 20;
export const VERIFICATION_RATE_LIMIT_WINDOW_SECONDS = 60;

// The per-booking verification-request budget (1/60 s, 3/rolling hour) is
// enforced by the service-role RPC, which reports `retry_after_seconds`
// (issue #172). The refusal's retry budget can never exceed the rolling
// hour; anything outside 1..3600 is a malformed verdict and fails closed.
export const VERIFICATION_REQUEST_MAX_RETRY_AFTER_SECONDS = 3600;

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
// A patient-supplied key is an opaque correlation marker, not data: bounded
// length only (the server hashes it; its content never matters to logic).
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

// JSON request bodies are tiny forms; anything larger is refused before
// parsing (413).
export const MAX_BODY_JSON_BYTES = 16384;

// Self-service token: delivered inside the booking webhook event as
// base64url of 32 random bytes (see appointment-webhook). The boundary
// accepts only that class of string; the SHA-256 join against
// `appointment_access_tokens` stays the authoritative resolution inside the
// RPC.
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,200}$/;
export const MAX_TOKEN_LENGTH = 200;

export const NAME_PATTERN_MIN = 2;
export const MAX_NAME_LENGTH = 200;
export const MAX_PHONE_LENGTH = 32;
export const MAX_EMAIL_LENGTH = 200;
export const MAX_NOTES_LENGTH = 1000;
export const EMAIL_PATTERN = /^(?:[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)(?:\.(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?))+$/i;
const isPlausiblePhone = (phone) => {
  if (typeof phone !== 'string' || !/^\+?[0-9][0-9\s().-]*$/.test(phone.trim())) return false;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 && !/^([0-9])\1+$/.test(digits);
};

// ISO-8601 instant with explicit timezone (Z or offset) — the exact shape
// the availability route returns for its slot `start` values.
export const INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Business verdicts of the booking RPC -> safe HTTP statuses. */
export const BOOKING_VERDICT_STATUSES = {
  missing_idempotency_key: 400,
  invalid_idempotency_key: 400,
  idempotency_key_reuse: 409,
  invalid_name: 400,
  invalid_phone: 400,
  invalid_email: 400,
  misaligned: 400,
  conflict: 409,
  unavailable: 422,
  no_duration: 422,
  not_offered: 422,
  duplicate_service: 422,
  not_published: 422,
  too_soon: 422,
  out_of_range: 422,
  closed: 422,
  outside_hours: 422,
  price_not_set: 422,
  deposit_not_configured: 422,
  payment_method_not_configured: 422,
  price_changed: 409,
};

/** Business verdicts of the self-service RPCs -> safe HTTP statuses. */
export const SELF_SERVICE_VERDICT_STATUSES = {
  not_found: 404,
  cutoff: 422,
  unavailable: 422,
  not_configured: 422,
  conflict: 409,
  too_soon: 422,
  out_of_range: 422,
  closed: 422,
  outside_hours: 422,
  misaligned: 400,
};

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, idempotency-key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

const errorJson = (code, status, extraHeaders = {}) =>
  json({ ok: false, code }, status, extraHeaders);

export const sha256Hex = async (raw) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** Any data-layer failure becomes one safe error — never an echo. */
class BackendUnavailable extends Error {}

/** A validated route/validation verdict with its safe HTTP status
 *  (plus optional response headers, e.g. `allow` for 405 answers). */
class RequestError extends Error {
  constructor(code, status, headers = {}, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.headers = headers;
    this.extra = extra;
  }
}

const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const pickFields = (row, fields) => {
  const allowed = new Set(fields);
  const narrowed = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (allowed.has(key)) narrowed[key] = value;
  }
  return narrowed;
};

/** Strict ISO calendar date check: right shape AND a real month/day. */
export const isValidIsoDate = (value) => {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const expected = `${value.slice(0, 4)}-${value.slice(5, 7)}-${value.slice(8, 10)}`;
  return new Date(Date.UTC(y, m - 1, d)).toISOString().startsWith(expected);
};

export const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().split('T')[0];
};

export const diffDays = (fromIso, toIso) =>
  Math.round(
    (Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000,
  );

/** Today in Africa/Cairo (the identical rule the SQL schedule code uses). */
export const cairoTodayOf = (nowMillis) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMillis));

const clampInt = (raw, fallback) => {
  const value = Number(raw);
  if (raw === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
};

/**
 * Build the request handler with injected dependencies.
 *
 * @param {object} deps
 * @param {Record<string, string|undefined>} [deps.env] - deployment environment.
 * @param {typeof fetch} [deps.fetchImpl] - outbound HTTP (PostgREST only).
 * @param {() => number} [deps.nowMs] - clock for the availability horizon.
 * @returns {(req: Request) => Promise<Response>}
 */
export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const waitUntil = deps.waitUntil ?? ((promise) => { void promise; });
  const nowMs = deps.nowMs ?? (() => Date.now());

  const perLimit = clampInt(env.PUBLIC_API_RATE_LIMIT, DEFAULT_RATE_LIMIT);
  const globalLimit = clampInt(env.PUBLIC_API_RATE_LIMIT_GLOBAL, DEFAULT_RATE_LIMIT_GLOBAL);
  const windowSeconds = clampInt(env.PUBLIC_API_RATE_LIMIT_WINDOW_SECONDS, DEFAULT_RATE_LIMIT_WINDOW_SECONDS);

  const anonHeaders = () => ({
    apikey: env.SUPABASE_ANON_KEY,
    Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
    'content-type': 'application/json',
  });

  /** The internal limiter's credential: the platform-provided
   *  service-role key is sent once, inside this outbound header, and is
   *  never returned, logged, or echoed anywhere. */
  const serviceHeaders = () => ({
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    'content-type': 'application/json',
  });

  /** One PostgREST SELECT under the anon role (RLS stays authoritative). */
  const restGet = async (table, query) => {
    let response;
    try {
      response = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/${table}?${query}`,
        { headers: anonHeaders() },
      );
    } catch {
      throw new BackendUnavailable(`select ${table}`);
    }
    if (!response.ok) throw new BackendUnavailable(`select ${table}`);
    let rows;
    try { rows = await response.json(); } catch { throw new BackendUnavailable(`select ${table}`); }
    if (!Array.isArray(rows)) throw new BackendUnavailable(`select ${table}`);
    return rows;
  };

  /** One PostgREST RPC; a small bounded JSON body. `auth` decides the role:
   *  anon for the public availability RPC, service_role for the
   *  service-role-only rate-limit counters. */
  const postRpc = async (name, body, auth) => {
    let response;
    try {
      response = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/rpc/${name}`,
        { method: 'POST', headers: auth, body: JSON.stringify(body) },
      );
    } catch {
      throw new BackendUnavailable(`rpc ${name}`);
    }
    if (!response.ok) throw new BackendUnavailable(`rpc ${name}`);
    let parsed;
    try { parsed = await response.json(); } catch { throw new BackendUnavailable(`rpc ${name}`); }
    if (!isRecord(parsed)) throw new BackendUnavailable(`rpc ${name}`);
    return parsed;
  };

  /** One PostgREST RPC under the anon role. */
  const restRpc = async (name, body) => postRpc(name, body, anonHeaders());

  /** One PostgREST RPC under the service role — strictly internal
   *  operations (the rate-limit counters and the verification-code logic)
   *  that anonymous callers must not be able to drive directly. */
  const restServiceRpc = async (name, body) => postRpc(name, body, serviceHeaders());

  const encodeSelect = (fields) => `select=${fields.map(encodeURIComponent).join(',')}`;

  /**
   * Server-side rate limiting: an anonymous-client bucket + a global bucket,
   * both the bounded Postgres fixed-window counters (never in-process state,
   * never caller-controlled counters). The per-client key is the SHA-256 of
   * the server-side source (`x-forwarded-for`, which the edge gateway owns —
   * the caller's own headers are never trusted as a key input alone) plus a
   * scope salt; a missing/blank header degrades to one shared bucket.
   * Route families can carry their own scope salt and per-client budget
   * (the verification endpoints run a tighter 20/minute).
   */
  const checkRateLimit = async (forwardedFor, {
    scope = 'public-clinic-api/v1',
    clientLimit = perLimit,
  } = {}) => {
    const [clientKey, globalKey] = await Promise.all([
      sha256Hex(`${forwardedFor ?? ''}\n${scope}`),
      sha256Hex(`${scope}\n__global__`),
    ]);
    const [perClient, globalBucket] = await Promise.all([
      restServiceRpc('check_public_api_rate_limit', {
        p_client_key: clientKey,
        p_limit: clientLimit,
        p_window_seconds: windowSeconds,
      }),
      restServiceRpc('check_public_api_rate_limit', {
        p_client_key: globalKey,
        p_limit: globalLimit,
        p_window_seconds: windowSeconds,
      }),
    ]);

    const limit = Math.min(
      Number.isFinite(Number(perClient.limit)) ? Number(perClient.limit) : clientLimit,
      Number.isFinite(Number(globalBucket.limit)) ? Number(globalBucket.limit) : globalLimit,
    );
    const refusal = [perClient, globalBucket].find((r) => r.allowed === false);
    if (refusal) {
      const retryAfter = Number(refusal.retry_after_seconds);
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter >= 1
          ? Math.ceil(retryAfter)
          : windowSeconds,
      };
    }
    const remaining = [perClient.remaining, globalBucket.remaining]
      .map((r) => (Number.isFinite(Number(r)) ? Number(r) : Number.MAX_SAFE_INTEGER))
      .reduce((a, b) => Math.min(a, b), Number.MAX_SAFE_INTEGER);
    return { allowed: true, limit, remaining };
  };

  const rateLimitRefusalResponse = (verdict) =>
    json({ ok: false, code: 'too_many_requests' }, 429, {
      'retry-after': String(verdict.retryAfterSeconds),
      'ratelimit-limit': String(verdict.limit),
      'ratelimit-remaining': '0',
    });

  const rateLimitSuccessHeaders = (verdict) => ({
    'ratelimit-limit': String(verdict.limit),
    'ratelimit-remaining': String(Math.max(0, Math.floor(verdict.remaining))),
  });

  // --- endpoint bodies -----------------------------------------------------

  const ok = (data) => ({ ok: true, code: null, data });

  const listServices = async () => {
    const rows = await restGet(
      'services',
      `${encodeSelect(SERVICE_FIELDS)}&is_active=eq.true&order=slug.asc&limit=200`,
    );
    return ok(rows.map((r) => pickFields(r, SERVICE_FIELDS)));
  };

  const serviceSummaries = async () => {
    const rows = await restGet(
      'services',
      `${encodeSelect(DOCTOR_SERVICE_SUMMARY_FIELDS)}&is_active=eq.true&order=slug.asc&limit=200`,
    );
    return new Map(rows.map((r) => [r.slug, pickFields(r, DOCTOR_SERVICE_SUMMARY_FIELDS)]));
  };

  /** doctor_slug -> ordered eligible services with their per-doctor price
   *  override (RLS on doctor_services only ever exposes active-doctor/
   *  active-service pairs). The EFFECTIVE price is override, else the base
   *  price from the service row (issue #85): `null` stays null — unset is
   *  never equated with free. */
  const eligibilityPairs = async (doctorSlug) => {
    const query = doctorSlug === null
      ? 'select=doctor_slug,service_slug,price_egp&order=doctor_slug.asc,service_slug.asc&limit=2000'
      : `select=doctor_slug,service_slug,price_egp&doctor_slug=eq.${encodeURIComponent(doctorSlug)}&order=service_slug.asc&limit=200`;
    const rows = await restGet('doctor_services', query);
    const byDoctor = new Map();
    for (const row of rows) {
      const list = byDoctor.get(row.doctor_slug) ?? [];
      list.push({ slug: row.service_slug, override: row.price_egp ?? null });
      byDoctor.set(row.doctor_slug, list);
    }
    return byDoctor;
  };

  const assembleDoctors = async (doctorRows) => {
    const [summaries, eligibility] = await Promise.all([serviceSummaries(), eligibilityPairs(null)]);
    return doctorRows.map((row) => ({
      ...pickFields(row, DOCTOR_FIELDS),
      services: (eligibility.get(row.slug) ?? [])
        .map(({ slug, override }) => {
          const summary = summaries.get(slug);
          if (!summary) return null;
          return { ...summary, price_egp: override ?? (summary.price_egp ?? null) };
        })
        .filter(Boolean),
    }));
  };

  const listDoctors = async () => {
    const rows = await restGet(
      'doctors',
      `${encodeSelect(DOCTOR_FIELDS)}&is_active=eq.true&order=slug.asc&limit=200`,
    );
    return ok(await assembleDoctors(rows));
  };

  const getDoctor = async (slug) => {
    const rows = await restGet(
      'doctors',
      `${encodeSelect(DOCTOR_FIELDS)}&is_active=eq.true&slug=eq.${encodeURIComponent(slug)}&limit=1`,
    );
    // Inactive/unknown doctors answer identically: existence is never leaked.
    if (rows.length === 0) throw new RequestError('not_found', 404);
    const assembled = await assembleDoctors(rows);
    return ok(assembled[0]);
  };

  const getClinic = async () => {
    const rows = await restGet(
      'clinic_info',
      `${encodeSelect([...CLINIC_FIELDS, ...CLINIC_SOCIAL_FIELDS, 'working_hours'])}&is_published=eq.true&limit=1`,
    );
    // Unpublished/unreachable clinic information is availability, not "a
    // resource that does not exist": a safe transient failure.
    if (rows.length === 0 || !isRecord(rows[0])) throw new BackendUnavailable('clinic unpublished');
    const flat = pickFields(rows[0], [...CLINIC_FIELDS, ...CLINIC_SOCIAL_FIELDS]);

    const socials = {};
    for (const field of CLINIC_SOCIAL_FIELDS) {
      const link = flat[field];
      delete flat[field];
      if (typeof link === 'string' && link !== '') socials[field] = link;
    }

    const rawHours = Array.isArray(rows[0].working_hours) ? rows[0].working_hours : [];
    const workingHours = rawHours
      .filter(isRecord)
      .map((entry) => {
        const narrows = pickFields(entry, CLINIC_HOUR_KEYS);
        return Object.keys(narrows).length > 0 ? narrows : null;
      })
      .filter(Boolean);

    return ok({ ...flat, working_hours: workingHours, socials });
  };

  const listFaqs = async () => {
    const rows = await restGet(
      'faqs',
      `${encodeSelect(FAQ_FIELDS)}&is_published=eq.true&order=display_order.asc,question_en.asc&limit=100`,
    );
    return ok(rows.map((r) => pickFields(r, FAQ_FIELDS)));
  };

  /** One per-day slot listing through the server-authoritative RPC. */
  const availabilityForDay = (doctor, services, day) =>
    restRpc('available_slots', { p_doctor: doctor, p_services: services, p_day: day });

  const handleAvailability = async (params) => {
    // Strict allowlist of query field NAMES, each required and individually
    // validated — unknown names are a client error, never ignored input.
    const allowedParams = new Set(['doctor', 'services', 'from', 'to']);
    const unexpected = [...params.keys()].find((n) => !allowedParams.has(n));
    if (unexpected !== undefined) {
      throw new RequestError('unknown_query_parameter', 400);
    }
    for (const name of allowedParams) {
      const value = params.get(name);
      if (value === null || value === '') {
        throw new RequestError('invalid_input', 400);
      }
    }

    const doctor = params.get('doctor');
    if (!DOCTOR_SLUG_PATTERN.test(doctor)) {
      throw new RequestError('invalid_input', 400);
    }

    const services = params.get('services').split(',').map((s) => s.trim());
    if (services.length > MAX_SERVICES_PER_QUERY) {
      throw new RequestError('too_many_services', 400);
    }
    if (services.some((s) => !SERVICE_SLUG_PATTERN.test(s))) {
      throw new RequestError('invalid_input', 400);
    }

    const fromIso = params.get('from');
    const toIso = params.get('to');
    if (!isValidIsoDate(fromIso)) throw new RequestError('invalid_date_format', 400);
    if (!isValidIsoDate(toIso)) throw new RequestError('invalid_date_format', 400);
    const span = diffDays(fromIso, toIso);
    if (span < 0) throw new RequestError('invalid_date_range', 400);
    if (span > MAX_RANGE_DAYS - 1) throw new RequestError('invalid_date_range', 400);

    // The identical Africa/Cairo horizon (30 days) as the RPC; a range fully
    // outside it answers 422 exactly like the RPC's own verdict would.
    const today = cairoTodayOf(nowMs());
    const lastDay = addDays(today, AVAILABILITY_HORIZON_DAYS - 1);
    if (fromIso < today || toIso > lastDay) throw new RequestError('out_of_range', 422);

    const days = [];
    for (let i = 0; i <= span; i++) days.push(addDays(fromIso, i));

    const results = await Promise.all(days.map((day) => availabilityForDay(doctor, services, day)));

    const dayResults = results.map((result, i) => {
      const okResult = result.ok === true;
      const code = typeof result.code === 'string' ? result.code : null;

      // Request-level verdict (doctor/service/selection validation): the
      // same verdict would come back for every day — surface it once.
      if (!okResult && AVAILABILITY_VALIDATION_CODES.has(code)) {
        throw new RequestError(code, 422);
      }
      if (!okResult && !AVAILABILITY_DAY_CODES.has(code)) {
        // Unknown verdict: refuse to guess or leak it.
        throw new BackendUnavailable('availability verdict');
      }
      const slotList = Array.isArray(result.slots) ? result.slots : [];
      return {
        date: days[i],
        code: okResult ? null : code,
        slots: slotList.map((slot) => {
          const isPlainSlot = isRecord(slot)
            && typeof slot.start === 'string' && slot.start.length <= 64
            && typeof slot.label === 'string';
          if (!isPlainSlot) throw new BackendUnavailable('slot shape');
          const narrows = pickFields(slot, SLOT_FIELDS);
          return {
            start: narrows.start,
            label: formatAvailabilityLabel(narrows.label),
          };
        }),
      };
    });

    return ok({ doctor, services, from: fromIso, to: toIso, days: dayResults });
  };

  // --- patient appointment routes (issue #65) -------------------------------

  /** JSON body reader with a hard size cap and strict shape. */
  const readJsonBody = async (req) => {
    const contentType = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      throw new RequestError('invalid_content_type', 400);
    }
    const declared = Number(req.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_JSON_BYTES) {
      throw new RequestError('payload_too_large', 413);
    }
    let raw;
    try {
      raw = await req.text();
    } catch {
      throw new RequestError('invalid_input', 400);
    }
    if (new TextEncoder().encode(raw).length > MAX_BODY_JSON_BYTES) {
      throw new RequestError('payload_too_large', 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new RequestError('invalid_input', 400);
    }
    if (!isRecord(body)) throw new RequestError('invalid_input', 400);
    return body;
  };

  /** Request-name allowlist: unknown body fields are client errors, never
   *  ignored input (same doctrine as the availability query params). */
  const checkBodyFields = (body, allowed) => {
    const allowedSet = new Set(allowed);
    const unexpected = Object.keys(body).find((n) => !allowedSet.has(n));
    if (unexpected !== undefined) throw new RequestError('unknown_field', 400);
  };

  const requireString = (body, field, { pattern = null, min = 1, max, errorCode = 'invalid_input' }) => {
    const value = body[field];
    if (typeof value !== 'string') throw new RequestError(errorCode, 400);
    const trimmed = value.trim();
    if (trimmed.length < min || trimmed.length > max) {
      throw new RequestError(errorCode, 400);
    }
    if (pattern && !pattern.test(trimmed)) {
      throw new RequestError(errorCode, 400);
    }
    return trimmed;
  };

  const requireBookingReference = (body) => requireString(body, 'booking_reference', {
    pattern: BOOKING_REFERENCE_INPUT_PATTERN,
    min: 8,
    max: 8,
  }).toUpperCase();

  /** A start time: the ISO instant shape the availability route answers. */
  const requireInstant = (body, field = 'start') => {
    const value = requireString(body, field, { max: 40 });
    if (!INSTANT_PATTERN.test(value) || !Number.isFinite(Date.parse(value))) {
      throw new RequestError('invalid_input', 400);
    }
    return value;
  };

  const requireServices = (body) => {
    const services = body['services'];
    if (!Array.isArray(services) || services.length < 1
      || services.length > MAX_SERVICES_PER_QUERY) {
      throw new RequestError('invalid_input', 400);
    }
    if (services.some((s) => !SERVICE_SLUG_PATTERN.test(String(s)))) {
      throw new RequestError('invalid_input', 400);
    }
    return services.map((s) => String(s));
  };

  const requireToken = (body) =>
    requireString(body, 'token', { pattern: TOKEN_PATTERN, max: MAX_TOKEN_LENGTH });

  /** Exactly one of the two self-service credentials (issue #125, spec
   *  #122): `token` (the long-lived WhatsApp-link token, unchanged) or
   *  `session_token` (the 15-minute credential from the confirm endpoint).
   *  Sending both or neither is a client error before any RPC runs. The
   *  used credential is passed to the RPC — eligibility, cutoffs, and
   *  verdicts stay computed in one place there. */
  const requireSelfServiceCredential = (body) => {
    const hasToken = body.token !== undefined;
    const hasSession = body.session_token !== undefined;
    if (hasToken === hasSession) throw new RequestError('invalid_input', 400);
    if (hasToken) return { token: requireToken(body), sessionToken: null };
    return {
      token: null,
      sessionToken: requireString(body, 'session_token', { pattern: TOKEN_PATTERN, max: MAX_TOKEN_LENGTH }),
    };
  };

  /** Envelope for the patient appointment routes. */
  const okData = (data) => ({ ok: true, code: null, data });

  const requireIdempotencyKey = (req) => {
    const value = req.headers.get(IDEMPOTENCY_KEY_HEADER);
    if (value === null || value.trim().length === 0) {
      throw new RequestError('missing_idempotency_key', 400);
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new RequestError('invalid_idempotency_key', 400);
    }
    return trimmed;
  };

  /** Best-effort dispatch of the booking webhook. Every confirmed booking is
   *  dispatched (patients without an e-mail still get the phone-based
   *  WhatsApp workflow), and its failure must never undo an already
   *  committed booking. The webhook function owns token generation/storage
   *  and never returns the raw token to this API. */
  const dispatchBookingWebhook = (appointmentId) => {
    const delivery = Promise.resolve()
      .then(() => fetchImpl(`${String(env.SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/appointment-webhook`, {
        method: 'POST',
        headers: anonHeaders(),
        body: JSON.stringify({ appointmentId }),
        signal: AbortSignal.timeout(5000),
      }))
      .then(() => undefined, () => undefined);
    // Supabase may stop an Edge Function after its response unless background
    // work is registered with EdgeRuntime.waitUntil. Keep delivery alive
    // without making the already-confirmed booking response wait for it.
    try {
      waitUntil(delivery);
    } catch {
      // A waitUntil failure must not change the already-confirmed booking.
    }
  };

  /** Change events are captured transactionally by the database trigger. This
   *  best-effort call only asks the Edge Function to deliver the queued row;
   *  the secure patient token is used as proof for self-service changes. */
  const dispatchAppointmentChangeWebhook = ({ appointmentId, token }) => {
    const delivery = Promise.resolve()
      .then(() => fetchImpl(`${String(env.SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/appointment-webhook`, {
        method: 'POST',
        headers: anonHeaders(),
        body: JSON.stringify({ delivery: 'changes', ...(appointmentId ? { appointmentId } : {}), ...(token ? { token } : {}) }),
        signal: AbortSignal.timeout(5000),
      }))
      .then(() => undefined, () => undefined);
    try {
      waitUntil(delivery);
    } catch {
      // The appointment mutation is already committed and remains successful.
    }
  };

  /** A booking: valid doctor, eligible selected services, patient contact
   *  data, and an available time, reserved atomically through the UNCHANGED
   *  `book_appointment` seam. The Idempotency-Key (header) makes retries
   *  replay the committed answer instead of creating duplicate appointments,
   *  and refuses key reuse with a different payload. The response carries
   *  the readable Booking ID — never the appointment UUID, the token
   *  material, or any contact data. */
  const handleBooking = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['doctor', 'services', 'start', 'full_name', 'phone', 'email', 'notes', 'total_price_egp', 'accepted_deposit_egp']);

    const doctor = requireString(body, 'doctor', {
      pattern: DOCTOR_SLUG_PATTERN, min: 1, max: 128,
    });
    const services = requireServices(body);
    const start = requireInstant(body);
    const fullName = requireString(body, 'full_name', {
      min: NAME_PATTERN_MIN, max: MAX_NAME_LENGTH, errorCode: 'invalid_name',
    });
    const phone = requireString(body, 'phone', {
      min: 6, max: MAX_PHONE_LENGTH, errorCode: 'invalid_phone',
    });
    if (!isPlausiblePhone(phone)) throw new RequestError('invalid_phone', 400);
    let email = null;
    if (body['email'] !== undefined && body['email'] !== null) {
      email = requireString(body, 'email', {
        pattern: EMAIL_PATTERN, max: MAX_EMAIL_LENGTH, errorCode: 'invalid_email',
      });
    }
    let notes = null;
    if (body['notes'] !== undefined && body['notes'] !== null) {
      notes = requireString(body, 'notes', { max: MAX_NOTES_LENGTH });
    }
    let totalPriceEgp = null;
    if (body['total_price_egp'] !== undefined && body['total_price_egp'] !== null) {
      const v = Number(body['total_price_egp']);
      if (!Number.isFinite(v) || v < 0) throw new RequestError('invalid_input', 400);
      totalPriceEgp = v;
    }
    let acceptedDepositEgp = null;
    if (body['accepted_deposit_egp'] !== undefined && body['accepted_deposit_egp'] !== null) {
      const v = Number(body['accepted_deposit_egp']);
      const cents = v * 100;
      const centsTolerance = Number.EPSILON * Math.max(1, Math.abs(cents)) * 4;
      if (!Number.isFinite(v) || v < 0 || Math.abs(cents - Math.round(cents)) > centsTolerance) {
        throw new RequestError('invalid_input', 400);
      }
      acceptedDepositEgp = v;
    }
    const idempotencyKey = requireIdempotencyKey(req);

    const rpcPayload = {
      p_idempotency_key: idempotencyKey,
      p_doctor: doctor,
      p_services: services,
      p_start: start,
      p_full_name: fullName,
      p_phone: phone,
      p_email: email,
      p_notes: notes,
    };
    if (totalPriceEgp !== null) {
      rpcPayload.p_total_price_egp = totalPriceEgp;
    }
    if (acceptedDepositEgp !== null) {
      rpcPayload.p_accepted_deposit_egp = acceptedDepositEgp;
    }
    const result = await restRpc('book_appointment_idempotent', rpcPayload);

    if (result.ok === true) {
      const reference = result.booking_reference;
      // The readable Booking ID is the confirmation surface: only this and
      // the replay marker cross the boundary (never the appointment UUID).
      if (typeof reference !== 'string'
        || !/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/.test(reference)
        || typeof result.id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result.id)
        || typeof result.replayed !== 'boolean') {
        throw new BackendUnavailable('booking verdict');
      }
      dispatchBookingWebhook(result.id);
      const out = {
        booking_reference: reference,
        replayed: result.replayed,
        status: result.status === 'pending' ? 'pending' : 'confirmed',
        deposit_payment_state: typeof result.deposit_payment_state === 'string' ? result.deposit_payment_state : 'not_required',
        deposit_amount_egp: Number(result.deposit_amount_egp ?? 0),
        deposit_due_at: typeof result.deposit_due_at === 'string' ? result.deposit_due_at : null,
        payment_method_name: typeof result.payment_method_name === 'string' ? result.payment_method_name : null,
        payment_method_account: typeof result.payment_method_account === 'string' ? result.payment_method_account : null,
        payment_instructions_ar: typeof result.payment_instructions_ar === 'string' ? result.payment_instructions_ar : null,
        payment_instructions_en: typeof result.payment_instructions_en === 'string' ? result.payment_instructions_en : null,
      };
      if (result.total_price_egp !== undefined && result.total_price_egp !== null) {
        out.total_price_egp = Number(result.total_price_egp);
      }
      return okData(out);
    }
    if (result.code === 'price_changed') {
      throw new RequestError('price_changed', 409, {}, {
        items: Array.isArray(result.items) ? result.items : [],
        total_price_egp: result.total_price_egp !== undefined ? Number(result.total_price_egp) : null,
        total_deposit_egp: result.total_deposit_egp !== undefined ? Number(result.total_deposit_egp) : null,
        deposit_configured: result.deposit_configured === true,
        payment_method_configured: result.payment_method_configured === true,
        payment_method_name: typeof result.payment_method_name === 'string' ? result.payment_method_name : null,
        payment_method_account: typeof result.payment_method_account === 'string' ? result.payment_method_account : null,
        payment_instructions_ar: typeof result.payment_instructions_ar === 'string' ? result.payment_instructions_ar : null,
        payment_instructions_en: typeof result.payment_instructions_en === 'string' ? result.payment_instructions_en : null,
      });
    }
    // Business verdict (conflict, cutoff, validation, key reuse, ...).
    const status = BOOKING_VERDICT_STATUSES[result.code];
    if (typeof result.code !== 'string' || status === undefined) {
      throw new BackendUnavailable('booking verdict');
    }
    throw new RequestError(result.code, status);
  };

  /** Lookup response allowlist: exactly the website's own self-service view
   *  fields, minus the appointment UUID (which never crosses this public
   *  boundary) — and never phone, notes, or token material. */
  const APPOINTMENT_RESPONSE_FIELDS = [
    'booking_reference', 'status', 'patient_name',
    'doctor_slug', 'doctor', 'doctor_l10n',
    'services', 'service_slug', 'service', 'service_l10n',
    'starts_at', 'local_date', 'local_time',
    'total_price_egp',
    'deposit_payment_state', 'deposit_amount_egp', 'deposit_due_at',
    'payment_method_name', 'payment_method_account',
    'payment_instructions_ar', 'payment_instructions_en',
    'editable', 'cancellable',
  ];
  const SELF_SERVICE_ITEM_FIELDS = [
    'service', 'service_l10n', 'duration_minutes', 'buffer_minutes', 'price_egp',
    'deposit_percentage_snapshot', 'deposit_amount_egp',
  ];

  const narrowAppointment = (appointment) => {
    if (!isRecord(appointment)) throw new BackendUnavailable('appointment shape');
    const narrowed = pickFields(appointment, APPOINTMENT_RESPONSE_FIELDS);
    // The per-service items are narrowed again: only service + localized name
    // + duration/buffer are presentational data.
    if (Array.isArray(narrowed.services)) {
      narrowed.services = narrowed.services.map((item) => {
        const isPlain = isRecord(item) && typeof item.service === 'string' && item.service.length <= 200;
        if (!isPlain) throw new BackendUnavailable('appointment item shape');
        return pickFields(item, SELF_SERVICE_ITEM_FIELDS);
      });
    }
    return narrowed;
  };

  /** Business-verdict mapping shared by lookup/cancel/reschedule. */
  const throwSelfServiceVerdict = (code) => {
    const status = SELF_SERVICE_VERDICT_STATUSES[code];
    if (typeof code !== 'string' || status === undefined) {
      throw new BackendUnavailable('self-service verdict');
    }
    throw new RequestError(code, status);
  };

  /** Read the appointment through either self-service credential. ONLY the
   *  unguessable credential from the body authorizes this: the RPC resolves
   *  the SHA-256 hash against `appointment_access_tokens` (link token) or
   *  `appointment_sessions` (session token, expiry checked at use time), so
   *  a Booking ID or appointment UUID supplied as either credential simply
   *  answers not_found — there is no lookup-by-reference seam at all. */
  const handleSelfServiceLookup = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['token', 'session_token']);
    const cred = requireSelfServiceCredential(body);
    const result = await restRpc('self_service_get', {
      p_token: cred.token,
      p_session_token: cred.sessionToken,
    });
    if (result.ok !== true) throwSelfServiceVerdict(result.code);
    return okData({ appointment: narrowAppointment(result.appointment) });
  };

  /** Cancellation through either credential; the server-side >3-hour cutoff
   *  lives in the RPC and answers `cutoff` (422) when it no longer permits
   *  this. Cancellation deletes the long-token rows under either credential
   *  (the session's residual power stays bounded by its own expiry). */
  const handleSelfServiceCancel = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['token', 'session_token']);
    const cred = requireSelfServiceCredential(body);
    const result = await restRpc('self_service_cancel', {
      p_token: cred.token,
      p_session_token: cred.sessionToken,
    });
    if (result.ok !== true) throwSelfServiceVerdict(result.code);
    // The change event's queue trigger records the hash of the credential
    // the patient used (issue #125: session-driven changes too), so the
    // delivery hint carries exactly the credential that drove the change.
    dispatchAppointmentChangeWebhook({ token: cred.token ?? cred.sessionToken });
    return okData({ cancelled: true });
  };

  /** Reschedule through either credential; the RPC re-checks the published
   *  schedule, the 2-hour lead / 30-day horizon and overlap atomically, and
   *  keeps its own looser cutoff (until the visit starts) — surfaced as
   *  documented conflict/cutoff codes, never lost. */
  const handleSelfServiceReschedule = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['token', 'session_token', 'start']);
    const cred = requireSelfServiceCredential(body);
    const start = requireInstant(body);
    const result = await restRpc('self_service_reschedule', {
      p_token: cred.token,
      p_start: start,
      p_session_token: cred.sessionToken,
    });
    if (result.ok !== true) throwSelfServiceVerdict(result.code);
    // Same attribution contract as the cancel handler above.
    dispatchAppointmentChangeWebhook({ token: cred.token ?? cred.sessionToken });
    return okData({ rescheduled: true });
  };

  /** A verification-code request (issue #123, spec #122): the patient
   *  supplies only the readable Booking ID. The service-role RPC resolves it,
   *  generates/stores the code hash-only, and answers the raw code ONLY to
   *  this boundary — which forwards it into the webhook event. Every
   *  reference that is not a confirmed booking answers the same
   *  indistinguishable `sent_if_found` envelope — existence never leaks.
   *  The per-booking request budget (1/60 s, 3/rolling hour — issue #172,
   *  spec #137 case `otp-request-throttling`) is enforced by the RPC, which
   *  refuses with a distinguishable `rate_limited` verdict carrying the
   *  exact `retry_after_seconds` until the next request could succeed; this
   *  boundary maps it to 429 so a client (or the MCP tool) can surface the
   *  refusal instead of silently spamming the clinic's phone. Any other
   *  RPC verdict fails closed — never guessed into an envelope. */
  const handleVerificationRequest = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['booking_reference']);
    const reference = requireBookingReference(body);

    const result = await restServiceRpc('appointment_verification_request', {
      p_booking_reference: reference,
    });

    if (result.ok === true) {
      if (typeof result.code !== 'string' || !/^\d{6}$/.test(result.code)
        || typeof result.appointment_id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result.appointment_id)) {
        throw new BackendUnavailable('verification verdict');
      }
      dispatchVerificationWebhook({
        appointmentId: result.appointment_id,
        verificationId: typeof result.verification_id === 'string' ? result.verification_id : null,
        code: result.code,
        expiresAt: typeof result.expires_at === 'string' ? result.expires_at : null,
      });
      return { status: 200, body: { status: 'sent_if_found', expires_in_seconds: 600 } };
    }
    if (result.ok === false && result.code === 'not_found') {
      // Unknown, malformed, or non-confirmed references stay indistinguishable
      // from each other and from a successful send (no existence oracle).
      return { status: 200, body: { status: 'sent_if_found', expires_in_seconds: 600 } };
    }
    if (result.ok === false && result.code === 'rate_limited') {
      // The data layer owns the budget and reports the exact retry instant
      // (issue #172); the boundary validates the verdict shape and refuses
      // with the established error envelope — never with a guessed budget.
      const retryAfter = result.retry_after_seconds;
      if (!Number.isInteger(retryAfter)
        || retryAfter < 1
        || retryAfter > VERIFICATION_REQUEST_MAX_RETRY_AFTER_SECONDS) {
        throw new BackendUnavailable('verification verdict');
      }
      return {
        status: 429,
        body: { ok: false, code: 'rate_limited', retry_after_seconds: retryAfter },
        headers: { 'retry-after': String(retryAfter) },
      };
    }
    // Any other shape (including a malformed `ok` field and the retired
    // `suppressed` verdict of the pre-#172 function) fails closed.
    throw new BackendUnavailable('verification verdict');
  };

  /** A verification-code confirm (issue #124, spec #122): the patient
   *  exchanges the code they received for a bounded session token. The
   *  service-role RPC compares hashes, counts wrong attempts (3rd locks the
   *  booking's verification for 15 minutes), consumes the code single-use,
   *  and mints the hash-only session scoped to exactly one appointment.
   *  The owner-specified failure envelope `{error, attempts_left}` answers
   *  401 identically for wrong, expired, consumed, locked-out, and unknown
   *  references — the raw verdict never distinguishes them. */
  const handleVerificationConfirm = async (req) => {
    const body = await readJsonBody(req);
    checkBodyFields(body, ['booking_reference', 'code']);
    const reference = requireBookingReference(body);
    const code = requireString(body, 'code', {
      pattern: /^\d{6}$/, min: 6, max: 6,
    });

    const result = await restServiceRpc('appointment_verification_confirm', {
      p_booking_reference: reference,
      p_code: code,
    });

    if (result.ok === true) {
      if (typeof result.session_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.session_token)
        || result.expires_in_seconds !== 900) {
        throw new BackendUnavailable('verification confirm verdict');
      }
      return { status: 200, body: { session_token: result.session_token, expires_in_seconds: 900 } };
    }
    if (result.code === 'invalid_or_expired_code'
      && Number.isInteger(result.attempts_left)
      && result.attempts_left >= 0 && result.attempts_left <= 3) {
      return {
        status: 401,
        body: { error: 'invalid_or_expired_code', attempts_left: result.attempts_left },
      };
    }
    throw new BackendUnavailable('verification confirm verdict');
  };

  /** Best-effort dispatch of the verification-code delivery: the webhook
   *  function owns the clinic's n8n endpoint configuration and builds the
   *  full event. Failure never changes the patient-facing envelope (the
   *  verification row expires on its own; the patient can request again). */
  const dispatchVerificationWebhook = ({ appointmentId, verificationId, code, expiresAt }) => {
    const delivery = Promise.resolve()
      .then(() => fetchImpl(`${String(env.SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/appointment-webhook`, {
        method: 'POST',
        headers: anonHeaders(),
        body: JSON.stringify({
          delivery: 'verification',
          appointmentId,
          ...(verificationId ? { verificationId } : {}),
          code,
          ...(expiresAt ? { expiresAt } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      }))
      .then(async (response) => {
        let payload;
        try {
          payload = await response.json();
        } catch {
          payload = undefined;
        }

        const reason = typeof payload?.reason === 'string'
          && /^[a-z_]{1,48}$/.test(payload.reason)
          ? payload.reason
          : undefined;
        if (!response.ok || payload?.sent !== true) {
          console.error('verification_webhook_dispatch_failed', {
            status: response.status,
            ...(reason ? { reason } : {}),
          });
          return;
        }
        console.info('verification_webhook_dispatch_succeeded', { status: response.status });
      }, () => {
        // Do not log the thrown error: fetch errors can contain internal URLs.
        console.error('verification_webhook_dispatch_failed', { reason: 'request_failed' });
      });
    try {
      waitUntil(delivery);
    } catch {
      // The request answer is already fixed; delivery is best-effort.
      console.error('verification_webhook_dispatch_failed', { reason: 'wait_until_failed' });
    }
  };

  // --- routing -------------------------------------------------------------

  /** Cheap path-shape validation, answered BEFORE the rate limiter so a
   *  malformed path never spends or bypasses the bounded counters, and never
   *  reaches a data fetch. */
  const routeValidators = {
    services: (segments) => segments.length === 1,
    // `/doctors` (list) or `/doctors/<slug>`; malformed slugs answer 404
    // exactly like unknown doctors.
    doctors: (segments) => segments.length === 1
      || (segments.length === 2 && DOCTOR_SLUG_PATTERN.test(segments[1])),
    clinic: (segments) => segments.length === 1,
    faqs: (segments) => segments.length === 1,
    availability: (segments) => segments.length === 1,
  };

  const routeExecutors = {
    services: () => listServices(),
    doctors: (segments) => (segments.length === 1
      ? listDoctors()
      : getDoctor(segments[1])),
    clinic: () => getClinic(),
    faqs: () => listFaqs(),
    availability: (segments, searchParams) => handleAvailability(searchParams),
  };

  const appointmentExecutors = {
    booking: handleBooking,
    lookup: handleSelfServiceLookup,
    cancel: handleSelfServiceCancel,
    reschedule: handleSelfServiceReschedule,
  };

  const verificationExecutors = {
    request: handleVerificationRequest,
    confirm: handleVerificationConfirm,
  };

  return async function handler(req) {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...corsHeaders } });
    }
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return errorJson('backend_not_configured', 503);
    }

    try {
      if (req.url.length > MAX_URL_LENGTH) {
        throw new RequestError('request_uri_too_large', 414);
      }
      let url;
      try {
        url = new URL(req.url);
      } catch {
        throw new RequestError('not_found', 404);
      }
      const normalizedPath = url.pathname.replace(/\/+$/, '').replace(/\/{2,}/g, '/');
      const marker = `/${API_VERSION}/`;
      const markerIndex = normalizedPath.lastIndexOf(marker);
      if (markerIndex < 0) throw new RequestError('not_found', 404);
      const routePath = normalizedPath.slice(markerIndex + marker.length);
      const segments = routePath.split('/').filter((s) => s.length > 0);
      if (segments.length === 0) throw new RequestError('not_found', 404);

      // Patient appointment routes (issue #65): POST-only, exact action.
      if (segments[0] === 'appointments') {
        // Verification sub-routes (issue #123): `/appointments/verification/<action>`,
        // POST-only, with their own tighter scoped IP budget.
        if (segments[1] === 'verification') {
          const verificationAction = segments[2];
          const executor = verificationExecutors[verificationAction];
          if (segments.length !== 3 || !executor) {
            throw new RequestError('not_found', 404);
          }
          if (req.method !== 'POST') {
            throw new RequestError('method_not_allowed', 405, { allow: 'POST, OPTIONS' });
          }
          const verdict = await checkRateLimit(req.headers.get('x-forwarded-for'), {
            scope: 'public-clinic-api/v1/verification',
            clientLimit: VERIFICATION_RATE_LIMIT,
          });
          if (!verdict.allowed) return rateLimitRefusalResponse(verdict);
          // Verification executors answer their own status: 200 with the
          // indistinguishable/owner envelope, 401 with the failed-exchange
          // envelope (issue #124), or 429 with the per-booking throttle
          // verdict and its Retry-After (issue #172). Only success carries
          // the budget headers.
          const result = await executor(req);
          return json(result.body, result.status,
            result.status === 200 ? rateLimitSuccessHeaders(verdict) : (result.headers ?? {}));
        }
        const action = segments[1];
        if (segments.length !== 2 || !APPOINTMENT_ACTIONS.has(action)) {
          throw new RequestError('not_found', 404);
        }
        if (req.method !== 'POST') {
          throw new RequestError('method_not_allowed', 405, { allow: 'POST, OPTIONS' });
        }

        // Rate limit BEFORE reading a body or touching any data. Malformed
        // requests count too: a validation failure must never be a free way
        // to bypass the bounded counters.
        const verdict = await checkRateLimit(req.headers.get('x-forwarded-for'));
        if (!verdict.allowed) return rateLimitRefusalResponse(verdict);

        const result = await appointmentExecutors[action](req);
        return json(result, 200, rateLimitSuccessHeaders(verdict));
      }

      // Read-only discovery/availability routes (issue #64): GET-only.
      const validator = routeValidators[segments[0]];
      if (!validator || !validator(segments)) throw new RequestError('not_found', 404);
      if (req.method !== 'GET') {
        throw new RequestError('method_not_allowed', 405, { allow: 'GET, OPTIONS' });
      }

      // Rate limit BEFORE fetching data (and before producing expensive
      // listings). Malformed requests count too: a validation failure must
      // never be a free way to bypass the bounded counters.
      const verdict = await checkRateLimit(req.headers.get('x-forwarded-for'));
      if (!verdict.allowed) return rateLimitRefusalResponse(verdict);

      const result = await routeExecutors[segments[0]](segments, url.searchParams);
      return json(result, 200, rateLimitSuccessHeaders(verdict));
    } catch (problem) {
      if (problem instanceof RequestError) {
        if (problem.extra && Object.keys(problem.extra).length > 0) {
          return json({ ok: false, code: problem.code, ...problem.extra }, problem.status, problem.headers);
        }
        return errorJson(problem.code, problem.status, problem.headers);
      }
      if (problem instanceof BackendUnavailable) {
        return errorJson('unavailable', 503);
      }
      return errorJson('error', 500);
    }
  };
}
