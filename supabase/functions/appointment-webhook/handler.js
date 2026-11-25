// Appointment booking webhook handler (issue #7, shared core).
//
// Replaces the former confirmation e-mail delivery: after a patient
// successfully books, this Edge Function POSTs a minimal booking event to a
// clinic-configured webhook endpoint (the clinic's own WhatsApp/n8n workflow
// worker). The endpoint is deployment-only configuration — it is NEVER
// committed, written into client code, or exposed through any public surface.
//
// This module is deliberately dependency-free so it runs under BOTH the Deno
// edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response/webcrypto) for unit tests with injected fakes. All external
// effects are injected: environment variables, `fetch`, clock, and token
// generation.
//
// Fail-safe by design: when the webhook is not configured or delivery fails,
// the handler answers `{ sent: false, reason: <code> }` without throwing, so
// the patient's booking always stays confirmed regardless of webhook state.
// Reason codes are business-safe only: they never include the webhook URL,
// its auth header, or any provider error text.
//
// Secrets (deployment only, via `supabase secrets set`; never committed):
//   APPOINTMENT_WEBHOOK_URL          - POST target owned by the clinic
//   APPOINTMENT_WEBHOOK_AUTH_HEADER  - optional auth header name
//   APPOINTMENT_WEBHOOK_AUTH_VALUE   - optional auth header value
//   PUBLIC_APP_URL                   - site origin used for the self-service link
//
// Delivery semantics (guarded by `appointment_access_tokens`, issues #32/#7/#166):
//   * exactly ONE primary booking token per appointment; reschedule events
//     add non-primary secure links so every delivered update remains usable,
//   * a repeat request (double submit, client retry, concurrent booking)
//     reuses the existing primary token row without contacting the webhook
//     again (the unique partial primary-token index is the storage guard),
//   * a FAILED delivery drops the undelivered token row so a later retry can
//     still deliver exactly once.

export const RECENT_WINDOW_MS = 10 * 60 * 1000;

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export const sha256Hex = async (raw) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

export const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const bytesToBase64Url = (bytes) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlToBytes = (value) => {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

/** Derive a purpose-specific encryption key from the platform service key.
 *  The database stores only this authenticated ciphertext, never the raw link
 *  token; a database-only disclosure is therefore insufficient to recover it. */
const deriveRescheduleEnvelopeKey = async (serviceRoleKey, usages) => {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(serviceRoleKey),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('pure-smile:reschedule-link-envelope:v1'),
      info: new TextEncoder().encode('appointment-webhook/self-service-token'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
};

const encryptRescheduleToken = async (token, serviceRoleKey) => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveRescheduleEnvelopeKey(serviceRoleKey, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    key,
    new TextEncoder().encode(token),
  );
  return `v1.${bytesToBase64Url(nonce)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
};

const decryptRescheduleToken = async (envelope, serviceRoleKey) => {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(envelope);
  if (!match) throw new Error('unsupported token envelope');
  const key = await deriveRescheduleEnvelopeKey(serviceRoleKey, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(match[1]) },
    key,
    base64UrlToBytes(match[2]),
  );
  return new TextDecoder().decode(plaintext);
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'content-type': 'application/json',
    },
  });

/** Outbound POST budget: a hung webhook endpoint can never wedge delivery. */
export const WEBHOOK_TIMEOUT_MS = 8000;

const constantTimeEqual = (left, right) => {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

/** Plain HTTP is allowed only for local development endpoints. */
const isLocalDevelopmentHost = (hostname) => {
  const normalized = hostname.toLowerCase();
  return normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized === '127.0.0.1'
    || normalized === '[::1]';
};

/**
 * Build the request handler with injected dependencies.
 *
 * @param {object} deps
 * @param {Record<string, string|undefined>} [deps.env] - deployment environment
 *   variables (defaults to `{}` for tests).
 * @param {typeof fetch} [deps.fetchImpl] - outbound HTTP (defaults to global fetch).
 * @param {() => number} [deps.nowMs] - current wall clock (abuse guard).
 * @param {() => string} [deps.randomToken] - token generator (injectable for tests).
 * @param {number} [deps.recentWindowMs] - abuse-guard window.
 * @param {number} [deps.webhookTimeoutMs] - outbound POST timeout override.
 * @returns {(req: Request) => Promise<Response>}
 */
export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const makeToken = deps.randomToken ?? randomToken;
  const recentWindowMs = deps.recentWindowMs ?? RECENT_WINDOW_MS;
  const webhookTimeoutMs = deps.webhookTimeoutMs ?? WEBHOOK_TIMEOUT_MS;

  /**
   * Bilingual catalog display name for a slug. Any lookup failure degrades to
   * the raw slug; a missing display name must never block delivery (fail-safe).
   */
  const displayName = async (table, slug) => {
    try {
      const res = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/${table}?slug=eq.${encodeURIComponent(slug)}&select=slug,name_ar,name_en`,
        { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (!res.ok) return { slug, name_ar: null, name_en: null };
      const rows = await res.json();
      const row = Array.isArray(rows) ? rows[0] : undefined;
      if (!row) return { slug, name_ar: null, name_en: null };
      return { slug, name_ar: row.name_ar ?? null, name_en: row.name_en ?? null };
    } catch {
      return { slug, name_ar: null, name_en: null };
    }
  };

  /** Ordered services of a visit: the itemized snapshot when present, the
   *  legacy single-service column otherwise (never an empty list). */
  const servicesOf = async (appointment) => {
    let slugs = [];
    try {
      const res = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_services?appointment_id=eq.${encodeURIComponent(appointment.id)}&select=service&order=position.asc`,
        { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows)) {
          slugs = rows.map((r) => r?.service).filter((s) => typeof s === 'string' && s.length > 0);
        }
      }
    } catch {
      // Fail-safe: fall back to the legacy column below.
    }
    if (slugs.length === 0 && typeof appointment.service === 'string' && appointment.service.length > 0) {
      slugs = [appointment.service];
    }
    return Promise.all(slugs.map((slug) => displayName('services', slug)));
  };

  return async function handler(req) {
    if (req.method === 'OPTIONS') {
      return new Response('ok', { headers: corsHeaders });
    }

    if (req.method !== 'POST') return json({ sent: false, reason: 'method_not_allowed' }, 405);

    const {
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      APPOINTMENT_WEBHOOK_URL,
      APPOINTMENT_WEBHOOK_AUTH_HEADER,
      APPOINTMENT_WEBHOOK_AUTH_VALUE,
      PUBLIC_APP_URL,
    } = env;

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json({ sent: false, reason: 'backend_not_configured' });
    }
    if (!APPOINTMENT_WEBHOOK_URL || !PUBLIC_APP_URL) {
      // Delivery not configured: the booking stays confirmed and self-service
      // changes run through the clinic's phone/WhatsApp manual channel.
      return json({ sent: false, reason: 'webhook_not_configured' });
    }
    // Validate the endpoint shape before any booking work: a malformed URL is
    // a configuration error, never a runtime delivery failure to retry.
    let webhookUrl;
    try {
      webhookUrl = new URL(APPOINTMENT_WEBHOOK_URL);
      const isHttps = webhookUrl.protocol === 'https:';
      const isLocalHttp = webhookUrl.protocol === 'http:' && isLocalDevelopmentHost(webhookUrl.hostname);
      if (!isHttps && !isLocalHttp) return json({ sent: false, reason: 'webhook_not_configured' });
    } catch {
      return json({ sent: false, reason: 'webhook_not_configured' });
    }
    // The auth header is optional, but both halves must be present together.
    const authHeader = APPOINTMENT_WEBHOOK_AUTH_HEADER?.trim();
    if (!authHeader !== !APPOINTMENT_WEBHOOK_AUTH_VALUE?.trim()) {
      return json({ sent: false, reason: 'webhook_not_configured' });
    }

    let appointmentId;
    let delivery;
    let patientToken;
    let depositPaymentCycleId;
    let verificationId;
    let verificationCode;
    let verificationExpiresAt;
    try {
      const body = await req.json();
      appointmentId = body?.appointmentId;
      delivery = body?.delivery;
      patientToken = body?.token;
      depositPaymentCycleId = body?.depositPaymentCycleId;
      verificationId = body?.verificationId;
      verificationCode = body?.code;
      verificationExpiresAt = body?.expiresAt;
    } catch {
      appointmentId = undefined;
    }

    if (delivery === 'changes') {
      return deliverChangeEvents({
        appointmentId,
        patientToken,
        req,
        env,
        fetchImpl,
        nowMs,
        webhookUrl,
        authHeader,
        authValue: APPOINTMENT_WEBHOOK_AUTH_VALUE,
        webhookTimeoutMs,
        makeToken,
      });
    }

    if (delivery === 'verification') {
      return deliverVerificationCode({
        appointmentId,
        verificationId,
        code: verificationCode,
        expiresAt: verificationExpiresAt,
        env,
        fetchImpl,
        nowMs,
        webhookUrl,
        authHeader,
        authValue: APPOINTMENT_WEBHOOK_AUTH_VALUE,
        webhookTimeoutMs,
      });
    }

    if (delivery === 'deposit-confirmed') {
      const authorization = req.headers.get('authorization') ?? '';
      const internalKey = /^Bearer\s+(.+)$/i.exec(authorization.trim())?.[1];
      if (!constantTimeEqual(internalKey, SUPABASE_SERVICE_ROLE_KEY)) {
        return json({ sent: false, reason: 'unauthorized' }, 401);
      }
      if (typeof appointmentId !== 'string' || appointmentId.length === 0 || appointmentId.length > 100
          || typeof depositPaymentCycleId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(depositPaymentCycleId)) {
        return json({ sent: false, reason: 'bad_request' }, 400);
      }
      return deliverChangeEvents({
        appointmentId,
        patientToken: null,
        req,
        env,
        fetchImpl,
        nowMs,
        webhookUrl,
        authHeader,
        authValue: APPOINTMENT_WEBHOOK_AUTH_VALUE,
        webhookTimeoutMs,
        makeToken,
        systemEventType: 'appointment.confirmed',
        depositPaymentCycleId,
      });
    }

    if (!appointmentId || typeof appointmentId !== 'string') {
      return json({ sent: false, reason: 'bad_request' }, 400);
    }

    try {
      const res = await fetchImpl(
        `${SUPABASE_URL}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=id,status,deposit_payment_state,deposit_amount_egp,deposit_due_at,payment_method_name_snapshot,payment_method_account_snapshot,payment_instructions_ar_snapshot,payment_instructions_en_snapshot,booking_reference,full_name,phone,email,doctor,service,appointment_date,appointment_time,starts_at,created_at`,
        { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (!res.ok) return json({ sent: false, reason: 'lookup_failed' });
      const rows = await res.json();
      const appointment = Array.isArray(rows) ? rows[0] : undefined;
      if (!appointment) return json({ sent: false, reason: 'not_found' });
      const depositPending = appointment.status === 'pending'
        && appointment.deposit_payment_state === 'awaiting_payment'
        && Number(appointment.deposit_amount_egp) > 0
        && appointment.deposit_due_at;
      if (depositPending) {
        return json({ sent: false, reason: 'payment_instructions_queued' });
      }
      if (appointment.status !== 'confirmed' && !depositPending) {
        return json({ sent: false, reason: 'not_confirmable' });
      }
      // Abuse guard: only very recently created bookings can trigger delivery.
      if (
        !appointment.created_at ||
        nowMs() - new Date(appointment.created_at).getTime() > recentWindowMs
      ) {
        return json({ sent: false, reason: 'too_late' });
      }

      const serviceHeaders = {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      };

      // One live self-service token and one webhook event per appointment.
      // A repeat request (double submit, client retry) must not mint another
      // usable token or post another event. The raw token is not recoverable,
      // so an existing row means delivery already happened.
      const existing = await fetchImpl(
        `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&is_primary=eq.true&select=token_hash&limit=1`,
        { headers: serviceHeaders },
      );
      if (!existing.ok) return json({ sent: false, reason: 'token_failed' });
      const existingRows = await existing.json();
      if (Array.isArray(existingRows) && existingRows.length > 0) {
        return json({ sent: true });
      }

      // Generate + store the hashed self-service token. The raw token is
      // never stored server-side; it exists only inside the webhook payload.
      const token = makeToken();
      const tokenHash = await sha256Hex(token);
      const insert = await fetchImpl(`${SUPABASE_URL}/rest/v1/appointment_access_tokens`, {
        method: 'POST',
        headers: {
          ...serviceHeaders,
          'content-type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointment.id, is_primary: true }),
      });
      if (!insert.ok) {
        // The unique primary-token index means a concurrent request already
        // stored the booking link. Do not mint another or post a second event.
        if (insert.status === 409) {
          const concurrent = await fetchImpl(
            `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&is_primary=eq.true&select=token_hash&limit=1`,
            { headers: serviceHeaders },
          );
          if (concurrent.ok) {
            const concurrentRows = await concurrent.json();
            if (Array.isArray(concurrentRows) && concurrentRows.length > 0) {
              return json({ sent: true });
            }
          }
        }
        return json({ sent: false, reason: 'token_failed' });
      }

      // Catalog display names (bilingual) for the event payload. Any lookup
      // failure degrades to the raw slug without blocking delivery.
      const [doctor, services] = await Promise.all([
        displayName('doctors', appointment.doctor),
        servicesOf(appointment),
      ]);

      const selfServiceUrl = `${PUBLIC_APP_URL.replace(/\/+$/, '')}/appointment/${token}`;
      const eventId = `appointment.created:${appointment.booking_reference ?? appointment.id}`;
      const event = {
        event_id: eventId,
        event: 'appointment.created',
        type: 'appointment.created',
        booking_reference: appointment.booking_reference ?? null,
        status: appointment.status,
        patient: {
          name: appointment.full_name ?? null,
          phone: appointment.phone ?? null,
          // E-mail stays secondary: delivered only when the patient supplied
          // one; the WhatsApp workflow keys off the phone number.
          ...(appointment.email ? { email: appointment.email } : {}),
        },
        doctor,
        services,
        schedule: {
          // Cairo-local wall clock as stored at booking time, plus the
          // absolute instant for convenience.
          starts_at: appointment.starts_at ?? null,
          local_date: appointment.appointment_date ?? null,
          local_time: appointment.appointment_time ?? null,
          timezone: 'Africa/Cairo',
        },
        self_service: {
          url: selfServiceUrl,
          reschedule_until: 'visit start (Africa/Cairo)',
          cancel_until: '3 hours before visit start (Africa/Cairo)',
        },
        occurred_at: new Date(nowMs()).toISOString(),
      };

      // Deliver once, within the bounded timeout. The auth header (when
      // configured) authenticates the clinic's endpoint; its name/value are
      // never logged, echoed, or embedded in any response.
      try {
        const headers = { 'content-type': 'application/json', 'Idempotency-Key': eventId };
        if (authHeader) {
          headers[authHeader] = APPOINTMENT_WEBHOOK_AUTH_VALUE.trim();
        }
        const send = await fetchImpl(webhookUrl.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(event),
          signal: AbortSignal.timeout(webhookTimeoutMs),
        });
        if (!send.ok) {
          // The raw token lived only in this undelivered payload. Drop the row
          // so a later retry can deliver once, and so a failed send does not
          // leave a live token that blocks that retry.
          await dropToken(fetchImpl, SUPABASE_URL, serviceHeaders, tokenHash);
          return json({ sent: false, reason: 'webhook_failed' });
        }
      } catch {
        await dropToken(fetchImpl, SUPABASE_URL, serviceHeaders, tokenHash);
        return json({ sent: false, reason: 'webhook_failed' });
      }

      return json({ sent: true });
    } catch {
      return json({ sent: false, reason: 'error' });
    }
  };
}

/** Deliver a verification-code event (issue #123, spec #122). Called by the
 * public-clinic-api Edge Function right after the service-role verification
 * RPC minted a code for a confirmed booking. The RAW code exists only inside
 * the delivered event — it is hash-only in the database and never stored in
 * any queued table. Delivery mirrors the booking event's conventions
 * (optional auth header, bounded timeout, Idempotency-Key) and stays
 * fail-safe: a delivery failure never alters the patient's already-answered
 * request, and the code simply expires unused. */
async function deliverVerificationCode({
  appointmentId,
  verificationId,
  code,
  expiresAt,
  env,
  fetchImpl,
  nowMs,
  webhookUrl,
  authHeader,
  authValue,
  webhookTimeoutMs,
}) {
  if (
    typeof appointmentId !== 'string'
    || appointmentId.length === 0
    || appointmentId.length > 100
    || typeof verificationId !== 'string'
    || verificationId.length === 0
    || verificationId.length > 100
    || typeof code !== 'string'
    || !/^\d{6}$/.test(code)
  ) {
    return json({ sent: false, reason: 'bad_request' }, 400);
  }

  const serviceHeaders = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };

  // Confirm the appointment exists and is confirmed. Unlike the
  // booking-created event there is NO recent-creation window: a code request
  // is patient-driven and can come at any point in the visit's life.
  let appointment;
  try {
    const res = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=id,status,booking_reference,phone`,
      { headers: serviceHeaders },
    );
    if (!res.ok) return json({ sent: false, reason: 'lookup_failed' });
    const rows = await res.json();
    appointment = Array.isArray(rows) ? rows[0] : undefined;
  } catch {
    return json({ sent: false, reason: 'lookup_failed' });
  }
  if (!appointment) return json({ sent: false, reason: 'not_found' });
  if (appointment.status !== 'confirmed') return json({ sent: false, reason: 'not_confirmable' });

  // The verification id (the minted row's UUID) keeps the idempotency key
  // unique per minted code: a later, legitimate re-request for the same
  // booking must never be deduplicated away by the clinic's endpoint.
  const eventId = `verification.requested:${verificationId}`;
  const event = {
    event_id: eventId,
    event: 'verification.requested',
    type: 'verification.requested',
    booking_reference: appointment.booking_reference ?? null,
    patient: { phone: appointment.phone ?? null },
    verification: {
      code,
      ...(typeof expiresAt === 'string' && expiresAt.length > 0 ? { expires_at: expiresAt } : {}),
    },
    occurred_at: new Date(nowMs()).toISOString(),
  };

  try {
    const headers = { 'content-type': 'application/json', 'Idempotency-Key': eventId };
    if (authHeader) {
      headers[authHeader] = authValue.trim();
    }
    const send = await fetchImpl(webhookUrl.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(webhookTimeoutMs),
    });
    if (!send.ok) return json({ sent: false, reason: 'webhook_failed' });
  } catch {
    return json({ sent: false, reason: 'webhook_failed' });
  }

  return json({ sent: true });
}

/** Prepare a stable, secure patient link for a reschedule delivery. The raw
 *  token is encrypted in the outbox before use so retries send the same URL;
 *  only its SHA-256 hash is stored in the access-token table. */
async function reschedulePayloadWithLink({ eventRow, env, fetchImpl, serviceHeaders, makeToken }) {
  if (typeof eventRow.appointment_id !== 'string' || typeof eventRow.id !== 'string') {
    throw new Error('invalid reschedule event');
  }
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  let token;
  if (typeof eventRow.self_service_token_envelope === 'string'
    && eventRow.self_service_token_envelope.length > 0) {
    token = await decryptRescheduleToken(eventRow.self_service_token_envelope, serviceRoleKey);
  } else {
    token = makeToken();
    const envelope = await encryptRescheduleToken(token, serviceRoleKey);
    const save = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?id=eq.${encodeURIComponent(eventRow.id)}&status=eq.processing`,
      {
        method: 'PATCH',
        headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ self_service_token_envelope: envelope }),
      },
    );
    if (!save.ok) throw new Error('token envelope save failed');
    eventRow.self_service_token_envelope = envelope;
  }

  const tokenHash = await sha256Hex(token);
  const tokenUrl = `${env.SUPABASE_URL}/rest/v1/appointment_access_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}&select=appointment_id&limit=1`;
  const existingResponse = await fetchImpl(tokenUrl, { headers: serviceHeaders });
  if (!existingResponse.ok) throw new Error('token lookup failed');
  const existingRows = await existingResponse.json();
  if (Array.isArray(existingRows) && existingRows.length > 0) {
    if (existingRows[0]?.appointment_id !== eventRow.appointment_id) {
      throw new Error('token appointment mismatch');
    }
  } else {
    const insert = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/appointment_access_tokens`, {
      method: 'POST',
      headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        token_hash: tokenHash,
        appointment_id: eventRow.appointment_id,
        is_primary: false,
      }),
    });
    if (!insert.ok) {
      if (insert.status !== 409) throw new Error('token insert failed');
      const racedResponse = await fetchImpl(tokenUrl, { headers: serviceHeaders });
      if (!racedResponse.ok) throw new Error('token race lookup failed');
      const racedRows = await racedResponse.json();
      if (!Array.isArray(racedRows) || racedRows[0]?.appointment_id !== eventRow.appointment_id) {
        throw new Error('token race mismatch');
      }
    }
  }

  return {
    ...eventRow.payload,
    self_service: {
      url: `${env.PUBLIC_APP_URL.replace(/\/+$/, '')}/appointment/${encodeURIComponent(token)}`,
      reschedule_until: 'visit start (Africa/Cairo)',
      cancel_until: '3 hours before visit start (Africa/Cairo)',
    },
  };
}

/** Deliver database-triggered change snapshots. The trigger records either the
 * patient token hash or the authenticated staff user ID, so knowing an
 * appointment ID alone can never authorize delivery. */
async function deliverChangeEvents({
  appointmentId,
  patientToken,
  req,
  env,
  fetchImpl,
  nowMs,
  webhookUrl,
  authHeader,
  authValue,
  webhookTimeoutMs,
  makeToken,
  systemEventType = null,
  depositPaymentCycleId = null,
}) {
  const serviceHeaders = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };
  const filters = [];

  if (systemEventType === 'appointment.confirmed') {
    if (typeof appointmentId !== 'string' || typeof depositPaymentCycleId !== 'string') {
      return json({ sent: false, reason: 'bad_request' }, 400);
    }
    filters.push(`appointment_id=eq.${encodeURIComponent(appointmentId)}`);
    filters.push(`event_type=eq.${encodeURIComponent(systemEventType)}`);
    filters.push(`deposit_payment_cycle_id=eq.${encodeURIComponent(depositPaymentCycleId)}`);
  } else if (typeof patientToken === 'string' && patientToken.length >= 20 && patientToken.length <= 4096) {
    const tokenHash = await sha256Hex(patientToken);
    filters.push(`authorization_hash=eq.${encodeURIComponent(tokenHash)}`);
  } else {
    const bearer = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+([A-Za-z0-9._~-]{20,4096})$/i.exec(bearer);
    if (!match) return json({ sent: false, reason: 'unauthorized' }, 401);
    try {
      const userResponse = await fetchImpl(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${match[1]}` },
      });
      if (!userResponse.ok) return json({ sent: false, reason: 'unauthorized' }, 401);
      const user = await userResponse.json();
      if (typeof user?.id !== 'string') return json({ sent: false, reason: 'unauthorized' }, 401);
      filters.push(`actor_user_id=eq.${encodeURIComponent(user.id)}`);
    } catch {
      return json({ sent: false, reason: 'unauthorized' }, 401);
    }
  }

  if (!systemEventType && typeof appointmentId === 'string' && appointmentId.length <= 100) {
    filters.push(`appointment_id=eq.${encodeURIComponent(appointmentId)}`);
  }

  const query = new URLSearchParams({
    select: 'id,appointment_id,event_type,payload,attempts,self_service_token_envelope,status,deposit_payment_cycle_id,claimed_at',
    order: 'created_at.asc',
    limit: '20',
  });
  if (!systemEventType) query.set('attempts', 'lt.5');
  const now = new Date(nowMs()).toISOString();
  const leaseCutoff = new Date(nowMs() - 10 * 60 * 1000).toISOString();
  query.set('or', `(and(status.in.(pending,failed)),and(status.eq.processing,claimed_at.lt.${leaseCutoff}))`);
  if (systemEventType) {
    query.set('or', `(and(status.in.(pending,failed)),and(status.eq.processing,claimed_at.lt.${leaseCutoff}),status.eq.sent)`);
  }
  for (const filter of filters) {
    const [key, value] = filter.split('=');
    query.set(key, value);
  }

  let events;
  try {
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?${query}`,
      { headers: serviceHeaders },
    );
    if (!response.ok) return json({ sent: false, reason: 'event_lookup_failed' });
    events = await response.json();
  } catch {
    return json({ sent: false, reason: 'event_lookup_failed' });
  }

  if (!Array.isArray(events)) return json({ sent: false, reason: 'event_lookup_failed' });
  if (systemEventType) {
    if (events.length === 0) return json({ sent: false, reason: 'event_not_found' });
    if (events.some((row) => row.status === 'sent')) {
      return json({ sent: true, delivered: 0, failed: 0 });
    }
    const activeClaims = events.filter((row) => row.status === 'processing'
      && row.claimed_at && new Date(row.claimed_at).getTime() > nowMs() - 10 * 60 * 1000);
    if (activeClaims.length > 0) {
      return json({ sent: false, reason: 'delivery_in_progress' });
    }
    events = events.filter((row) => Number(row.attempts ?? 0) < 5);
    if (events.length === 0) return json({ sent: false, reason: 'event_not_retryable' });
  }
  let delivered = 0;
  let failed = 0;

  for (const eventRow of events) {
    if (typeof eventRow?.id !== 'string' || !eventRow.payload || typeof eventRow.payload !== 'object') continue;

    // Compare-and-set claim prevents simultaneous UI/API retries from sending
    // the same event twice. The receiver should still dedupe by event_id for
    // the unavoidable timeout-after-acceptance case.
    let claim;
    const previousStatus = eventRow.status;
    const previousAttempts = Number(eventRow.attempts ?? 0);
    const claimUrl = new URL(`${env.SUPABASE_URL}/rest/v1/appointment_webhook_events`);
    claimUrl.searchParams.set('id', `eq.${eventRow.id}`);
    claimUrl.searchParams.set('status', `eq.${previousStatus}`);
    claimUrl.searchParams.set('attempts', `eq.${previousAttempts}`);
    if (previousStatus === 'processing') {
      claimUrl.searchParams.set('claimed_at', `lt.${leaseCutoff}`);
    }
    try {
      claim = await fetchImpl(
        claimUrl.toString(),
        {
          method: 'PATCH',
          headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'processing', attempts: previousAttempts + 1, claimed_at: now }),
        },
      );
      if (!claim.ok || (await claim.json()).length === 0) continue;
    } catch {
      failed += 1;
      continue;
    }

    let sent = false;
    try {
      let deliveryPayload = eventRow.payload;
      if (eventRow.event_type === 'appointment.rescheduled'
        || eventRow.event_type === 'appointment.confirmed'
        || eventRow.payload.event === 'appointment.rescheduled') {
        try {
          deliveryPayload = await reschedulePayloadWithLink({
            eventRow,
            env,
            fetchImpl,
            serviceHeaders,
            makeToken,
          });
        } catch {
          deliveryPayload = null;
        }
      }

      if (!deliveryPayload) {
        failed += 1;
        try {
          await fetchImpl(
            `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?id=eq.${encodeURIComponent(eventRow.id)}&status=eq.processing`,
            {
              method: 'PATCH',
              headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'failed', sent_at: null, claimed_at: null }),
            },
          );
        } catch {
          // A later delivery attempt can recover the prepared encrypted link.
        }
        continue;
      }

      const headers = { 'content-type': 'application/json', 'Idempotency-Key': deliveryPayload.event_id };
      if (authHeader) headers[authHeader] = authValue.trim();
      const response = await fetchImpl(webhookUrl.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(deliveryPayload),
        signal: AbortSignal.timeout(webhookTimeoutMs),
      });
      sent = response.ok;
    } catch {
      sent = false;
    }

    try {
      await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?id=eq.${encodeURIComponent(eventRow.id)}&status=eq.processing`,
        {
          method: 'PATCH',
          headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({
            status: sent ? 'sent' : 'failed',
            sent_at: sent ? new Date(nowMs()).toISOString() : null,
            claimed_at: null,
            ...(sent ? { self_service_token_envelope: null } : {}),
          }),
        },
      );
    } catch {
      // A retry may resend an event if delivery succeeded but this status write
      // failed; Idempotency-Key lets the receiving workflow suppress it.
    }

    if (sent) delivered += 1;
    else failed += 1;
  }

  return json({ sent: failed === 0, delivered, failed });
}

/** Delete the still-undelivered token row (best-effort, fail-safe). */
const dropToken = async (fetchImpl, supabaseUrl, serviceHeaders, tokenHash) => {
  try {
    await fetchImpl(
      `${supabaseUrl}/rest/v1/appointment_access_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}`,
      { method: 'DELETE', headers: serviceHeaders },
    );
  } catch {
    // A leftover row makes a later retry idempotent (no second token, no
    // second event) — the booking itself is unaffected either way.
  }
};
