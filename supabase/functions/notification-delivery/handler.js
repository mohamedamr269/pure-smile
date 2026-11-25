// Notification delivery boundary (issue #35, shared core).
//
// The n8n workflow delivers the clinic's WhatsApp reminders and feedback
// requests. Both the tracking rows and their claim/report worker RPCs live
// behind service-role credentials, which n8n must NEVER hold — n8n gets no
// Supabase key and no table access. This Edge Function is the narrow,
// authenticated server boundary between the two:
//
//   * n8n authenticates with one dedicated worker token
//     (`N8N_DELIVERY_TOKEN`, a shared secret held only by Supabase and n8n —
//     never the Supabase service-role key).
//   * UB  `op: "claim"` — claims due notifications through the atomic
//     `claim_appointment_notifications` RPC and returns ONLY the fields
//     needed to send a WhatsApp message (never clinical data, never e-mail,
//     never contact data beyond the recipient phone).
//   * `op: "report"` — reports the send outcome through the atomic
//     `report_appointment_notification` RPC, accepting only bounded,
//     business-safe reason codes (never raw provider error text) and an
//     optional bounded provider message id. On success the provider id is
//     stamped through `record_appointment_notification_provider_id`.
//
// Eligibility is re-checked here on the claimed batch: even if an
// appointment is cancelled or completed in the instant between the atomic
// claim and this boundary's answer, an ineligible row is dropped (and
// reported back) so n8n can never send a reminder for a cancelled visit or
// a feedback request before completion.
//
// This module is deliberately dependency-free so it runs under BOTH the
// Deno edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response/webcrypto) for unit tests with injected fakes. All external
// effects are injected: environment variables, `fetch`, and token length
// limits. No provider call ever originates here — sending is n8n's job with
// its own credentials.
//
// Secrets (deployment only, via `supabase secrets set`; never committed):
//   N8N_DELIVERY_TOKEN - the shared worker token n8n presents as
//                        `Authorization: Bearer <token>`
// (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.)

import { decryptDepositLinkToken, encryptDepositLinkToken } from '../_shared/deposit-link-envelope.js';

export const CLAIM_FIELD_MAP = {
  // What the tracking RPC returns -> what n8n may see.
  'id': 'id',
  'appointment_id': 'appointment_id',
  'type': 'type',
  'appointment_phone': 'appointment_phone',
  'patient_name': 'patient_name',
  'visit_start': 'visit_start',
};

// The boundary deliberately DROPS: appointment_email (e-mail is not a
// WhatsApp destination), scheduled_for, attempt_count, visit_end — delivery
// bookkeeping that never changes what n8n sends.
export const RETURNS_FIELDS = Object.keys(CLAIM_FIELD_MAP);

export const MAX_BODY_BYTES = 16_000;
export const DEFAULT_CLAIM_LIMIT = 20;
export const MAX_CLAIM_LIMIT = 50;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Exactly the business-safe reason codes `report_appointment_notification`
// persists (issue #34). Any other text is a client error at the boundary,
// never a stored diagnostic.
export const ALLOWED_REASONS = new Set([
  'no_email_on_file',
  'no_phone_on_file',
  'recipient_unreachable',
  'provider_unavailable',
  'provider_rejected',
  'send_timeout',
  'rate_limited',
  'delivery_configuration_missing',
  'send_failed',
]);

// Provider message identifiers are stamped only in this provider-shaped,
// bounded form (`wamid.HBg…==` — base64 text with separators).
export const MESSAGE_ID_PATTERN = /^[A-Za-z0-9+/=._:-]+$/;
export const MAX_MESSAGE_ID_LENGTH = 128;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const errorJson = (error, status) => json({ ok: false, error }, status);

export const sha256Hex = async (raw) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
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

const deriveDisruptionEnvelopeKey = async (serviceRoleKey, usages) => {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(serviceRoleKey), 'HKDF', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new TextEncoder().encode('pure-smile:schedule-disruption-link-envelope:v1'),
    info: new TextEncoder().encode('notification-delivery/self-service-token'),
  }, material, { name: 'AES-GCM', length: 256 }, false, usages);
};

export const encryptDisruptionTokenEnvelope = async (token, serviceRoleKey) => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveDisruptionEnvelopeKey(serviceRoleKey, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, key, new TextEncoder().encode(token),
  );
  return `v1.${bytesToBase64Url(nonce)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
};

const decryptDisruptionTokenEnvelope = async (envelope, serviceRoleKey) => {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(envelope);
  if (!match) throw new Error('invalid_disruption_token_envelope');
  const key = await deriveDisruptionEnvelopeKey(serviceRoleKey, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(match[1]) }, key, base64UrlToBytes(match[2]),
  );
  return new TextDecoder().decode(plaintext);
};

const randomToken = () => bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

/** Constant-time string equality over both digests (no Node/Deno globals). */
const timingSafeEqualStrings = (a, b) => {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) ?? 0) ^ (b.charCodeAt(i) ?? 0);
  }
  return diff === 0;
};

const tokenMatches = async (provided, expected) => {
  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Hex(provided), sha256Hex(expected),
  ]);
  return timingSafeEqualStrings(providedDigest, expectedDigest);
};

async function readLimitedBody(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('body_too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

const bearerFrom = (authorizationHeader) => {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/.exec(authorizationHeader.trim());
  return match ? match[1].replace(/^"|"$/g, '') : null;
};

/**
 * Build the request handler with injected dependencies.
 *
 * @param {object} deps
 * @param {Record<string, string|undefined>} [deps.env] - deployment
 *   environment variables (defaults to `{}` for tests).
 * @param {typeof fetch} [deps.fetchImpl] - outbound HTTP (PostgREST only).
 * @returns {(req: Request) => Promise<Response>}
 */
export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const makeToken = deps.randomToken ?? randomToken;

  const serviceHeaders = () => ({
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    'content-type': 'application/json',
  });

  /** One PostgREST RPC call; a failure is a boundary-level 502, never an echo. */
  const callRpc = async (rpc, body) => {
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/rpc/${rpc}`,
      { method: 'POST', headers: serviceHeaders(), body: JSON.stringify(body) },
    );
    if (!response.ok) return null;
    let parsed;
    try { parsed = await response.json(); } catch { return null; }
    if (!parsed || parsed.ok !== true) return null;
    return parsed;
  };

  const depositSelfServiceUrl = async (item) => {
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointment_notifications?id=eq.${encodeURIComponent(item.id)}&select=self_service_token_envelope&limit=1`,
      { headers: serviceHeaders() },
    );
    if (!response.ok) throw new Error('deposit_link_lookup_failed');
    const rows = await response.json();
    if (!Array.isArray(rows) || !rows[0]) throw new Error('deposit_link_not_found');

    let envelope = rows[0].self_service_token_envelope;
    if (!envelope) {
      const token = makeToken();
      const stored = await callRpc('store_deposit_payment_notification_link', {
        p_notification_id: item.id,
        p_token_hash: await sha256Hex(token),
        p_token_envelope: await encryptDepositLinkToken(token, env.SUPABASE_SERVICE_ROLE_KEY),
      });
      if (!stored || typeof stored.token_envelope !== 'string') {
        throw new Error('deposit_link_store_failed');
      }
      envelope = stored.token_envelope;
    }

    const token = await decryptDepositLinkToken(envelope, env.SUPABASE_SERVICE_ROLE_KEY);
    const publicUrl = new URL(env.PUBLIC_APP_URL);
    if (publicUrl.protocol !== 'https:'
        && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)) {
      throw new Error('invalid_public_app_url');
    }
    return `${publicUrl.origin}/appointment/${encodeURIComponent(token)}`;
  };

  const dispatchDepositConfirmation = async (item) => {
    const response = await fetchImpl(
      `${String(env.SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/appointment-webhook`,
      {
        method: 'POST',
        headers: serviceHeaders(),
        body: JSON.stringify({
          delivery: 'deposit-confirmed',
          appointmentId: item.appointment_id,
          depositPaymentCycleId: item.deposit_payment_cycle_id,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return false;
    let result;
    try { result = await response.json(); } catch { return false; }
    return result?.sent === true;
  };

  const reportInternalDelivery = async (notificationId, ok) => callRpc('report_appointment_notification', {
    p_notification_id: notificationId,
    p_ok: ok,
    p_reason: ok ? null : 'provider_unavailable',
    p_max_attempts: 5,
    p_now: null,
  });

  /**
   * The claimed batch's rows are re-checked against the CURRENT appointment
   * status so n8n never receives an ineligible claim: a cancelled visit
   * owes no messages at all, a completed visit only its feedback request.
   * Dropped rows are reported back as failures so a held lease is released.
   */
  const isEligible = (item, status, disruptionCycleId, depositPaymentState, depositPaymentCycleId) => {
    if (item.type === 'reminder') {
      return (status === 'pending' || status === 'confirmed')
        && !['awaiting_payment', 'paused_for_disruption'].includes(depositPaymentState);
    }
    if (item.type === 'feedback_request') return status === 'completed';
    if (['deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request'].includes(item.type)) {
      return status === 'pending' && depositPaymentState === 'awaiting_payment'
        && typeof item.deposit_payment_cycle_id === 'string'
        && item.deposit_payment_cycle_id === depositPaymentCycleId;
    }
    if (item.type === 'deposit_approved') return depositPaymentState === 'approved'
      && item.deposit_payment_cycle_id === depositPaymentCycleId;
    if (item.type === 'deposit_rejected') return depositPaymentState === 'rejected'
      && item.deposit_payment_cycle_id === depositPaymentCycleId;
    if (item.type === 'deposit_expired') return depositPaymentState === 'expired'
      && item.deposit_payment_cycle_id === depositPaymentCycleId;
    if (item.type === 'schedule_disruption') {
      return status === 'reschedule_required'
        && typeof item.disruption_cycle_id === 'string'
        && item.disruption_cycle_id === disruptionCycleId;
    }
    if (item.type === 'schedule_disruption_correction') {
      return (status === 'confirmed' || status === 'pending')
        && typeof item.disruption_cycle_id === 'string'
        && item.disruption_cycle_id === disruptionCycleId;
    }
    return false; // future message types must be gated explicitly, never assumed deliverable
  };

  const recheckEligibility = async (items) => {
    const ids = [...new Set(items.map((i) => i.appointment_id))];
    const query = new URLSearchParams({
      id: `in.(${ids.map((id) => `"${id}"`).join(',')})`,
      select: 'id,status,disruption_cycle_id,deposit_payment_state,deposit_payment_cycle_id,phone',
    });
    const response = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/appointments?${query}`,
      { headers: serviceHeaders() },
    );
    if (!response.ok) return null;
    let rows;
    try { rows = await response.json(); } catch { return null; }
    if (!Array.isArray(rows)) return null;
    return new Map(rows.map((r) => [r.id, r]));
  };

  const narrowItem = (item) => {
    const narrowed = {};
    for (const field of RETURNS_FIELDS) narrowed[field] = item[field];
    return narrowed;
  };

  const handleClaim = async (body) => {
    const limit = body.limit;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_LIMIT)) {
      return { status: 400, body: { ok: false, error: 'invalid_limit' } };
    }
    const pLimit = typeof limit === 'number' ? limit : DEFAULT_CLAIM_LIMIT;

    // The boundary never trusts a client-provided clock and never scopes a
    // production claim to named appointments: both are fixed here.
    const claimed = await callRpc('claim_appointment_notifications', {
      p_limit: pLimit,
      p_appointment_ids: null,
      p_now: null,
    });
    if (!claimed) return { status: 502, body: { ok: false, error: 'upstream_unavailable' } };

    const items = Array.isArray(claimed.items) ? claimed.items : [];
    if (items.length === 0) return { status: 200, body: { ok: true, items: [] } };

    const statuses = await recheckEligibility(items);
    if (!statuses) return { status: 502, body: { ok: false, error: 'upstream_unavailable' } };

    const deliverable = [];
    for (const item of items) {
      const appointment = statuses.get(item.appointment_id);
      if (isEligible(
        item, appointment?.status, appointment?.disruption_cycle_id, appointment?.deposit_payment_state,
        appointment?.deposit_payment_cycle_id,
      )) {
        if (item.type === 'deposit_approved') {
          let sent = false;
          try { sent = await dispatchDepositConfirmation(item); } catch { sent = false; }
          await reportInternalDelivery(item.id, sent);
          continue;
        }
        if (item.type === 'schedule_disruption' || item.type === 'schedule_disruption_correction') {
          const common = {
            notification_id: item.id,
            delivery_id: item.id,
            booking_reference: item.booking_reference,
            patient: { name: item.patient_name, phone: item.appointment_phone },
            doctor: item.doctor,
            visit_time_local: item.visit_time_local,
          };
          if (item.type === 'schedule_disruption') {
            try {
              let envelope = item.self_service_token_envelope;
              if (!envelope) {
                const token = randomToken();
                const stored = await callRpc('store_schedule_disruption_link', {
                  p_notification_id: item.id,
                  p_token_hash: await sha256Hex(token),
                  p_token_envelope: await encryptDisruptionTokenEnvelope(
                    token, env.SUPABASE_SERVICE_ROLE_KEY,
                  ),
                });
                if (!stored || typeof stored.token_envelope !== 'string') {
                  throw new Error('disruption_link_store_failed');
                }
                envelope = stored.token_envelope;
              }
              const token = await decryptDisruptionTokenEnvelope(envelope, env.SUPABASE_SERVICE_ROLE_KEY);
              const publicUrl = new URL(env.PUBLIC_APP_URL ?? 'https://pure-smile-clinic-egypt.vercel.app');
              if (publicUrl.protocol !== 'https:'
                  && !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)) {
                throw new Error('invalid_public_app_url');
              }
              deliverable.push({
                ...common,
                event: 'appointment.schedule_disruption',
                patient_message: item.patient_message,
                self_service_url: `${publicUrl.origin}/appointment/${encodeURIComponent(token)}`,
              });
            } catch {
              await callRpc('report_appointment_notification', {
                p_notification_id: item.id,
                p_ok: false,
                p_reason: 'send_failed',
                p_max_attempts: 5,
                p_now: null,
              });
            }
          } else {
            deliverable.push({
              ...common,
              event: 'appointment.disruption_cleared',
              patient_message: item.patient_message,
            });
          }
        } else if (item.type.startsWith('deposit_')) {
          const common = {
            notification_id: item.id,
            delivery_id: item.id,
            booking_reference: item.booking_reference,
            deposit_payment_cycle_id: item.deposit_payment_cycle_id,
          };
          if (item.type === 'deposit_review_request') {
            deliverable.push({
              ...common,
              event: 'appointment.deposit_review_requested',
              patient_name: item.patient_name,
              patient: { name: item.patient_name, phone: appointment?.phone ?? null },
              doctor: item.doctor,
              deposit_amount_egp: item.deposit_amount_egp,
              deadline: item.deposit_due_at,
            });
          } else if (item.type === 'deposit_payment_instructions'
              || item.type === 'deposit_payment_reminder') {
            try {
              deliverable.push({
                ...common,
                event: item.type === 'deposit_payment_instructions'
                  ? 'appointment.deposit_payment_instructions' : 'appointment.deposit_payment_reminder',
                patient: { name: item.patient_name, phone: item.appointment_phone },
                deposit: {
                  amount_egp: item.deposit_amount_egp,
                  due_at: item.deposit_due_at,
                  payment_method: item.payment_method_name,
                  payment_account: item.payment_method_account,
                  instructions_ar: item.payment_instructions_ar,
                  instructions_en: item.payment_instructions_en,
                },
                ...(item.type === 'deposit_payment_instructions'
                  ? { self_service_url: await depositSelfServiceUrl(item) } : {}),
              });
            } catch {
              await callRpc('report_appointment_notification', {
                p_notification_id: item.id,
                p_ok: false,
                p_reason: 'send_failed',
                p_max_attempts: 5,
                p_now: null,
              });
            }
          } else {
            deliverable.push({
              ...common,
              event: `appointment.${item.type}`,
              patient: { name: item.patient_name, phone: item.appointment_phone },
              deposit_amount_egp: item.deposit_amount_egp,
            });
          }
        } else {
          deliverable.push(narrowItem(item));
        }
        continue;
      }
      // The row lost eligibility after the atomic claim; report the failure
      // so the lease is released. The report RPC has no provider-message-id
      // argument — the stamp is the only place that persists it. Best-effort:
      // the tracking row itself was already revoked by the lifecycle
      // trigger, so the report is a no-op ('non_deliverable') in the normal
      // case.
      await callRpc('report_appointment_notification', {
        p_notification_id: item.id,
        p_ok: false,
        p_reason: null,
        p_max_attempts: 5,
        p_now: null,
      });
    }
    return { status: 200, body: { ok: true, items: deliverable } };
  };

  const handleReport = async (body) => {
    const notificationId = body.notification_id;
    if (typeof notificationId !== 'string' || !UUID_PATTERN.test(notificationId)) {
      return { status: 400, body: { ok: false, error: 'invalid_notification_id' } };
    }
    if (typeof body.ok !== 'boolean') {
      return { status: 400, body: { ok: false, error: 'invalid_ok' } };
    }
    let reason = null;
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== 'string' || !ALLOWED_REASONS.has(body.reason)) {
        return { status: 400, body: { ok: false, error: 'invalid_reason' } };
      }
      reason = body.reason;
    }
    let messageId = null;
    if (body.message_id !== undefined && body.message_id !== null) {
      if (typeof body.message_id !== 'string'
          || body.message_id.length > MAX_MESSAGE_ID_LENGTH
          || !MESSAGE_ID_PATTERN.test(body.message_id)) {
        return { status: 400, body: { ok: false, error: 'invalid_message_id' } };
      }
      messageId = body.message_id;
    }

    // The exact argument set `report_appointment_notification` accepts
    // (issue #34; unchanged): the attempt budget is the RPC's production
    // default and the boundary never trusts a client-provided clock. The
    // provider message id is NOT a report argument — it is stamped
    // separately through `record_appointment_notification_provider_id`.
    const reported = await callRpc('report_appointment_notification', {
      p_notification_id: notificationId,
      p_ok: body.ok,
      p_reason: reason,
      p_max_attempts: 5,
      p_now: null,
    });
    if (!reported) return { status: 502, body: { ok: false, error: 'upstream_unavailable' } };

    let messageIdRecorded = null;
    if (body.ok && messageId) {
      // Supplementary evidence: stamp the provider id on the now-`sent` row.
      // A stamp failure (e.g. migration not yet applied) must never turn an
      // already-successful report into a client retry that would double-send.
      const stamp = await callRpc('record_appointment_notification_provider_id', {
        p_notification_id: notificationId,
        p_provider_message_id: messageId,
      });
      messageIdRecorded = stamp ? stamp.provider_message_id === messageId : false;
    }

    return {
      status: 200,
      body: {
        ok: true,
        notification: reported.notification ?? null,
        ...(messageIdRecorded === null ? {} : { message_id_recorded: messageIdRecorded }),
      },
    };
  };

  return async function handler(req) {
    if (req.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }

    const token = env.N8N_DELIVERY_TOKEN;
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY || !token) {
      return errorJson('backend_not_configured', 503);
    }

    const provided = bearerFrom(req.headers.get('authorization'));
    if (!provided || !(await tokenMatches(provided, token))) {
      return errorJson('unauthorized', 401);
    }

    if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      return errorJson('content_type_must_be_json', 415);
    }

    let parsed;
    try {
      parsed = JSON.parse(await readLimitedBody(req, MAX_BODY_BYTES));
    } catch {
      return errorJson('invalid_json', 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorJson('invalid_request', 400);
    }

    if (parsed.op === 'claim') return respond(await handleClaim(parsed));
    if (parsed.op === 'report') return respond(await handleReport(parsed));
    return errorJson('invalid_op', 400);
  };
}

const respond = (result) => json(result.body, result.status);
