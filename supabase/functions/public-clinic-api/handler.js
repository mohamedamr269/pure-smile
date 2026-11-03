// Public clinic discovery & availability API (issue #64, shared core).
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
// Safety posture:
//   * Every DB read runs under the ANON role, so RLS — not this handler —
//     is what keeps patient records, schedule internals, and unpublished
//     rows invisible. This boundary additionally narrows every entity to an
//     explicit field allowlist: no ids, timestamps, publication flags, or
//     other internal columns ever cross it.
//   * Responses never contain patient data or appointment history: the
//     availability queries read no patient contact details (the slots RPC
//     returns only start instants and Cairo labels), and the catalog tables
//     carry none.
//   * Every input (route, method, query names, slugs, array length, date
//     format/order/size/range) is validated; failures answer machine codes,
//     never raw database or provider errors.
//   * Unauthenticated reads are rate-limited server-side through the
//     bounded `check_public_api_rate_limit` fixed-window counters: one
//     per anonymous-client bucket and one global bucket (limits overlap,
//     so neither alone can be bypassed by rotating `x-forwarded-for`).
//     The limiter RPC is executable by service_role ONLY (anon and
//     authenticated are revoked at the database), and the function calls
//     it with its own service-role credential — an anonymous caller can
//     never invoke the counter directly with arbitrary fresh keys to
//     bypass the endpoint limits or inflate the table.
//
// This module is deliberately dependency-free so it runs under BOTH the Deno
// edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response/webcrypto) for unit tests with injected fakes. All external
// effects are injected: environment variables, `fetch`, and the clock used
// for the availability horizon.
//
// Platform-provided env:
//   SUPABASE_URL            — the project's PostgREST base.
//   SUPABASE_ANON_KEY       — used for all catalog/availability reads so RLS
//                             stays authoritative.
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
];
export const DOCTOR_FIELDS = [
  'slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
  'bio_ar', 'bio_en', 'years_experience', 'image_url',
];
export const DOCTOR_SERVICE_SUMMARY_FIELDS = [
  'slug', 'name_ar', 'name_en', 'icon', 'duration_minutes', 'pain_level',
];
export const FAQ_FIELDS = [
  'question_ar', 'question_en', 'answer_ar', 'answer_en', 'display_order',
];
// clinic_info columns -> API fields (socials are flat columns, hours a JSON
// list of operator-authored display strings).
export const CLINIC_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'map_embed_url',
];
export const CLINIC_SOCIAL_FIELDS = ['facebook_url', 'instagram_url', 'twitter_url', 'youtube_url'];
export const CLINIC_HOUR_KEYS = ['day', 'dayEn', 'time', 'timeEn'];

// Slot rows from `available_slots`: start instant + Cairo wall label, nothing else.
export const SLOT_FIELDS = ['start', 'label'];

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

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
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

/** A validated route/validation verdict with its safe HTTP status. */
class RequestError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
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
   *  operations (the rate-limit counters) that anonymous callers must not
   *  be able to drive directly. */
  const restServiceRpc = async (name, body) => postRpc(name, body, serviceHeaders());

  const encodeSelect = (fields) => `select=${fields.map(encodeURIComponent).join(',')}`;

  /**
   * Server-side rate limiting: an anonymous-client bucket + a global bucket,
   * both the bounded Postgres fixed-window counters (never in-process state,
   * never caller-controlled counters). The per-client key is the SHA-256 of
   * the server-side source (`x-forwarded-for`, which the edge gateway owns —
   * the caller's own headers are never trusted as a key input alone) plus a
   * scope salt; a missing/blank header degrades to one shared bucket.
   */
  const checkRateLimit = async (forwardedFor) => {
    const [clientKey, globalKey] = await Promise.all([
      sha256Hex(`${forwardedFor ?? ''}\npublic-clinic-api/v1`),
      sha256Hex('public-clinic-api/v1\n__global__'),
    ]);
    const [perClient, globalBucket] = await Promise.all([
      restServiceRpc('check_public_api_rate_limit', {
        p_client_key: clientKey,
        p_limit: perLimit,
        p_window_seconds: windowSeconds,
      }),
      restServiceRpc('check_public_api_rate_limit', {
        p_client_key: globalKey,
        p_limit: globalLimit,
        p_window_seconds: windowSeconds,
      }),
    ]);

    const limit = Math.min(
      Number.isFinite(Number(perClient.limit)) ? Number(perClient.limit) : perLimit,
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

  /** doctor_slug -> ordered eligible service slugs (RLS on doctor_services
   *  only ever exposes active-doctor/active-service pairs). */
  const eligibilityPairs = async (doctorSlug) => {
    const query = doctorSlug === null
      ? 'select=doctor_slug,service_slug&order=doctor_slug.asc,service_slug.asc&limit=2000'
      : `select=doctor_slug,service_slug&doctor_slug=eq.${encodeURIComponent(doctorSlug)}&order=service_slug.asc&limit=200`;
    const rows = await restGet('doctor_services', query);
    const byDoctor = new Map();
    for (const row of rows) {
      const list = byDoctor.get(row.doctor_slug) ?? [];
      list.push(row.service_slug);
      byDoctor.set(row.doctor_slug, list);
    }
    return byDoctor;
  };

  const assembleDoctors = async (doctorRows) => {
    const [summaries, eligibility] = await Promise.all([serviceSummaries(), eligibilityPairs(null)]);
    return doctorRows.map((row) => ({
      ...pickFields(row, DOCTOR_FIELDS),
      services: (eligibility.get(row.slug) ?? [])
        .map((slug) => summaries.get(slug))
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
            && typeof slot.label === 'string' && slot.label.length <= 8;
          if (!isPlainSlot) throw new BackendUnavailable('slot shape');
          const narrows = pickFields(slot, SLOT_FIELDS);
          return {
            start: narrows.start,
            label: narrows.label,
          };
        }),
      };
    });

    return ok({ doctor, services, from: fromIso, to: toIso, days: dayResults });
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

  return async function handler(req) {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...corsHeaders } });
    }
    if (req.method !== 'GET') {
      return errorJson('method_not_allowed', 405, { allow: 'GET, OPTIONS' });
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

      const validator = routeValidators[segments[0]];
      if (!validator || !validator(segments)) throw new RequestError('not_found', 404);

      // Rate limit BEFORE fetching data (and before producing expensive
      // listings). Malformed requests count too: a validation failure must
      // never be a free way to bypass the bounded counters.
      const verdict = await checkRateLimit(req.headers.get('x-forwarded-for'));
      if (!verdict.allowed) return rateLimitRefusalResponse(verdict);

      const result = await routeExecutors[segments[0]](segments, url.searchParams);
      return json(result, 200, rateLimitSuccessHeaders(verdict));
    } catch (problem) {
      if (problem instanceof RequestError) {
        return errorJson(problem.code, problem.status);
      }
      if (problem instanceof BackendUnavailable) {
        return errorJson('unavailable', 503);
      }
      return errorJson('error', 500);
    }
  };
}
