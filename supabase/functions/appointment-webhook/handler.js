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
// Delivery semantics (guarded by `appointment_access_tokens`, issues #32/#7):
//   * exactly ONE live self-service token and ONE webhook event per
//     appointment; the raw token exists only inside the event payload,
//   * a repeat request (double submit, client retry, concurrent booking)
//     reuses the existing token row answer without contacting the webhook
//     again (the unique `appointment_id` index is the storage-level guard),
//   * a FAILED delivery drops the undelivered token row so a later retry can
//     still deliver exactly once,
//   * queued change events (issue #34) never carry the raw credential — the
//     rescheduled event's self-service link (issue #166) is attached only at
//     delivery time, rotating the hash-only token when the caller does not
//     already hold the live link token.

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
    let verificationId;
    let verificationCode;
    let verificationExpiresAt;
    try {
      const body = await req.json();
      appointmentId = body?.appointmentId;
      delivery = body?.delivery;
      patientToken = body?.token;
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
        makeToken,
        webhookUrl,
        authHeader,
        authValue: APPOINTMENT_WEBHOOK_AUTH_VALUE,
        webhookTimeoutMs,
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

    if (!appointmentId || typeof appointmentId !== 'string') {
      return json({ sent: false, reason: 'bad_request' }, 400);
    }

    try {
      const res = await fetchImpl(
        `${SUPABASE_URL}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=id,status,booking_reference,full_name,phone,email,doctor,service,appointment_date,appointment_time,starts_at,created_at`,
        { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (!res.ok) return json({ sent: false, reason: 'lookup_failed' });
      const rows = await res.json();
      const appointment = Array.isArray(rows) ? rows[0] : undefined;
      if (!appointment) return json({ sent: false, reason: 'not_found' });
      if (appointment.status !== 'confirmed') {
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
        `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&select=token_hash&limit=1`,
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
        body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointment.id }),
      });
      if (!insert.ok) {
        // Unique appointment_id: a concurrent request already stored the one
        // live token. Do not mint another or post a second event.
        if (insert.status === 409) {
          const concurrent = await fetchImpl(
            `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&select=token_hash&limit=1`,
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
          url: selfServiceUrl(PUBLIC_APP_URL, token),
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

/** Deliver database-triggered change snapshots. The trigger records either the
 * patient token hash or the authenticated staff user ID, so knowing an
 * appointment ID alone can never authorize delivery.
 *
 * Issue #166: every delivered `appointment.rescheduled` event also carries the
 * `self_service` block (secure URL + reschedule/cancel cutoffs), exactly like
 * the creation event. The raw credential never reaches the QUEUED payload
 * (it persists in a table), so the link is attached here, at delivery time:
 *   * when the request itself carries the appointment's live link token (a
 *     link-driven patient change), the in-hand token builds the URL — nothing
 *     is rotated or rewritten;
 *   * otherwise (session-driven patient change, staff-driven change) no raw
 *     link exists server-side, so delivery rotates the appointment's token:
 *     delete the old row, mint a fresh hash-only row, and deliver the new
 *     raw token inside the event only. The freshly delivered link always
 *     works for the appointment's current schedule; the clinic's message is
 *     the patient's way back in. A minted token whose events all failed to
 *     deliver is dropped (creation doctrine) so a later retry can mint once.
 * A visit that is no longer confirmed (it was cancelled after the reschedule
 * was queued) is delivered without the link — there is nothing left to
 * manage — and no token is rotated. */
/** A queued event that must be delivered with a working self-service link
 *  (issue #166): a reschedule of a still-confirmed visit. */
const isConfirmedReschedule = (payload) =>
  payload?.event === 'appointment.rescheduled' && payload?.status === 'confirmed';

async function deliverChangeEvents({
  appointmentId,
  patientToken,
  req,
  env,
  fetchImpl,
  nowMs,
  makeToken,
  webhookUrl,
  authHeader,
  authValue,
  webhookTimeoutMs,
}) {
  const serviceHeaders = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
  };
  const filters = [];

  if (typeof patientToken === 'string' && patientToken.length >= 20 && patientToken.length <= 4096) {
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

  if (typeof appointmentId === 'string' && appointmentId.length <= 100) {
    filters.push(`appointment_id=eq.${encodeURIComponent(appointmentId)}`);
  }

  const query = new URLSearchParams({
    select: 'id,appointment_id,payload,attempts',
    status: 'in.(pending,failed)',
    attempts: 'lt.5',
    order: 'created_at.asc',
    limit: '20',
  });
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

  // Which appointments need a deliverable self-service link for their queued
  // rescheduled events (issue #166), and what link each one gets. Built once
  // per appointment BEFORE delivery so a batch never rotates the same visit
  // twice (every rescheduled event of the batch carries the same live link).
  const selfServiceByAppointment = new Map();
  const mintedByAppointment = new Map(); // appointment_id -> token_hash (drop candidate)
  for (const eventRow of events) {
    if (typeof eventRow?.id !== 'string' || !eventRow.payload || typeof eventRow.payload !== 'object') continue;
    if (!isConfirmedReschedule(eventRow.payload)) continue;
    const apptId = typeof eventRow.appointment_id === 'string' ? eventRow.appointment_id : null;
    if (apptId === null || selfServiceByAppointment.has(apptId)) continue;
    const link = await buildRescheduleSelfService({
      appointmentId: apptId,
      patientToken,
      env,
      fetchImpl,
      makeToken,
      serviceHeaders,
    });
    selfServiceByAppointment.set(apptId, link);
    if (link?.mintedHash) mintedByAppointment.set(apptId, link.mintedHash);
  }

  let delivered = 0;
  let failed = 0;
  // Rescheduled events delivered per appointment: any success keeps a minted
  // token live (the clinic already holds that link); a full failure drops it.
  const deliveredReschedulesByAppointment = new Map();

  for (const eventRow of events) {
    if (typeof eventRow?.id !== 'string' || !eventRow.payload || typeof eventRow.payload !== 'object') continue;

    // Compare-and-set claim prevents simultaneous UI/API retries from sending
    // the same event twice. The receiver should still dedupe by event_id for
    // the unavoidable timeout-after-acceptance case.
    let claim;
    try {
      claim = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?id=eq.${encodeURIComponent(eventRow.id)}&status=in.(pending,failed)&attempts=lt.5`,
        {
          method: 'PATCH',
          headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'processing', attempts: Number(eventRow.attempts ?? 0) + 1 }),
        },
      );
      if (!claim.ok || (await claim.json()).length === 0) continue;
    } catch {
      failed += 1;
      continue;
    }

    // Issue #166: the queued payload never carries the raw credential; the
    // link is attached only in the transient copy that is POSTed out.
    let payloadToSend = eventRow.payload;
    let linkRequired = false;
    if (isConfirmedReschedule(eventRow.payload)) {
      const selfService = selfServiceByAppointment.get(eventRow.appointment_id);
      if (selfService?.url) {
        payloadToSend = {
          ...eventRow.payload,
          self_service: {
            url: selfService.url,
            reschedule_until: 'visit start (Africa/Cairo)',
            cancel_until: '3 hours before visit start (Africa/Cairo)',
          },
        };
      } else if (!selfService?.notConfirmed) {
        // A confirmed reschedule without a working link would strand the
        // patient exactly the way issue #166 forbids: hold the event back
        // (it stays queued, attempts permitting) instead of posting a
        // schedule update the patient can never act on.
        linkRequired = true;
      }
      // selfService.notConfirmed: the visit was cancelled after the change
      // was queued — deliver the snapshot as-is, without a management link.
    }

    let sent = false;
    try {
      if (linkRequired) {
        // Held back above: leave the queued event for a later delivery
        // attempt rather than posting a linkless confirmed reschedule.
        sent = false;
      } else {
        const headers = { 'content-type': 'application/json', 'Idempotency-Key': eventRow.payload.event_id };
        if (authHeader) headers[authHeader] = authValue.trim();
        const response = await fetchImpl(webhookUrl.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(payloadToSend),
          signal: AbortSignal.timeout(webhookTimeoutMs),
        });
        sent = response.ok;
      }
    } catch {
      sent = false;
    }

    try {
      await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_webhook_events?id=eq.${encodeURIComponent(eventRow.id)}&status=eq.processing`,
        {
          method: 'PATCH',
          headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ status: sent ? 'sent' : 'failed', sent_at: sent ? new Date(nowMs()).toISOString() : null }),
        },
      );
    } catch {
      // A retry may resend an event if delivery succeeded but this status write
      // failed; Idempotency-Key lets the receiving workflow suppress it.
    }

    if (eventRow.payload.event === 'appointment.rescheduled') {
      deliveredReschedulesByAppointment.set(
        eventRow.appointment_id,
        (deliveredReschedulesByAppointment.get(eventRow.appointment_id) ?? 0) + (sent ? 1 : 0),
      );
    }
    if (sent) delivered += 1;
    else failed += 1;
  }

  // Creation doctrine, applied to rotated tokens: a minted token whose
  // rescheduled events were all held back or refused is dropped so a later
  // retry can mint once. Anything delivered keeps it — the delivered link
  // must stay live for the patient it was sent to.
  for (const [apptId, tokenHash] of mintedByAppointment) {
    if ((deliveredReschedulesByAppointment.get(apptId) ?? 0) === 0) {
      await dropToken(fetchImpl, env.SUPABASE_URL, serviceHeaders, tokenHash);
    }
  }

  return json({ sent: failed === 0, delivered, failed });
}

/** Build the `self_service` link for one appointment's rescheduled events
 *  (issue #166). Returns `{ url, mintedHash? }` when a working link was
 *  built, `{ notConfirmed: true }` when the visit is no longer confirmed (a
 *  reschedule queued before a later cancellation — the event still delivers,
 *  but there is nothing left to manage and no link is handed out), or `null`
 *  when a confirmed visit could not get a usable link (backend failure — the
 *  event is held back rather than delivered linkless). The raw token exists
 *  only inside the returned URL and, when minted, inside the delivered
 *  event — the database keeps the hash only. */
async function buildRescheduleSelfService({
  appointmentId,
  patientToken,
  env,
  fetchImpl,
  makeToken,
  serviceHeaders,
}) {
  // The visit must still be confirmed: a reschedule queued before a later
  // cancellation must never hand out a working link to a cancelled visit.
  let confirmed = false;
  try {
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=id,status`,
      { headers: serviceHeaders },
    );
    if (response.ok) {
      const rows = await response.json();
      confirmed = Array.isArray(rows) && rows[0]?.status === 'confirmed';
    }
  } catch {
    confirmed = false;
  }
  if (!confirmed) return { notConfirmed: true };

  // Link-driven patient change: the in-hand token IS the live link token
  // (its hash authorized the change), so the URL needs no rotation.
  if (typeof patientToken === 'string' && patientToken.length >= 20 && patientToken.length <= 4096) {
    const tokenHash = await sha256Hex(patientToken);
    try {
      const response = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointmentId)}&select=token_hash&limit=1`,
        { headers: serviceHeaders },
      );
      if (response.ok) {
        const rows = await response.json();
        if (Array.isArray(rows) && rows[0]?.token_hash === tokenHash) {
          return { url: selfServiceUrl(env.PUBLIC_APP_URL, patientToken) };
        }
      }
    } catch {
      // Fall through to rotation; a failed lookup must not leak a URL we
      // cannot prove is still the patient's live link.
    }
  }

  // Session-driven or staff-driven change: no raw link exists server-side
  // (only the hash persists), so delivery rotates the token. The fresh raw
  // token goes into the delivered event only; a concurrent mint that won the
  // unique race leaves nothing to delete, so retry a bounded number of times
  // before answering without a link.
  //
  // The rotation deletes the patient's working link first, so a FAILED rotate
  // must be undone: the live hash(es) are captured before the delete and
  // restored whenever the mint cannot complete (backend error, thrown
  // request). A 409 from a concurrent delivery is NOT undone — that mint's
  // own delivery will hand out its token, and it is now the live credential.
  let previousHashes = [];
  try {
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointmentId)}&select=token_hash`,
      { headers: serviceHeaders },
    );
    if (response.ok) {
      const rows = await response.json();
      previousHashes = Array.isArray(rows)
        ? rows.map((row) => row?.token_hash).filter((hash) => typeof hash === 'string')
        : [];
    }
  } catch {
    previousHashes = [];
  }
  const undoRotation = async () => {
    if (previousHashes.length === 0) return;
    try {
      await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointmentId)}`,
        { method: 'DELETE', headers: serviceHeaders },
      );
      for (const tokenHash of previousHashes) {
        await fetchImpl(`${env.SUPABASE_URL}/rest/v1/appointment_access_tokens`, {
          method: 'POST',
          headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointmentId }),
        });
      }
    } catch {
      // Best-effort undo; a leftover rotation is still fail-safe for the
      // booking itself (the patient recovers via the verification-code flow).
    }
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointmentId)}`,
        { method: 'DELETE', headers: serviceHeaders },
      );
      const token = makeToken();
      const tokenHash = await sha256Hex(token);
      const insert = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/appointment_access_tokens`, {
        method: 'POST',
        headers: { ...serviceHeaders, 'content-type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointmentId }),
      });
      if (insert.ok) {
        return { url: selfServiceUrl(env.PUBLIC_APP_URL, token), mintedHash: tokenHash };
      }
      if (insert.status !== 409) {
        await undoRotation();
        return null;
      }
      // A concurrent delivery minted between the delete and this insert:
      // retry the rotate once more; the unique index stays the arbiter.
    } catch {
      await undoRotation();
      return null;
    }
  }
  return null;
}

/** The patient-facing self-service URL shape (same as the creation event). */
const selfServiceUrl = (publicAppUrl, token) =>
  `${String(publicAppUrl ?? '').replace(/\/+$/, '')}/appointment/${token}`;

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
