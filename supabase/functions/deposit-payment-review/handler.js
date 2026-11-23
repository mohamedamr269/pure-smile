// Narrow server-to-server review boundary for the clinic-owned payment
// workflow. n8n verifies the sender allowlist; this function authenticates
// n8n with its own secret and delegates all state/race decisions to Postgres.

export const MAX_BODY_BYTES = 8192;
export const BOOKING_REFERENCE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;
export const PAYMENT_CYCLE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_FIELDS = new Set(['booking_reference', 'decision', 'reviewer_identity', 'deposit_payment_cycle_id']);
const DECISIONS = new Set(['approved', 'rejected']);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

const errorJson = (code, status) => json({ ok: false, code }, status);

// Compare encoded secrets without returning early on the first differing byte.
const secretMatches = (provided, expected) => {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

const readJsonBody = async (request) => {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return { error: 'body_too_large' };
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return { error: 'invalid_content_type' };
  }
  let raw;
  try { raw = await request.text(); } catch { return { error: 'invalid_json' }; }
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return { error: 'body_too_large' };
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'invalid_body' };
    return { value };
  } catch {
    return { error: 'invalid_json' };
  }
};

const outcomeStatus = (code) => ({
  not_found: 404,
  forbidden: 403,
  conflicting_decision: 409,
  stale_payment_cycle: 409,
  expired: 409,
  paused_for_disruption: 409,
  not_reviewable: 409,
  invalid_booking_reference: 400,
  payment_cycle_required: 400,
  invalid_decision: 400,
  invalid_reviewer_identity: 400,
}[code] ?? null);

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async (request) => {
    if (request.method !== 'POST') return errorJson('method_not_allowed', 405);

    const {
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      DEPOSIT_PAYMENT_REVIEW_SECRET,
    } = env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY
        || typeof DEPOSIT_PAYMENT_REVIEW_SECRET !== 'string'
        || DEPOSIT_PAYMENT_REVIEW_SECRET.length < 32) {
      return errorJson('backend_not_configured', 503);
    }
    if (!secretMatches(
      request.headers.get('x-deposit-review-secret'),
      DEPOSIT_PAYMENT_REVIEW_SECRET,
    )) {
      return errorJson('unauthorized', 401);
    }

    const parsed = await readJsonBody(request);
    if (parsed.error) {
      const status = parsed.error === 'body_too_large' ? 413
        : parsed.error === 'invalid_content_type' ? 415 : 400;
      return errorJson(parsed.error, status);
    }
    const body = parsed.value;
    if (Object.keys(body).some((field) => !ALLOWED_FIELDS.has(field))) {
      return errorJson('unknown_field', 400);
    }

    const bookingReference = body.booking_reference;
    if (typeof bookingReference !== 'string' || !BOOKING_REFERENCE_PATTERN.test(bookingReference)) {
      return errorJson('invalid_booking_reference', 400);
    }
    if (typeof body.decision !== 'string' || !DECISIONS.has(body.decision)) {
      return errorJson('invalid_decision', 400);
    }
    if (typeof body.deposit_payment_cycle_id !== 'string'
        || !PAYMENT_CYCLE_PATTERN.test(body.deposit_payment_cycle_id)) {
      return errorJson('payment_cycle_required', 400);
    }
    if (typeof body.reviewer_identity !== 'string'
        || body.reviewer_identity.length > 160
        || body.reviewer_identity.trim().length === 0
        || /[\u0000-\u001f\u007f]/.test(body.reviewer_identity)) {
      return errorJson('invalid_reviewer_identity', 400);
    }

    let response;
    try {
      response = await fetchImpl(
        `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/rpc/review_appointment_deposit`,
        {
          method: 'POST',
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            p_booking_reference: bookingReference,
            p_decision: body.decision,
            p_channel: 'n8n',
            p_actor_identity: body.reviewer_identity,
            p_deposit_payment_cycle_id: body.deposit_payment_cycle_id,
          }),
        },
      );
    } catch {
      return errorJson('unavailable', 503);
    }
    if (!response.ok) return errorJson('unavailable', 503);

    let verdict;
    try { verdict = await response.json(); } catch { return errorJson('unavailable', 503); }
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
      return errorJson('unavailable', 503);
    }
    if (verdict.ok !== true) {
      const status = outcomeStatus(verdict.code);
      if (!status) return errorJson('unavailable', 503);
      return json({ ok: false, code: verdict.code, ...(verdict.outcome ? { outcome: verdict.outcome } : {}) }, status);
    }

    return json({
      ok: true,
      code: null,
      outcome: verdict.outcome,
      replayed: verdict.replayed === true,
      booking_reference: verdict.booking_reference,
      appointment_status: verdict.appointment_status,
      deposit_payment_state: verdict.deposit_payment_state,
      deposit_payment_cycle_id: verdict.deposit_payment_cycle_id,
      deposit_amount_egp: verdict.deposit_amount_egp,
      ...(verdict.finance_entry_id ? { finance_entry_id: verdict.finance_entry_id } : {}),
    });
  };
}
