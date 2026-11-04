// Administrator-only clinic settings API (issue #68). Two independent
// credentials gate every route:
//   1. The dedicated administrator audience credential (#63): an Edge Function
//      secret `ADMIN_API_AUDIENCE` configured server-side only, presented in
//      the `x-admin-audience` header — a boundary patient, receptionist, and
//      anonymous callers never hold (mirrors the notification-delivery worker
//      token pattern).
//   2. The caller's Supabase access token, forwarded to the gated RPCs with
//      the anon key; the SECURITY DEFINER RPCs re-verify the staff identity
//      server-side (active staff, administrator role), so a compromised
//      audience credential alone is still denied. Patient tokens, receptionist
//      tokens, missing/invalid tokens, and inactive staff are refused here;
//      the service-role key is never used, returned, or logged.
//
// Responses are field-allowlisted (`narrowSettings`); nothing else — tokens,
// audit internals, or unknown columns — ever crosses the boundary, and no
// request payload is logged.

const MAX_BODY = 8192;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;
const AUDIENCE_HEADER = 'x-admin-audience';

// Exactly the supported settings fields an administrator may change.
const PATCH_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'working_hours', 'map_embed_url',
  'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
  'is_published',
];

const URL_FIELDS = [
  'map_embed_url', 'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
];

const WORKING_HOUR_KEYS = ['day', 'dayEn', 'time', 'timeEn'];

// Exactly the fields the settings read/update responses may contain.
const SETTINGS_FIELDS = [...PATCH_FIELDS, 'updated_at'];

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, PATCH, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-admin-audience',
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

const VERDICT_STATUSES = {
  forbidden: 403,
  not_found: 404,
  invalid_body: 400,
  unknown_field: 400,
  empty_update: 400,
  invalid_name: 422,
  invalid_tagline: 422,
  invalid_address: 422,
  invalid_phone: 422,
  invalid_email: 422,
  invalid_working_hours: 422,
  invalid_url: 422,
  invalid_is_published: 422,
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

function narrowSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    SETTINGS_FIELDS.filter((f) => Object.hasOwn(value, f)).map((f) => [f, value[f]])
  );
}

// Fail closed on a malformed snapshot: the singleton read/update RPCs always
// produce at least these allowlisted fields, so an answer without them is a
// backend fault that must surface as an opaque server error — never as an
// empty- or junk-shaped settings payload.
function isWellFormedSettings(settings) {
  return Boolean(settings)
    && ['name', 'is_published', 'updated_at'].every((f) => Object.hasOwn(settings, f));
}

// Defense in depth: only allowlisted change records pass, whatever the
// database allowed into its result.
function narrowChanges(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      && typeof entry.field === 'string'
      && PATCH_FIELDS.includes(entry.field)
      && Object.hasOwn(entry, 'before') && Object.hasOwn(entry, 'after'))
    .map((entry) => ({ field: entry.field, before: entry.before, after: entry.after }));
}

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

  return patch;
}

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
    const status = VERDICT_STATUSES[code];
    throw new ApiError(status ? code : 'backend_unavailable', status ?? 503);
  };

  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!base || !apiKey || !audience) return fail('backend_not_configured', 503);

    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      if (!path.endsWith('/v1/admin/clinic-settings')) return fail('not_found', 404);

      // Credential order mirrors the staff functions: bearer token first
      // (the staff identity), then the dedicated administrator audience.
      const token = requireToken(req);
      requireAudience(req);

      if (req.method === 'GET') {
        const result = await rpc('admin_get_clinic_settings', {}, token);
        verdict(result);
        const settings = narrowSettings(result.settings);
        if (!isWellFormedSettings(settings)) throw new ApiError('backend_unavailable', 503);
        return send({ data: { settings } });
      }

      if (req.method === 'PATCH') {
        const patch = validateSettingsPatch(await readBody(req));
        const result = await rpc('admin_update_clinic_settings', { p_patch: patch }, token);
        verdict(result);
        const settings = narrowSettings(result.settings);
        if (!isWellFormedSettings(settings)) throw new ApiError('backend_unavailable', 503);
        return send({ data: { settings, changes: narrowChanges(result.changes) } });
      }

      throw new ApiError('method_not_allowed', 405);
    } catch (error) {
      if (error instanceof ApiError) return fail(error.code, error.status);
      return fail('internal_error', 500);
    }
  };
}
