// Staff-only patient-record API (issue #66). Every database call uses the
// caller's access token with the anon API key, leaving is_staff()/RLS as the
// authorization authority. Never use the service-role key in this function.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^(?:[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)(?:\.(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?))+$/i;
const isPlausiblePhone = (phone) => {
  if (typeof phone !== 'string' || !/^\+?[0-9][0-9\s().-]*$/.test(phone.trim())) return false;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 && !/^([0-9])\1+$/.test(digits);
};
const FIELDS = ['id', 'patient_code', 'full_name', 'phone', 'email', 'date_of_birth', 'gender', 'created_at', 'updated_at'];
const MAX_BODY = 8192;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type',
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

class ApiError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }
const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: CORS });
const fail = (code, status) => send({ error: { code } }, status);

function narrowPatient(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(FIELDS.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));
}

function parseLimit(value) {
  if (value === null) return 20;
  if (!/^\d{1,3}$/.test(value)) throw new ApiError('invalid_pagination', 400);
  const parsed = Number(value);
  if (parsed < 1 || parsed > 50) throw new ApiError('invalid_pagination', 400);
  return parsed;
}

function parseOffset(value) {
  if (value === null) return 0;
  if (!/^\d{1,5}$/.test(value)) throw new ApiError('invalid_pagination', 400);
  const parsed = Number(value);
  if (parsed > 10000) throw new ApiError('invalid_pagination', 400);
  return parsed;
}

function validateProfile(input, partial = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError('invalid_body', 400);
  const allowed = ['full_name', 'phone', 'email', 'date_of_birth', 'gender'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new ApiError('unknown_field', 400);
  if (partial && Object.keys(input).length === 0) throw new ApiError('empty_update', 400);
  const result = {};
  if (!partial || Object.hasOwn(input, 'full_name')) {
    if (typeof input.full_name !== 'string' || input.full_name.trim().length < 2 || input.full_name.trim().length > 200) throw new ApiError('invalid_name', 422);
    result.full_name = input.full_name.trim();
  }
  if (!partial || Object.hasOwn(input, 'phone')) {
    if (typeof input.phone !== 'string' || input.phone.trim().length > 32 || !isPlausiblePhone(input.phone)) throw new ApiError('invalid_phone', 422);
    result.phone = input.phone.trim();
  }
  if (Object.hasOwn(input, 'email')) {
    if (input.email !== null && input.email !== '' && (typeof input.email !== 'string' || input.email.length > 200 || !EMAIL.test(input.email.trim()))) throw new ApiError('invalid_email', 422);
    result.email = input.email === null ? null : input.email.trim();
  } else if (!partial) result.email = null;
  if (Object.hasOwn(input, 'date_of_birth')) {
    const value = input.date_of_birth;
    if (value !== null && (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)) throw new ApiError('invalid_date_of_birth', 422);
    result.date_of_birth = value;
  }
  if (Object.hasOwn(input, 'gender')) {
    if (input.gender !== null && !['male', 'female', 'other'].includes(input.gender)) throw new ApiError('invalid_gender', 422);
    result.gender = input.gender;
  }
  return result;
}

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_ANON_KEY;

  const rpc = async (name, body, token) => {
    let response;
    try {
      response = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: apiKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch { throw new ApiError('backend_unavailable', 503); }
    if (response.status === 401) throw new ApiError('unauthorized', 401);
    if (response.status === 403) throw new ApiError('forbidden', 403);
    if (!response.ok) throw new ApiError('backend_unavailable', 503);
    try { return await response.json(); } catch { throw new ApiError('backend_unavailable', 503); }
  };

  const requireToken = (req) => {
    const value = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+([A-Za-z0-9._~-]{20,4096})$/i.exec(value);
    if (!match) throw new ApiError('unauthorized', 401);
    return match[1];
  };

  const readBody = async (req) => {
    const length = Number(req.headers.get('content-length') ?? 0);
    if (length > MAX_BODY) throw new ApiError('payload_too_large', 413);
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) throw new ApiError('invalid_content_type', 415);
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
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const raw = new TextDecoder().decode(bytes);
    try { return JSON.parse(raw); } catch { throw new ApiError('invalid_json', 400); }
  };

  const verdict = (result) => {
    if (result?.ok === true) return;
    const code = result?.code;
    const statuses = { forbidden: 403, not_found: 404, invalid_query: 400, invalid_contact: 400, invalid_name: 422, invalid_phone: 422, invalid_email: 422, invalid_dob: 422, invalid_gender: 422, duplicate_contact: 409, existing_match: 409 };
    const publicCode = code === 'invalid_dob' ? 'invalid_date_of_birth' : code;
    throw new ApiError(statuses[code] ? publicCode : 'backend_unavailable', statuses[code] ?? 503);
  };

  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!base || !apiKey) return fail('backend_not_configured', 503);
    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      if (!path.endsWith('/v1/staff/patients') && !path.match(/\/v1\/staff\/patients\/[^/]+$/)) return fail('not_found', 404);
      const token = requireToken(req);

      if (path.endsWith('/v1/staff/patients/contact-matches')) {
        if (req.method !== 'GET') throw new ApiError('method_not_allowed', 405);
        if ([...url.searchParams.keys()].some((key) => !['phone', 'email', 'exclude_patient_id'].includes(key))) throw new ApiError('unknown_query_parameter', 400);
        const rawPhone = url.searchParams.get('phone');
        const phone = rawPhone?.trim() || null;
        const rawEmail = url.searchParams.get('email');
        const email = rawEmail?.trim() || null;
        const excludeId = url.searchParams.get('exclude_patient_id');
        if (!phone && !email) throw new ApiError('invalid_contact', 400);
        if (phone && !isPlausiblePhone(phone)) throw new ApiError('invalid_phone', 422);
        if (email && (email.length > 200 || !EMAIL.test(email))) throw new ApiError('invalid_email', 422);
        if (excludeId && !UUID.test(excludeId)) throw new ApiError('not_found', 404);
        const result = await rpc('staff_find_patient_contact_matches', {
          p_phone: phone,
          p_email: email,
          p_exclude_patient_id: excludeId,
        }, token);
        verdict(result);
        return send({ data: { matches: (result.matches ?? []).map(narrowPatient).filter(Boolean) } });
      }

      if (path.endsWith('/v1/staff/patients')) {
        if (req.method === 'GET') {
          const query = url.searchParams.get('query') ?? '';
          if (query.trim().length < 2 || query.length > 100) throw new ApiError('invalid_query', 400);
          if ([...url.searchParams.keys()].some((key) => !['query', 'limit', 'offset'].includes(key))) throw new ApiError('unknown_query_parameter', 400);
          const result = await rpc('staff_search_patient_records', { p_query: query.trim(), p_limit: parseLimit(url.searchParams.get('limit')), p_offset: parseOffset(url.searchParams.get('offset')) }, token);
          verdict(result);
          return send({ data: { items: (result.items ?? []).map(narrowPatient).filter(Boolean), total: result.total, limit: result.limit, offset: result.offset } });
        }
        if (req.method === 'POST') {
          const profile = validateProfile(await readBody(req));
          const result = await rpc('staff_create_patient_profile', {
            p_full_name: profile.full_name,
            p_phone: profile.phone,
            p_email: profile.email,
            p_date_of_birth: profile.date_of_birth ?? null,
            p_gender: profile.gender ?? null,
          }, token);
          if (result?.ok !== true && ['duplicate_contact', 'existing_match'].includes(result?.code)) {
            const matches = result.matches ?? (result.record ? [result.record] : []);
            return send({ error: { code: 'duplicate_contact', matches: matches.map(narrowPatient).filter(Boolean) } }, 409);
          }
          verdict(result);
          return send({ data: { patient: narrowPatient(result.record) } }, 201);
        }
        throw new ApiError('method_not_allowed', 405);
      }

      const patientId = path.slice(path.lastIndexOf('/') + 1);
      if (!UUID.test(patientId)) throw new ApiError('not_found', 404);
      if (req.method === 'GET') {
        const result = await rpc('staff_get_patient_record', { p_patient_id: patientId }, token);
        verdict(result);
        return send({ data: { patient: narrowPatient(result.patient) } });
      }
      if (req.method === 'PATCH') {
        const changes = validateProfile(await readBody(req), true);
        const current = await rpc('staff_get_patient_record', { p_patient_id: patientId }, token);
        verdict(current);
        const patient = { ...current.patient, ...changes };
        const updated = await rpc('update_patient_profile', {
          p_patient_id: patientId,
          p_full_name: patient.full_name,
          p_phone: patient.phone,
          p_email: patient.email,
          p_date_of_birth: patient.date_of_birth,
          p_gender: patient.gender,
        }, token);
        if (updated?.ok !== true && updated?.code === 'duplicate_contact') {
          return send({ error: { code: 'duplicate_contact', matches: (updated.matches ?? []).map(narrowPatient).filter(Boolean) } }, 409);
        }
        verdict(updated);
        const refreshed = await rpc('staff_get_patient_record', { p_patient_id: patientId }, token);
        verdict(refreshed);
        return send({ data: { patient: narrowPatient(refreshed.patient) } });
      }
      throw new ApiError('method_not_allowed', 405);
    } catch (error) {
      if (error instanceof ApiError) return fail(error.code, error.status);
      return fail('internal_error', 500);
    }
  };
}
