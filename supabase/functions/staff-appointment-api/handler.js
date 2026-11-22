// Staff-only appointment management API (issue #67). Every database call uses the
// caller's access token with the anon API key, leaving is_staff()/RLS as the
// authorization authority. Never use the service-role key in this function.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^(?:[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)(?:\.(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?))+$/i;
const isPlausiblePhone = (phone) => {
  if (typeof phone !== 'string' || !/^\+?[0-9][0-9\s().-]*$/.test(phone.trim())) return false;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 && !/^([0-9])\1+$/.test(digits);
};
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY = 8192;

const APPOINTMENT_FIELDS = [
  'id', 'booking_reference', 'patient_code', 'patient_record_id',
  'doctor', 'doctor_l10n', 'service', 'service_l10n', 'services',
  'status', 'full_name', 'phone', 'email', 'notes',
  'appointment_date', 'appointment_time', 'starts_at', 'ends_at',
  'duration_minutes', 'buffer_minutes', 'needs_reconciliation', 'created_at',
  // Issue #86: the immutable booking-time visit total. Per-service snapshots
  // ride inside the passthrough `services` rows (`price_egp`, already on the
  // roster RPC payload). Legacy unpriced visits keep the explicit null — the
  // gateway never re-quotes current catalog prices for history.
  'total_price_egp',
];

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, idempotency-key',
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

const VERDICT_STATUSES = {
  forbidden: 403,
  not_found: 404,
  patient_not_found: 404,
  conflict: 409,
  patient_selection_required: 409,
  invalid_status: 422,
  misaligned: 400,
  too_soon: 422,
  out_of_range: 422,
  closed: 422,
  outside_hours: 422,
  not_published: 422,
  not_configured: 422,
  not_offered: 422,
  duplicate_service: 422,
  no_duration: 422,
  unavailable: 422,
  invalid_name: 422,
  invalid_phone: 422,
  invalid_email: 422,
  price_changed: 409,
  idempotency_key_reuse: 409,
  invalid_idempotency_key: 400,
  invalid_price_quote: 400,
  price_confirmation_required: 400,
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

function narrowAppointment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    APPOINTMENT_FIELDS.filter((f) => Object.hasOwn(value, f)).map((f) => [f, value[f]])
  );
}

function parseLimit(value) {
  if (value === null || value === undefined) return 20;
  if (!/^\d{1,3}$/.test(value)) throw new ApiError('invalid_pagination', 400);
  const parsed = Number(value);
  if (parsed < 1 || parsed > 100) throw new ApiError('invalid_pagination', 400);
  return parsed;
}

function parseOffset(value) {
  if (value === null || value === undefined) return 0;
  if (!/^\d{1,5}$/.test(value)) throw new ApiError('invalid_pagination', 400);
  const parsed = Number(value);
  if (parsed > 10000) throw new ApiError('invalid_pagination', 400);
  return parsed;
}

function validateDate(value, fieldName) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !DATE.test(value)) throw new ApiError('invalid_date', 400);
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new ApiError('invalid_date', 400);
  }
  return value;
}

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const waitUntil = deps.waitUntil ?? ((promise) => { void promise; });
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_ANON_KEY;

  const dispatchWebhook = (appointmentId, token, deliveryType = 'booking') => {
    const delivery = Promise.resolve()
      .then(() => fetchImpl(`${base}/functions/v1/appointment-webhook`, {
        method: 'POST',
        headers: {
          apikey: apiKey,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(deliveryType === 'changes'
          ? { appointmentId, delivery: 'changes' }
          : { appointmentId }),
        signal: AbortSignal.timeout(5000),
      }))
      .then(() => undefined, () => undefined);
    try {
      waitUntil(delivery);
    } catch {
      // Notification delivery never changes an already-confirmed appointment.
    }
  };

  const dispatchBookingWebhook = (appointmentId, token) => dispatchWebhook(appointmentId, token);
  const dispatchAppointmentChangeWebhook = (appointmentId, token) => dispatchWebhook(appointmentId, token, 'changes');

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
    if (!base || !apiKey) return fail('backend_not_configured', 503);

    try {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, '');
      const marker = '/v1/staff/appointments';
      const markerIndex = path.indexOf(marker);
      if (markerIndex < 0) return fail('not_found', 404);
      const sub = path.slice(markerIndex + marker.length);

      const token = requireToken(req);

      // 1. Roster query and Appointment Creation at /v1/staff/appointments
      if (sub === '') {
        if (req.method === 'GET') {
          const allowedParams = ['date_from', 'date_to', 'all_dates', 'doctor', 'status', 'query', 'sort', 'limit', 'offset'];
          if ([...url.searchParams.keys()].some((key) => !allowedParams.includes(key))) {
            throw new ApiError('unknown_query_parameter', 400);
          }

          const dateFrom = validateDate(url.searchParams.get('date_from'), 'date_from');
          const dateTo = validateDate(url.searchParams.get('date_to'), 'date_to');

          const allDatesParam = url.searchParams.get('all_dates');
          if (allDatesParam !== null && allDatesParam !== 'true' && allDatesParam !== 'false') {
            throw new ApiError('invalid_query_parameter', 400);
          }
          const allDates = allDatesParam === 'true';

          const doctor = url.searchParams.get('doctor')?.trim() || null;
          if (doctor && doctor.length > 100) throw new ApiError('invalid_query_parameter', 400);

          const status = url.searchParams.get('status')?.trim() || null;
          if (status && !['all', 'pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'].includes(status)) {
            throw new ApiError('invalid_status', 400);
          }

          const query = url.searchParams.get('query')?.trim() || null;
          if (query && query.length > 100) throw new ApiError('invalid_query', 400);

          const sort = url.searchParams.get('sort')?.trim() || 'newest';
          if (!['newest', 'oldest'].includes(sort)) throw new ApiError('invalid_sort', 400);

          const limit = parseLimit(url.searchParams.get('limit'));
          const offset = parseOffset(url.searchParams.get('offset'));

          const result = await rpc('staff_appointment_roster', {
            p_date_from: dateFrom,
            p_date_to: dateTo,
            p_doctor: doctor,
            p_status: (status && status !== 'all') ? status : null,
            p_query: query,
            p_sort: sort,
            p_limit: limit,
            p_offset: offset,
            p_all_dates: allDates,
          }, token);
          verdict(result);

          return send({
            data: {
              items: (result.rows ?? []).map(narrowAppointment).filter(Boolean),
              total: typeof result.total === 'number' ? result.total : Number(result.total ?? 0),
              limit,
              offset,
            },
          });
        }

        if (req.method === 'POST') {
          const body = await readBody(req);
          const allowed = ['patient_id', 'patient_record_id', 'doctor', 'services', 'service', 'start', 'full_name', 'phone', 'email', 'quote_confirmed', 'expected_total_price_egp'];
          if (Object.keys(body).some((k) => !allowed.includes(k))) throw new ApiError('unknown_field', 400);

          const hasQuote = Object.hasOwn(body, 'quote_confirmed') || Object.hasOwn(body, 'expected_total_price_egp');
          let idempotencyKey = null;
          if (hasQuote) {
            if (body.quote_confirmed !== true
                || !Object.hasOwn(body, 'expected_total_price_egp')
                || (body.expected_total_price_egp !== null
                  && (typeof body.expected_total_price_egp !== 'number'
                    || !Number.isFinite(body.expected_total_price_egp)
                    || body.expected_total_price_egp < 0))) {
              throw new ApiError('invalid_price_quote', 400);
            }
            idempotencyKey = req.headers.get('idempotency-key')?.trim() ?? '';
            if (idempotencyKey.length < 16 || idempotencyKey.length > 200
                || !/^[A-Za-z0-9._~-]+$/.test(idempotencyKey)) {
              throw new ApiError('invalid_idempotency_key', 400);
            }
          }

          const patientId = body.patient_id ?? body.patient_record_id;
          if (!patientId || typeof patientId !== 'string' || !UUID.test(patientId)) {
            throw new ApiError('invalid_patient_id', 422);
          }

          if (!body.doctor || typeof body.doctor !== 'string' || !body.doctor.trim() || body.doctor.trim().length > 100) {
            throw new ApiError('invalid_doctor', 422);
          }

          let services;
          if (body.services !== undefined) {
            if (!Array.isArray(body.services) || body.services.length === 0 || body.services.length > 10
                || body.services.some((s) => typeof s !== 'string' || !s.trim() || s.trim().length > 100)) {
              throw new ApiError('invalid_services', 422);
            }
            services = body.services.map((s) => s.trim());
          } else if (body.service !== undefined) {
            if (typeof body.service !== 'string' || !body.service.trim() || body.service.trim().length > 100) {
              throw new ApiError('invalid_services', 422);
            }
            services = [body.service.trim()];
          } else {
            throw new ApiError('invalid_services', 422);
          }

          if (!body.start || typeof body.start !== 'string' || !INSTANT.test(body.start) || Number.isNaN(Date.parse(body.start))) {
            throw new ApiError('invalid_start', 422);
          }

          let fullName = null;
          if (body.full_name !== undefined && body.full_name !== null) {
            if (typeof body.full_name !== 'string' || body.full_name.trim().length < 2 || body.full_name.trim().length > 200) {
              throw new ApiError('invalid_name', 422);
            }
            fullName = body.full_name.trim();
          }

          let phone = null;
          if (body.phone !== undefined && body.phone !== null) {
            if (typeof body.phone !== 'string' || body.phone.trim().length > 32 || !isPlausiblePhone(body.phone)) {
              throw new ApiError('invalid_phone', 422);
            }
            phone = body.phone.trim();
          }

          let email = null;
          if (body.email !== undefined && body.email !== null) {
            if (typeof body.email !== 'string' || body.email.trim().length > 200 || !EMAIL.test(body.email.trim())) {
              throw new ApiError('invalid_email', 422);
            }
            email = body.email.trim();
          }

          const result = await rpc(hasQuote ? 'staff_create_appointment_with_quote' : 'staff_create_appointment', hasQuote ? {
            p_idempotency_key: idempotencyKey,
            p_doctor: body.doctor.trim(),
            p_services: services,
            p_start: body.start,
            p_patient_record_id: patientId,
            p_expected_total_price_egp: body.expected_total_price_egp,
            p_quote_confirmed: true,
          } : {
            p_doctor: body.doctor.trim(),
            p_services: services,
            p_start: body.start,
            p_patient_record_id: patientId,
            p_full_name: fullName,
            p_phone: phone,
            p_email: email,
          }, token);
          if (result?.ok !== true && result?.code === 'price_changed') {
            return send({ error: { code: 'price_changed', quote: result.quote ?? null } }, 409);
          }
          verdict(result);
          if (result.replayed !== true) dispatchBookingWebhook(result.id, token);

          return send({
            data: {
              appointment: {
                id: result.id,
                booking_reference: result.booking_reference,
                ...(Object.hasOwn(result, 'total_price_egp') ? { total_price_egp: result.total_price_egp } : {}),
              },
              ...(result.replayed === true ? { replayed: true } : {}),
            },
          }, 201);
        }

        throw new ApiError('method_not_allowed', 405);
      }

      // 2. Dedicated reschedule action: POST /v1/staff/appointments/:appointmentId/reschedule
      const rescheduleMatch = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/reschedule$/i.exec(sub);
      if (rescheduleMatch) {
        if (req.method !== 'POST') throw new ApiError('method_not_allowed', 405);
        const appointmentId = rescheduleMatch[1];
        const body = await readBody(req);
        if (Object.keys(body).some((k) => k !== 'start')) throw new ApiError('unknown_field', 400);
        if (!body.start || typeof body.start !== 'string' || !INSTANT.test(body.start) || Number.isNaN(Date.parse(body.start))) {
          throw new ApiError('invalid_start', 422);
        }

        const resched = await rpc('staff_reschedule', { p_id: appointmentId, p_start: body.start }, token);
        verdict(resched);
        dispatchAppointmentChangeWebhook(appointmentId, token);

        return send({
          data: {
            appointment: { id: appointmentId, starts_at: body.start },
            rescheduled: true,
          },
        });
      }

      // 3. Dedicated cancel action: POST /v1/staff/appointments/:appointmentId/cancel
      const cancelMatch = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/cancel$/i.exec(sub);
      if (cancelMatch) {
        if (req.method !== 'POST') throw new ApiError('method_not_allowed', 405);
        const appointmentId = cancelMatch[1];
        const length = Number(req.headers.get('content-length') ?? 0);
        if (length > 0) {
          const body = await readBody(req);
          const allowed = ['reason'];
          if (Object.keys(body).some((k) => !allowed.includes(k))) throw new ApiError('unknown_field', 400);
        }

        const cancelled = await rpc('staff_cancel_appointment', { p_id: appointmentId }, token);
        verdict(cancelled);
        dispatchAppointmentChangeWebhook(appointmentId, token);

        return send({ data: { cancelled: true } });
      }

      // 4. Dedicated status action: PATCH or POST /v1/staff/appointments/:appointmentId/status
      const statusMatch = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/status$/i.exec(sub);
      if (statusMatch) {
        if (req.method !== 'PATCH' && req.method !== 'POST') throw new ApiError('method_not_allowed', 405);
        const appointmentId = statusMatch[1];
        const body = await readBody(req);
        if (Object.keys(body).some((k) => k !== 'status')) throw new ApiError('unknown_field', 400);
        if (!body.status || typeof body.status !== 'string' || !['confirmed', 'cancelled', 'completed'].includes(body.status.trim().toLowerCase())) {
          throw new ApiError('invalid_status', 422);
        }

        const statusValue = body.status.trim().toLowerCase();
        const updated = await rpc('staff_update_appointment_status', { p_id: appointmentId, p_status: statusValue }, token);
        verdict(updated);
        if (statusValue === 'cancelled') dispatchAppointmentChangeWebhook(appointmentId, token);

        return send({ data: { appointment: { id: appointmentId, status: statusValue } } });
      }

      // Unlisted resources and actions are not part of the staff API.
      return fail('not_found', 404);
    } catch (error) {
      if (error instanceof ApiError) return fail(error.code, error.status);
      return fail('internal_error', 500);
    }
  };
}
