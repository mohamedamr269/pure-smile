// Administrator-only clinic API (issues #68 and #69). Two independent
// credentials gate every route:
//   1. The dedicated administrator audience credential (#63, ADR-0007): an
//      Edge Function secret `ADMIN_API_AUDIENCE` configured server-side only,
//      presented in the `x-admin-audience` header — a boundary patient,
//      receptionist, and anonymous callers never hold (mirrors the
//      notification-delivery worker token pattern).
//   2. The caller's Supabase access token, forwarded to the gated RPCs with
//      the anon key; the SECURITY DEFINER RPCs re-verify the staff identity
//      server-side (active staff, administrator role) on EVERY call, so a
//      compromised audience credential alone is still denied. Patient tokens,
//      receptionist tokens, missing/invalid tokens, and inactive staff are
//      refused here; the service-role key is never used, returned, or logged.
//
// Routes (all under /v1/admin/, GET/POST/PATCH/PUT/DELETE as applicable):
//   * clinic-settings/{slug}                — clinic settings (issue #68)
//   * doctors, doctors/{slug}               — doctor profiles (issue #69)
//   * services, services/{slug}             — service configuration (#69)
//   * doctor-services[/{doctor}/{service}]  — eligibility pairs (#69)
//   * schedule/{doctor}/weekly-hours[/{id}] — recurring availability (#69)
//   * schedule/{doctor}/exceptions[/{date}] — leave, closures, adjusted hours
//
// Responses are field-allowlisted; nothing else — tokens, audit internals, or
// unknown columns — ever crosses the boundary, and no request payload is
// logged.

const MAX_BODY = 8192;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;
const AUDIENCE_HEADER = 'x-admin-audience';

// Exactly the supported settings fields an administrator may change (issue #68).
const PATCH_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'working_hours', 'map_embed_url',
  'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
  'payment_method_name', 'payment_method_account',
  'payment_instructions_ar', 'payment_instructions_en', 'is_published',
];

const PAYMENT_SETTINGS_FIELDS = [
  'payment_method_name', 'payment_method_account',
  'payment_instructions_ar', 'payment_instructions_en',
];
const SETTING_RESPONSE_FIELDS = ['name', 'is_published', 'updated_at', ...PAYMENT_SETTINGS_FIELDS];

const URL_FIELDS = [
  'map_embed_url', 'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
];

const WORKING_HOUR_KEYS = ['day', 'dayEn', 'time', 'timeEn'];

// Exactly the fields the settings read/update responses may contain.
const SETTINGS_FIELDS = [...PATCH_FIELDS, 'updated_at'];

// Exactly the supported doctor fields (#69). The slug is the identity: it is
// part of create payloads and URLs, but can never be patched.
const DOCTOR_PATCH_FIELDS = [
  'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
  'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active',
];
const DOCTOR_CREATE_FIELDS = ['slug', ...DOCTOR_PATCH_FIELDS];
const DOCTOR_FIELDS = [...DOCTOR_CREATE_FIELDS];

// Exactly the supported service fields (#69): duration/buffer are re-validated
// on every write; null stays explicitly unbookable.
const SERVICE_PATCH_FIELDS = [
  'name_ar', 'name_en', 'description_ar', 'description_en',
  'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
  'is_active', 'price_egp', 'deposit_percentage',
];
const SERVICE_CREATE_FIELDS = ['slug', ...SERVICE_PATCH_FIELDS];
const SERVICE_FIELDS = [...SERVICE_CREATE_FIELDS];
const PAIN_LEVELS = ['painless', 'mild', 'moderate'];

// Eligibility pair list projection per doctor.
const DOCTOR_SERVICE_FIELDS = [
  'service_slug', 'service_name_ar', 'service_name_en', 'service_is_active',
  'service_price_egp', 'override_price_egp', 'price_egp', 'price_source',
];

// Recurring weekly availability rows.
const WEEKLY_HOUR_FIELDS = ['id', 'weekday', 'starts_at_local', 'ends_at_local'];

// Date-specific leave / closure / adjusted-hour rows.
const SCHEDULE_EXCEPTION_FIELDS = [
  'id', 'exception_date', 'kind', 'starts_at_local', 'ends_at_local',
  'reason_ar', 'reason_en',
];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAYS_MAX = 6; // 0 = Sunday .. 6 = Saturday (the DB column's domain)

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-admin-audience',
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

class ApiError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: CORS });
const fail = (code, status) => send({ error: { code } }, status);

// Constant-time comparison for the audience credential (same pattern as the
// notification-delivery worker token); it never compares anything else.
const timingSafeEqualStrings = (a, b) => {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) ?? 0) ^ (b.charCodeAt(i) ?? 0);
  }
  return diff === 0;
};

const narrow = (value, fields) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    fields.filter((f) => Object.hasOwn(value, f)).map((f) => [f, value[f]])
  );
};

// Fail closed on a malformed snapshot: the RPCs always produce at least the
// identity/flag fields, so an answer without them is a backend fault that must
// surface as an opaque server error — never as an empty- or junk-shaped row.
const isWellFormed = (row, fields) => Boolean(row)
  && fields.every((f) => Object.hasOwn(row, f));

const narrowList = (value, fields) => {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      && isWellFormed(entry, fields))
    .map((entry) => narrow(entry, fields));
};

// Defense in depth: only allowlisted change records pass, whatever the
// database allowed into its result.
const narrowChangeList = (fields) => (value) => {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      && typeof entry.field === 'string'
      && fields.includes(entry.field)
      && Object.hasOwn(entry, 'before') && Object.hasOwn(entry, 'after'))
    .map((entry) => ({ field: entry.field, before: entry.before, after: entry.after }));
};

const narrowSettings = (value) => narrow(value, SETTINGS_FIELDS);

function isWellFormedSettings(settings) {
  return Boolean(settings)
    && SETTING_RESPONSE_FIELDS
      .every((f) => Object.hasOwn(settings, f));
}

const narrowSettingsChanges = narrowChangeList(PATCH_FIELDS);
const narrowDoctorChanges = narrowChangeList(DOCTOR_FIELDS);
const narrowServiceChanges = narrowChangeList(SERVICE_FIELDS);
const narrowScheduleChanges = narrowChangeList(SCHEDULE_EXCEPTION_FIELDS);

// Shared verdict code → HTTP status mapping. Verdict codes returned by the
// SECURITY DEFINER RPCs are allowlisted here; anything unknown is a backend
// fault (503), never a leaked raw error.
const verdictStatus = (code) => {
  const fixed = {
    forbidden: 403,
    not_found: 404,
    invalid_body: 400,
    unknown_field: 400,
    empty_update: 400,
    unknown_query_parameter: 400,
    duplicate: 409,
    overlapping_window: 409,
    preview_required: 409,
    preview_not_found: 404,
    preview_used: 409,
    preview_expired: 409,
  };
  if (fixed[code]) return fixed[code];
  if (typeof code === 'string' && code.startsWith('invalid_')) return 422;
  return null;
};

// ---------------------------------------------------------------------------

function validateSettingsPatch(body) {
  const keys = Object.keys(body);
  if (keys.length === 0) throw new ApiError('empty_update', 400);
  if (keys.some((k) => !PATCH_FIELDS.includes(k))) throw new ApiError('unknown_field', 400);

  const patch = {};
  const requireText = (field, code, min, max) => {
    const raw = body[field];
    if (typeof raw !== 'string') throw new ApiError(code, 422);
    const value = raw.trim();
    if (value.length < min || value.length > max) throw new ApiError(code, 422);
    patch[field] = value;
  };

  if (Object.hasOwn(body, 'name')) requireText('name', 'invalid_name', 1, 200);
  if (Object.hasOwn(body, 'name_en')) requireText('name_en', 'invalid_name', 1, 200);
  if (Object.hasOwn(body, 'tagline')) requireText('tagline', 'invalid_tagline', 0, 500);
  if (Object.hasOwn(body, 'tagline_en')) requireText('tagline_en', 'invalid_tagline', 0, 500);
  if (Object.hasOwn(body, 'address')) requireText('address', 'invalid_address', 0, 500);
  if (Object.hasOwn(body, 'address_en')) requireText('address_en', 'invalid_address', 0, 500);
  if (Object.hasOwn(body, 'phone')) requireText('phone', 'invalid_phone', 5, 32);
  if (Object.hasOwn(body, 'whatsapp')) requireText('whatsapp', 'invalid_phone', 5, 32);
  if (Object.hasOwn(body, 'email')) {
    requireText('email', 'invalid_email', 1, 200);
    if (!EMAIL.test(patch.email)) throw new ApiError('invalid_email', 422);
  }

  if (Object.hasOwn(body, 'working_hours')) {
    const hours = body.working_hours;
    if (!Array.isArray(hours) || hours.length > 10) {
      throw new ApiError('invalid_working_hours', 422);
    }
    const trimmed = [];
    for (const entry of hours) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ApiError('invalid_working_hours', 422);
      }
      if (Object.keys(entry).length !== WORKING_HOUR_KEYS.length
          || WORKING_HOUR_KEYS.some((k) => !Object.hasOwn(entry, k))) {
        throw new ApiError('invalid_working_hours', 422);
      }
      const row = {};
      for (const key of WORKING_HOUR_KEYS) {
        if (typeof entry[key] !== 'string') throw new ApiError('invalid_working_hours', 422);
        const value = entry[key].trim();
        if (value.length < 1 || value.length > 200) {
          throw new ApiError('invalid_working_hours', 422);
        }
        row[key] = value;
      }
      trimmed.push(row);
    }
    patch.working_hours = trimmed;
  }

  for (const field of URL_FIELDS) {
    if (!Object.hasOwn(body, field)) continue;
    const raw = body[field];
    if (raw === null) {
      patch[field] = null;
      continue;
    }
    if (typeof raw !== 'string') throw new ApiError('invalid_url', 422);
    const value = raw.trim();
    if (!/^https?:\/\//i.test(value) || value.length > 500) {
      throw new ApiError('invalid_url', 422);
    }
    patch[field] = value;
  }

  if (Object.hasOwn(body, 'is_published')) {
    if (typeof body.is_published !== 'boolean') {
      throw new ApiError('invalid_is_published', 422);
    }
    patch.is_published = body.is_published;
  }
  if (Object.hasOwn(body, 'updated_at')) throw new ApiError('unknown_field', 400);

  const paymentFieldLimits = {
    payment_method_name: 100,
    payment_method_account: 200,
    payment_instructions_ar: 1000,
    payment_instructions_en: 1000,
  };
  if (Object.hasOwn(body, 'payment_method_name') && body.payment_method_name !== null
      && typeof body.payment_method_name !== 'string') {
    throw new ApiError('invalid_payment_method_name', 422);
  }
  if (Object.hasOwn(body, 'payment_method_account') && body.payment_method_account !== null
      && typeof body.payment_method_account !== 'string') {
    throw new ApiError('invalid_payment_method_account', 422);
  }
  for (const [field, max] of Object.entries(paymentFieldLimits)) {
    if (!Object.hasOwn(body, field)) continue;
    const raw = body[field];
    if (raw === null) {
      patch[field] = null;
      continue;
    }
    const errorCode = field.startsWith('payment_instructions_')
      ? 'invalid_payment_instructions' : `invalid_${field}`;
    if (typeof raw !== 'string') throw new ApiError(errorCode, 422);
    const value = raw.trim();
    if (value.length > max) throw new ApiError(errorCode, 422);
    patch[field] = value || null;
  }

  return patch;
}

// ---------------------------------------------------------------------------
// Doctor/service/schedule input validation (#69). The handler is the first
// line; every SECURITY DEFINER RPC re-runs the same rules, so the database
// keeps the final word even for direct PostgREST callers.
// ---------------------------------------------------------------------------

const isCalendarDate = (value) => {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
};

const requireSlug = (value) => {
  const raw = typeof value === 'string' ? value : '';
  if (!SLUG.test(raw) || raw.length > 120) throw new ApiError('invalid_slug', 422);
  return raw;
};

const requireUrl = (raw) => {
  if (raw === null) return null;
  if (typeof raw !== 'string') throw new ApiError('invalid_image_url', 422);
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value) || value.length > 500) {
    throw new ApiError('invalid_image_url', 422);
  }
  return value;
};

function validateDoctorPatch(body, isCreate) {
  const allowed = isCreate ? DOCTOR_CREATE_FIELDS : DOCTOR_PATCH_FIELDS;
  const keys = Object.keys(body);
  if (keys.length === 0) throw new ApiError('empty_update', 400);
  if (keys.some((k) => !allowed.includes(k))) throw new ApiError('unknown_field', 400);

  const patch = {};
  const text = (field, min, max) => {
    const raw = body[field];
    if (typeof raw !== 'string') throw new ApiError(`invalid_${field}`, 422);
    const value = raw.trim();
    if (value.length < min || value.length > max) throw new ApiError(`invalid_${field}`, 422);
    patch[field] = value;
  };

  if (isCreate) {
    text('slug', 1, 120);
    if (!SLUG.test(patch.slug)) throw new ApiError('invalid_slug', 422);
    ['name_ar', 'name_en', 'specialty_ar', 'specialty_en'].forEach((f) => text(f, 1, 200));
  }
  if (Object.hasOwn(body, 'name_ar')) text('name_ar', 1, 200);
  if (Object.hasOwn(body, 'name_en')) text('name_en', 1, 200);
  if (Object.hasOwn(body, 'specialty_ar')) text('specialty_ar', 1, 500);
  if (Object.hasOwn(body, 'specialty_en')) text('specialty_en', 1, 500);
  if (Object.hasOwn(body, 'bio_ar')) text('bio_ar', 0, 1000);
  if (Object.hasOwn(body, 'bio_en')) text('bio_en', 0, 1000);

  if (Object.hasOwn(body, 'years_experience')) {
    const raw = body.years_experience;
    if (raw !== null
        && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 80)) {
      throw new ApiError('invalid_years_experience', 422);
    }
    patch.years_experience = raw;
  }
  if (Object.hasOwn(body, 'image_url')) patch.image_url = requireUrl(body.image_url);
  if (Object.hasOwn(body, 'is_active')) {
    if (typeof body.is_active !== 'boolean') throw new ApiError('invalid_is_active', 422);
    patch.is_active = body.is_active;
  }
  return patch;
}

function validateServicePatch(body, isCreate) {
  const allowed = isCreate ? SERVICE_CREATE_FIELDS : SERVICE_PATCH_FIELDS;
  const keys = Object.keys(body);
  if (keys.length === 0) throw new ApiError('empty_update', 400);
  if (keys.some((k) => !allowed.includes(k))) throw new ApiError('unknown_field', 400);

  const patch = {};
  const text = (field, min, max) => {
    const raw = body[field];
    if (typeof raw !== 'string') throw new ApiError(`invalid_${field}`, 422);
    const value = raw.trim();
    if (value.length < min || value.length > max) throw new ApiError(`invalid_${field}`, 422);
    patch[field] = value;
  };
  const minutes = (field, min, max) => {
    const raw = body[field];
    // Explicit null keeps the service unbookable until staff configure it.
    if (raw !== null
        && (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)) {
      throw new ApiError(field === 'duration_minutes' ? 'invalid_duration' : 'invalid_buffer', 422);
    }
    patch[field] = raw;
  };

  if (isCreate) {
    text('slug', 1, 120);
    if (!SLUG.test(patch.slug)) throw new ApiError('invalid_slug', 422);
    ['name_ar', 'name_en'].forEach((f) => text(f, 1, 200));
  }
  if (Object.hasOwn(body, 'name_ar')) text('name_ar', 1, 200);
  if (Object.hasOwn(body, 'name_en')) text('name_en', 1, 200);
  if (Object.hasOwn(body, 'description_ar')) text('description_ar', 0, 2000);
  if (Object.hasOwn(body, 'description_en')) text('description_en', 0, 2000);
  if (Object.hasOwn(body, 'duration_minutes')) minutes('duration_minutes', 1, 1440);
  if (Object.hasOwn(body, 'buffer_minutes')) minutes('buffer_minutes', 0, 1440);
  if (Object.hasOwn(body, 'pain_level')) {
    const raw = body.pain_level;
    if (raw !== null
        && (typeof raw !== 'string' || !PAIN_LEVELS.includes(raw.trim()))) {
      throw new ApiError('invalid_pain_level', 422);
    }
    patch.pain_level = raw === null ? null : raw.trim();
  }
  if (Object.hasOwn(body, 'icon')) {
    const raw = body.icon;
    if (raw === null) patch.icon = null;
    else if (typeof raw !== 'string') throw new ApiError('invalid_icon', 422);
    else {
      const value = raw.trim();
      if (value.length < 1 || value.length > 200) throw new ApiError('invalid_icon', 422);
      patch.icon = value;
    }
  }
  if (Object.hasOwn(body, 'image_url')) patch.image_url = requireUrl(body.image_url);
  if (Object.hasOwn(body, 'is_active')) {
    if (typeof body.is_active !== 'boolean') throw new ApiError('invalid_is_active', 422);
    patch.is_active = body.is_active;
  }
  if (Object.hasOwn(body, 'price_egp')) {
    const raw = body.price_egp;
    if (raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0)) {
      throw new ApiError('invalid_price', 422);
    }
    patch.price_egp = raw;
  }
  if (Object.hasOwn(body, 'deposit_percentage')) {
    const raw = body.deposit_percentage;
    if (raw !== null
        && (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100
          || !/^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/.test(String(raw)))) {
      throw new ApiError('invalid_deposit_percentage', 422);
    }
    patch.deposit_percentage = raw;
  }
  return patch;
}

// Exactly {doctor, service, optional price_egp} — both valid slugs.
function validateDoctorServiceBody(body) {
  const allowed = ['doctor', 'service', 'price_egp'];
  const keys = Object.keys(body);
  if (!Object.hasOwn(body, 'doctor') || !Object.hasOwn(body, 'service') || keys.some((k) => !allowed.includes(k))) {
    throw new ApiError('invalid_body', 400);
  }
  let price = null;
  if (Object.hasOwn(body, 'price_egp') && body.price_egp !== null) {
    const n = Number(body.price_egp);
    if (!Number.isFinite(n) || n < 0) throw new ApiError('invalid_price', 422);
    price = n;
  }
  return { doctor: requireSlug(body.doctor), service: requireSlug(body.service), price_egp: price };
}

// Exactly {weekday, starts_at_local, ends_at_local}.
function validateWeeklyHoursBody(body) {
  const allowed = ['weekday', 'starts_at_local', 'ends_at_local'];
  const keys = Object.keys(body);
  if (keys.length !== allowed.length
      || keys.some((k) => !allowed.includes(k))) {
    throw new ApiError('unknown_field', 400);
  }
  const patch = {};
  const weekday = body.weekday;
  if (typeof weekday !== 'number' || !Number.isInteger(weekday)
      || weekday < 0 || weekday > WEEKDAYS_MAX) {
    throw new ApiError('invalid_weekday', 422);
  }
  patch.weekday = weekday;
  for (const field of ['starts_at_local', 'ends_at_local']) {
    const raw = body[field];
    if (typeof raw !== 'string' || !LOCAL_TIME.test(raw.trim())) {
      throw new ApiError('invalid_time', 422);
    }
    patch[field] = raw.trim();
  }
  if (patch.ends_at_local <= patch.starts_at_local) {
    throw new ApiError('invalid_window', 422);
  }
  return patch;
}

// Replacement (PUT) semantics for one doctor/day exception row.
function validateScheduleExceptionBody(body) {
  const allowed = ['kind', 'starts_at_local', 'ends_at_local', 'reason_ar', 'reason_en'];
  const keys = Object.keys(body);
  if (keys.some((k) => !allowed.includes(k))) throw new ApiError('unknown_field', 400);

  const patch = {};
  if (typeof body.kind !== 'string' || !['closed', 'hours'].includes(body.kind)) {
    throw new ApiError('invalid_kind', 422);
  }
  patch.kind = body.kind;

  for (const field of ['starts_at_local', 'ends_at_local']) {
    if (!Object.hasOwn(body, field)) continue;
    const raw = body[field];
    if (raw === null) { patch[field] = null; continue; }
    if (typeof raw !== 'string' || !LOCAL_TIME.test(raw.trim())) {
      throw new ApiError('invalid_time', 422);
    }
    patch[field] = raw.trim();
  }

  if (patch.kind === 'closed') {
    // A closure replaces the whole day: any window is refused.
    if (patch.starts_at_local || patch.ends_at_local) {
      throw new ApiError('invalid_window', 422);
    }
  } else {
    if (!patch.starts_at_local || !patch.ends_at_local) {
      throw new ApiError('invalid_time', 422);
    }
    if (patch.ends_at_local <= patch.starts_at_local) {
      throw new ApiError('invalid_window', 422);
    }
  }

  for (const field of ['reason_ar', 'reason_en']) {
    if (!Object.hasOwn(body, field)) continue;
    const raw = body[field];
    if (typeof raw !== 'string') throw new ApiError('invalid_reason', 422);
    const value = raw.trim();
    if (value.length > 500) throw new ApiError('invalid_reason', 422);
    patch[field] = value;
  }
  return patch;
}

function validateScheduleExceptionPreviewBody(body) {
  return validateScheduleExceptionBody(body);
}

function validateScheduleExceptionConfirmationBody(body) {
  if (Object.keys(body).some((key) => key !== 'preview_id')) {
    throw new ApiError('unknown_field', 400);
  }
  if (typeof body.preview_id !== 'string' || !UUID.test(body.preview_id)) {
    throw new ApiError('invalid_preview', 422);
  }
  return body.preview_id;
}

// ---------------------------------------------------------------------------

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_ANON_KEY;
  const audience = env.ADMIN_API_AUDIENCE;

  const rpc = async (name, body, token) => {
    let response;
    try {
      response = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: apiKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ApiError('backend_unavailable', 503);
    }
    if (response.status === 401) throw new ApiError('unauthorized', 401);
    if (response.status === 403) throw new ApiError('forbidden', 403);
    if (!response.ok) throw new ApiError('backend_unavailable', 503);
    try {
      return await response.json();
    } catch {
      throw new ApiError('backend_unavailable', 503);
    }
  };

  const requireToken = (req) => {
    const value = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+([A-Za-z0-9._~-]{20,4096})$/i.exec(value);
    if (!match) throw new ApiError('unauthorized', 401);
    return match[1];
  };

  const requireAudience = (req) => {
    const provided = req.headers.get(AUDIENCE_HEADER) ?? '';
    if (!audience || !provided || !timingSafeEqualStrings(provided, audience)) {
      throw new ApiError('invalid_admin_audience', 401);
    }
  };

  const readBody = async (req) => {
    const length = Number(req.headers.get('content-length') ?? 0);
    if (length > MAX_BODY) throw new ApiError('payload_too_large', 413);
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) {
      throw new ApiError('invalid_content_type', 415);
    }
    const reader = req.body?.getReader();
    if (!reader) throw new ApiError('invalid_json', 400);
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY) {
        await reader.cancel();
        throw new ApiError('payload_too_large', 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const raw = new TextDecoder().decode(bytes);
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ApiError('invalid_body', 400);
      }
      return parsed;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError('invalid_json', 400);
    }
  };

  const verdict = (result) => {
    if (result?.ok === true) return;
    const code = result?.code;
    const status = verdictStatus(code);
    throw new ApiError(status ? code : 'backend_unavailable', status ?? 503);
  };

  const requireIdDate = (rawDate) => {
    if (!ISO_DATE.test(rawDate) || !isCalendarDate(rawDate)) {
      throw new ApiError('invalid_date', 422);
    }
    return rawDate;
  };

  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!base || !apiKey || !audience) return fail('backend_not_configured', 503);

    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      const marker = '/v1/admin/';
      const markerIndex = path.lastIndexOf(marker);
      if (markerIndex < 0) return fail('not_found', 404);

      let segments;
      try {
        segments = path.slice(markerIndex + marker.length).split('/')
          .map((segment) => decodeURIComponent(segment));
      } catch {
        return fail('not_found', 404);
      }
      if (segments.some((s) => s === '')) return fail('not_found', 404);

      // Unknown admin routes are refused before the credential gates (the
      // same behavior as the #68 settings route), so malformed paths never
      // consume backend work.
      const [resource, ...rest] = segments;
      if (!['clinic-settings', 'doctors', 'services', 'doctor-services', 'schedule']
        .includes(resource)) {
        return fail('not_found', 404);
      }

      // Credential order mirrors the staff functions: bearer token first
      // (the staff identity), then the dedicated administrator audience.
      const token = requireToken(req);
      requireAudience(req);

      // --- clinic settings (issue #68) -------------------------------------
      if (resource === 'clinic-settings') {
        if (rest.length !== 0) return fail('not_found', 404);
        if (req.method === 'GET') {
          const [result, paymentResult] = await Promise.all([
            rpc('admin_get_clinic_settings', {}, token),
            rpc('admin_get_clinic_payment_settings', {}, token),
          ]);
          verdict(result);
          verdict(paymentResult);
          const settings = narrowSettings({ ...result.settings, ...paymentResult.settings });
          if (!isWellFormedSettings(settings)) throw new ApiError('backend_unavailable', 503);
          return send({ data: { settings } });
        }
        if (req.method === 'PATCH') {
          const patch = validateSettingsPatch(await readBody(req));
          const result = await rpc('admin_update_clinic_settings_with_payment', { p_patch: patch }, token);
          verdict(result);
          const settings = narrowSettings(result.settings);
          if (!isWellFormedSettings(settings)) throw new ApiError('backend_unavailable', 503);
          return send({ data: { settings, changes: narrowSettingsChanges(result.changes) } });
        }
        throw new ApiError('method_not_allowed', 405);
      }

      // --- doctors (issue #69) ---------------------------------------------
      if (resource === 'doctors') {
        if (rest.length === 0) {
          if (req.method === 'GET') {
            const result = await rpc('admin_list_doctors', {}, token);
            verdict(result);
            if (!Array.isArray(result.doctors)) throw new ApiError('backend_unavailable', 503);
            return send({ data: narrowList(result.doctors, DOCTOR_FIELDS) });
          }
          if (req.method === 'POST') {
            const patch = validateDoctorPatch(await readBody(req), true);
            const result = await rpc('admin_create_doctor', { p_patch: patch }, token);
            verdict(result);
            const doctor = narrow(result.doctor, DOCTOR_FIELDS);
            if (!isWellFormed(doctor, ['slug', 'name_ar', 'is_active'])) {
              throw new ApiError('backend_unavailable', 503);
            }
            return send({ data: { doctor, changes: narrowDoctorChanges(result.changes) } }, 201);
          }
          throw new ApiError('method_not_allowed', 405);
        }
        if (rest.length === 1) {
          const slug = requireSlug(rest[0]);
          if (req.method === 'PATCH') {
            const patch = validateDoctorPatch(await readBody(req), false);
            const result = await rpc('admin_update_doctor', { p_doctor: slug, p_patch: patch }, token);
            verdict(result);
            const doctor = narrow(result.doctor, DOCTOR_FIELDS);
            if (!isWellFormed(doctor, ['slug', 'name_ar', 'is_active'])) {
              throw new ApiError('backend_unavailable', 503);
            }
            return send({ data: { doctor, changes: narrowDoctorChanges(result.changes) } });
          }
          throw new ApiError('method_not_allowed', 405);
        }
        return fail('not_found', 404);
      }

      // --- services (issue #69) --------------------------------------------
      if (resource === 'services') {
        if (rest.length === 0) {
          if (req.method === 'GET') {
            const result = await rpc('admin_list_services', {}, token);
            verdict(result);
            if (!Array.isArray(result.services)) throw new ApiError('backend_unavailable', 503);
            return send({ data: narrowList(result.services, SERVICE_FIELDS) });
          }
          if (req.method === 'POST') {
            const patch = validateServicePatch(await readBody(req), true);
            const result = await rpc('admin_create_service_with_deposit', { p_patch: patch }, token);
            verdict(result);
            const service = narrow(result.service, SERVICE_FIELDS);
            if (!isWellFormed(service, ['slug', 'name_ar', 'is_active', 'deposit_percentage'])) {
              throw new ApiError('backend_unavailable', 503);
            }
            return send({ data: { service, changes: narrowServiceChanges(result.changes) } }, 201);
          }
          throw new ApiError('method_not_allowed', 405);
        }
        if (rest.length === 1) {
          const slug = requireSlug(rest[0]);
          if (req.method === 'PATCH') {
            const patch = validateServicePatch(await readBody(req), false);
            const result = await rpc('admin_update_service_with_deposit', { p_service: slug, p_patch: patch }, token);
            verdict(result);
            const service = narrow(result.service, SERVICE_FIELDS);
            if (!isWellFormed(service, ['slug', 'name_ar', 'is_active', 'deposit_percentage'])) {
              throw new ApiError('backend_unavailable', 503);
            }
            return send({ data: { service, changes: narrowServiceChanges(result.changes) } });
          }
          throw new ApiError('method_not_allowed', 405);
        }
        return fail('not_found', 404);
      }

      // --- doctor-service eligibility (issue #69) --------------------------
      if (resource === 'doctor-services') {
        if (rest.length === 0) {
          if (req.method === 'GET') {
            for (const name of url.searchParams.keys()) {
              if (name !== 'doctor') throw new ApiError('unknown_query_parameter', 400);
            }
            const rawDoctor = url.searchParams.get('doctor');
            if (!rawDoctor) throw new ApiError('invalid_input', 400);
            const doctor = requireSlug(rawDoctor);
            const result = await rpc('admin_list_doctor_services', { p_doctor: doctor }, token);
            verdict(result);
            if (!Array.isArray(result.eligibility)) throw new ApiError('backend_unavailable', 503);
            return send({
              data: {
                doctor,
                eligibility: narrowList(result.eligibility, DOCTOR_SERVICE_FIELDS),
              },
            });
          }
          if (req.method === 'POST') {
            const body = validateDoctorServiceBody(await readBody(req));
            const rpcArgs = { p_doctor: body.doctor, p_service: body.service };
            if (body.price_egp !== null) rpcArgs.p_price_egp = body.price_egp;
            const result = await rpc('admin_add_doctor_service', rpcArgs, token);
            verdict(result);
            return send({ data: { doctor: body.doctor, service: body.service } }, 201);
          }
          throw new ApiError('method_not_allowed', 405);
        }
        if (rest.length === 2) {
          const doctor = requireSlug(rest[0]);
          const service = requireSlug(rest[1]);
          if (req.method === 'DELETE') {
            const result = await rpc('admin_delete_doctor_service',
              { p_doctor: doctor, p_service: service }, token);
            verdict(result);
            return send({ data: { doctor, service, deleted: result.deleted === true } });
          }
          if (req.method === 'PATCH') {
            const raw = await readBody(req);
            const keys = Object.keys(raw);
            if (keys.length === 0 || keys.some((k) => k !== 'price_egp')) {
              throw new ApiError('unknown_field', 400);
            }
            if (raw.price_egp !== null && (typeof raw.price_egp !== 'number' || !Number.isFinite(raw.price_egp) || raw.price_egp < 0)) {
              throw new ApiError('invalid_price', 422);
            }
            const result = await rpc('admin_update_doctor_service', {
              p_doctor: doctor,
              p_service: service,
              p_patch: { price_egp: raw.price_egp },
            }, token);
            verdict(result);
            return send({
              data: {
                doctor,
                service,
                row: narrow(result.row, DOCTOR_SERVICE_FIELDS),
                changes: result.changes ?? [],
              },
            });
          }
          throw new ApiError('method_not_allowed', 405);
        }
        throw new ApiError('method_not_allowed', 405);
      }

      // --- doctor schedule: recurring weekly hours + date exceptions (#69) --
      if (resource === 'schedule') {
        if (rest.length === 0) return fail('not_found', 404);
        const [doctorRaw, kind, ...leaf] = rest;
        const doctor = requireSlug(doctorRaw);

        if (kind === 'weekly-hours') {
          if (leaf.length === 0) {
            if (req.method === 'GET') {
              const result = await rpc('admin_list_weekly_hours', { p_doctor: doctor }, token);
              verdict(result);
              if (!Array.isArray(result.weekly_hours)) throw new ApiError('backend_unavailable', 503);
              return send({ data: { doctor, weekly_hours: narrowList(result.weekly_hours, WEEKLY_HOUR_FIELDS) } });
            }
            if (req.method === 'POST') {
              const patch = validateWeeklyHoursBody(await readBody(req));
              const result = await rpc('admin_add_weekly_hours', { p_doctor: doctor, p_patch: patch }, token);
              verdict(result);
              return send({ data: { doctor, weekly_hours: narrowList(result.weekly_hours, WEEKLY_HOUR_FIELDS) } }, 201);
            }
            throw new ApiError('method_not_allowed', 405);
          }
          if (leaf.length === 1 && req.method === 'DELETE') {
            if (!UUID.test(leaf[0])) throw new ApiError('invalid_id', 422);
            const result = await rpc('admin_delete_weekly_hours', { p_doctor: doctor, p_id: leaf[0] }, token);
            verdict(result);
            return send({ data: { doctor } });
          }
          throw new ApiError('method_not_allowed', 405);
        }

        if (kind === 'exceptions') {
          if (leaf.length === 0) {
            if (req.method === 'GET') {
              const result = await rpc('admin_list_schedule_exceptions', { p_doctor: doctor }, token);
              verdict(result);
              if (!Array.isArray(result.exceptions)) throw new ApiError('backend_unavailable', 503);
              return send({ data: { doctor, exceptions: narrowList(result.exceptions, SCHEDULE_EXCEPTION_FIELDS) } });
            }
            throw new ApiError('method_not_allowed', 405);
          }
          if (leaf.length === 1) {
            const date = requireIdDate(leaf[0]);
            if (req.method === 'PUT') {
              const patch = validateScheduleExceptionPreviewBody(await readBody(req));
              const result = await rpc('admin_prepare_schedule_exception',
                { p_doctor: doctor, p_date: date, p_patch: patch }, token);
              verdict(result);
              if (typeof result.preview_id !== 'string' || !UUID.test(result.preview_id)
                  || !Array.isArray(result.affected)) {
                throw new ApiError('backend_unavailable', 503);
              }
              return send({ data: {
                preview: { id: result.preview_id, expires_at: result.expires_at },
                exception: { doctor, exception_date: date, ...patch },
                affected: result.affected,
              } });
            }
            if (req.method === 'DELETE') {
              const result = await rpc('admin_delete_schedule_exception',
                { p_doctor: doctor, p_date: date }, token);
              verdict(result);
              return send({ data: { doctor, exception_date: date } });
            }
            throw new ApiError('method_not_allowed', 405);
          }
          if (leaf.length === 2 && leaf[1] === 'confirm' && req.method === 'POST') {
            const previewId = validateScheduleExceptionConfirmationBody(await readBody(req));
            const result = await rpc('admin_confirm_schedule_exception',
              { p_doctor: doctor, p_date: requireIdDate(leaf[0]), p_preview_id: previewId }, token);
            if (result?.code === 'stale_preview') {
              return send({ error: { code: 'stale_preview' }, data: {
                preview: { id: result.preview_id, expires_at: result.expires_at },
                affected: Array.isArray(result.affected) ? result.affected : [],
              } }, 409);
            }
            verdict(result);
            const exception = narrow(result.exception, SCHEDULE_EXCEPTION_FIELDS);
            if (!isWellFormed(exception, ['id', 'exception_date', 'kind'])
                || !Number.isInteger(result.affected_count)) {
              throw new ApiError('backend_unavailable', 503);
            }
            return send({ data: { exception, affected_count: result.affected_count } });
          }
        }
        return fail('not_found', 404);
      }

      return fail('not_found', 404);
    } catch (error) {
      if (error instanceof ApiError) return fail(error.code, error.status);
      return fail('internal_error', 500);
    }
  };
}
