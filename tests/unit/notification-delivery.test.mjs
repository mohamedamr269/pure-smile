// Unit tests for the notification-delivery Edge Function boundary (issue #35).
//
// This IS the seam n8n uses: the tests issue real handler requests with the
// exact `op: claim` / `op: report` shapes the workflow sends, authenticated
// with a worker token that is NOT a Supabase key. Everything behind the seam
// is injected: the PostgREST calls run against a routing fake and the
// WhatsApp provider is never touched at all — no Deno, no edge runtime, no
// network egress, no real messages, no real credentials.
//
// Coverage:
//   * request/auth validation (method, bearer token, content type, bodies)
//   * claim contract: full-argument RPC forwarding, narrow response fields,
//     eligibility re-check at the boundary (cancelled visit / unfinished
//     visit / completed visit)
//   * report contract: forwarding shape, reason-code allowlist, provider
//     message id validation + stamping, upstream failure handling
//   * no clinical data, no e-mail, no raw provider errors, no service-role
//     key ever leaves the boundary

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { makeHandler, RETURNS_FIELDS, ALLOWED_REASONS, encryptDisruptionTokenEnvelope } = await import(
  '../../supabase/functions/notification-delivery/handler.js'
);
const { encryptDepositLinkToken, decryptDepositLinkToken } = await import(
  '../../supabase/functions/_shared/deposit-link-envelope.js'
);

const WORKER_TOKEN = 'test-worker-token';
const SERVICE_KEY = 'test-service-role-key';
const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  N8N_DELIVERY_TOKEN: WORKER_TOKEN,
  PUBLIC_APP_URL: 'https://clinic-test.local',
};

const NOTIFICATION_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const APPOINTMENT_ID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';

/** A claimed item exactly as the tracking RPC (issue #34) returns it. */
const CLAIM_ITEM = {
  id: NOTIFICATION_ID,
  appointment_id: APPOINTMENT_ID,
  type: 'reminder',
  scheduled_for: '2026-11-05T07:00:00+00:00',
  attempt_count: 1,
  appointment_email: 'patient@example.test',
  appointment_phone: '+201234567890',
  patient_name: 'Test Patient',
  visit_start: '2026-11-05T09:00:00Z',
  visit_end: '2026-11-05T09:30:00Z',
};

/**
 * Routing fake fetch matching on URL substrings, recording every call's
 * URL, headers, and parsed body.
 */
const mockFetch = (routes) => {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      init,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    for (const [selector, respond] of routes) {
      if (String(url).includes(selector)) {
        const { status = 200, body = {} } = respond(calls.length, calls) ?? {};
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    throw new Error(`unexpected fetch: ${String(url)}`);
  };
  impl.calls = calls;
  return impl;
};

const rpcCalls = (fetchImpl, rpc) =>
  fetchImpl.calls.filter((c) => c.url.includes(`/rpc/${rpc}`));

const boundaryRequest = (handler, body, { token = WORKER_TOKEN, contentType = 'application/json' } = {}) => {
  const headers = {};
  if (token !== null) headers.authorization = token.startsWith('Bearer') ? token : `Bearer ${token}`;
  if (contentType !== null) headers['content-type'] = contentType;
  return handler(
    new Request('https://edge.notification-delivery.invalid', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
};

/** Standard claim routes: one claimed reminder whose visit is still active. */
const claimRoutes = ({ claimItems = [CLAIM_ITEM], statuses = [{ id: APPOINTMENT_ID, status: 'confirmed' }] } = {}) => [
  ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, code: null, items: claimItems } })],
  ['/rest/v1/appointments?', () => ({ status: 200, body: statuses })],
  // A dropped claim's lease-release report: the tracking row is already
  // revoked, so the RPC answers non_deliverable.
  ['/rpc/report_appointment_notification', () => ({ status: 200, body: { ok: false, code: 'non_deliverable' } })],
];

describe('notification-delivery boundary (Node 22, mocked HTTP)', () => {
  test('request validation: non-POST is refused without touching anything', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(new Request('https://edge.invalid', { method: 'GET' }));
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error, 'method_not_allowed');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('request validation: unconfigured boundary answers 503 before auth', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY }, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'backend_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('auth: missing, malformed, and wrong bearer tokens are all 401', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    for (const token of [null, 'Token abc', `Bearer ${WORKER_TOKEN.slice(0, -1)}X`]) {
      const res = await boundaryRequest(handler, { op: 'claim' }, { token });
      assert.equal(res.status, 401, `token variant ${JSON.stringify(token)} must be refused`);
      assert.equal((await res.json()).error, 'unauthorized');
    }
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('request validation: JSON content type and parseable bodies only', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const wrongType = await boundaryRequest(handler, { op: 'claim' }, { contentType: 'text/plain' });
    assert.equal(wrongType.status, 415);
    assert.equal((await wrongType.json()).error, 'content_type_must_be_json');

    const badJson = await boundaryRequest(handler, '{"op": "claim"', {});
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'invalid_json');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('request validation: unknown ops are refused', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    for (const body of [{}, { op: 'purge' }, { op: 'select', query: 'appointments' }]) {
      const res = await boundaryRequest(handler, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error, 'invalid_op');
    }
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('claim contract: full-argument RPC call, never a client clock or scope', async () => {
    const fetchImpl = mockFetch(claimRoutes());
    const handler = makeHandler({ env: ENV, fetchImpl });
    // Extra fields (incl. a client-supplied clock and scope) are ignored,
    // not forwarded.
    const res = await boundaryRequest(handler, { op: 'claim', limit: 20, p_now: 'evil', p_appointment_ids: 'all' });
    assert.equal(res.status, 200);
    const claim = rpcCalls(fetchImpl, 'claim_appointment_notifications')[0];
    assert.deepEqual(claim.body, {
      p_limit: 20,
      p_appointment_ids: null,
      p_now: null,
    });
    assert.equal(claim.init.headers.apikey, SERVICE_KEY);
    assert.equal(claim.init.headers.Authorization, `Bearer ${SERVICE_KEY}`);
  });

  test('claim contract: invalid limit is refused without an RPC call', async () => {
    const fetchImpl = mockFetch(claimRoutes());
    const handler = makeHandler({ env: ENV, fetchImpl });
    for (const limit of [0, -1, 51, 2.5, '20']) {
      const res = await boundaryRequest(handler, { op: 'claim', limit });
      assert.equal(res.status, 400, JSON.stringify(limit));
      assert.equal((await res.json()).error, 'invalid_limit');
    }
    assert.equal(rpcCalls(fetchImpl, 'claim_appointment_notifications').length, 0);
  });

  test('claim contract: n8n receives ONLY the fields needed to send a message', async () => {
    const fetchImpl = mockFetch(claimRoutes());
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    const { ok, items } = await res.json();
    assert.equal(ok, true);
    assert.equal(items.length, 1);
    assert.deepEqual(Object.keys(items[0]).sort(), [...RETURNS_FIELDS].sort());
    // Never the e-mail address (not a WhatsApp destination), never delivery
    // bookkeeping, never clinical data.
    assert.equal(items[0].appointment_email, undefined);
    assert.equal(items[0].scheduled_for, undefined);
    assert.equal(items[0].attempt_count, undefined);
    assert.equal(items[0].visit_end, undefined);
    assert.equal(items[0].appointment_phone, CLAIM_ITEM.appointment_phone);
    assert.equal(items[0].patient_name, CLAIM_ITEM.patient_name);
  });

  test('claim re-check: a cancelled appointment is dropped and reported back unsendable', async () => {
    const fetchImpl = mockFetch(claimRoutes({ statuses: [{ id: APPOINTMENT_ID, status: 'cancelled' }] }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.deepEqual((await res.json()).items, [], 'a cancelled visit is never handed out as a reminder');
    const report = rpcCalls(fetchImpl, 'report_appointment_notification')[0];
    assert.ok(report, 'the ineligible claim is reported so its lease is released');
    assert.equal(report.body.p_notification_id, NOTIFICATION_ID);
    assert.equal(report.body.p_ok, false);
    assert.equal(report.body.p_reason, null);
  });

  test('claim re-check: feedback stays unsendable before completion', async () => {
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [{ ...CLAIM_ITEM, type: 'feedback_request' }],
      statuses: [{ id: APPOINTMENT_ID, status: 'pending' }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.deepEqual((await res.json()).items, [], 'an unfinished visit is never handed a feedback request');
  });

  test('claim re-check: a completed visit keeps its feedback request', async () => {
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [{ ...CLAIM_ITEM, type: 'feedback_request' }],
      statuses: [{ id: APPOINTMENT_ID, status: 'completed' }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await res.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].type, 'feedback_request');
    assert.equal(rpcCalls(fetchImpl, 'report_appointment_notification').length, 0);
  });

  test('deposit approval is dispatched to the appointment webhook and never returned as a patient queue item', async () => {
    const cycleId = '11111111-1111-4111-8111-111111111111';
    const notificationId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c70';
    const appointmentId = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5f70';
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: {
        ok: true,
        items: [{ id: notificationId, appointment_id: appointmentId, type: 'deposit_approved', deposit_payment_cycle_id: cycleId }],
      } })],
      ['/rest/v1/appointments?', () => ({ status: 200, body: [{
        id: appointmentId, status: 'confirmed', deposit_payment_state: 'approved', deposit_payment_cycle_id: cycleId,
      }] })],
      ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: {
        ok: true, notification: { id: notificationId, status: 'sent' },
      } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await response.json();

    assert.deepEqual(items, [], 'approval is a webhook confirmation, not a second queue message');
    const dispatch = fetchImpl.calls.find((call) => call.url.includes('/functions/v1/appointment-webhook'));
    assert.ok(dispatch);
    assert.equal(dispatch.init.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.deepEqual(dispatch.body, {
      delivery: 'deposit-confirmed', appointmentId, depositPaymentCycleId: cycleId,
    });
    const report = rpcCalls(fetchImpl, 'report_appointment_notification').at(-1);
    assert.equal(report.body.p_notification_id, notificationId);
    assert.equal(report.body.p_ok, true);
  });

  test('deposit payment instructions carry one retry-stable secure self-service URL', async () => {
    const TOKEN = 'deposit-link-token-0123456789abcdefghijklmnop';
    const envelope = await encryptDepositLinkToken(TOKEN, SERVICE_KEY);
    const cycleId = '11111111-1111-4111-8111-111111111111';
    const event = {
      ...CLAIM_ITEM,
      type: 'deposit_payment_instructions',
      deposit_payment_cycle_id: cycleId,
      booking_reference: 'QVFTDJWJ',
      deposit_amount_egp: 175,
      deposit_due_at: '2026-11-22T12:00:00Z',
      payment_method_name: 'InstaPay',
      payment_method_account: 'clinic@example.test',
      payment_instructions_ar: 'تعليمات الدفع',
      payment_instructions_en: 'Payment instructions',
    };
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, items: [event] } })],
      ['/rest/v1/appointments?', () => ({ status: 200, body: [{
        id: APPOINTMENT_ID, status: 'pending', deposit_payment_state: 'awaiting_payment',
        deposit_payment_cycle_id: cycleId,
      }] })],
      ['/rest/v1/appointment_notifications?', () => ({ status: 200, body: [{
        self_service_token_envelope: envelope, self_service_token_hash: 'f'.repeat(64),
      }] })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await response.json();

    assert.equal(items.length, 1);
    assert.equal(items[0].event, 'appointment.deposit_payment_instructions');
    assert.equal(items[0].self_service_url, `https://clinic-test.local/appointment/${TOKEN}`);
    assert.ok(!JSON.stringify(items[0]).includes(envelope));
    assert.equal(fetchImpl.calls.some((call) => call.url.includes('/rpc/store_deposit_payment_notification_link')), false,
      'an existing encrypted token is reused on retries');
  });

  test('first deposit-instructions claim stores only a hash and encrypted link envelope', async () => {
    const TOKEN = 'first-deposit-link-0123456789abcdefghijkl';
    const cycleId = '11111111-1111-4111-8111-111111111111';
    const event = {
      ...CLAIM_ITEM,
      type: 'deposit_payment_instructions',
      deposit_payment_cycle_id: cycleId,
      booking_reference: 'QVFTDJWJ',
      deposit_amount_egp: 175,
      deposit_due_at: '2026-11-22T12:00:00Z',
    };
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, items: [event] } })],
      ['/rest/v1/appointments?', () => ({ status: 200, body: [{
        id: APPOINTMENT_ID, status: 'pending', deposit_payment_state: 'awaiting_payment',
        deposit_payment_cycle_id: cycleId,
      }] })],
      ['/rest/v1/appointment_notifications?', () => ({ status: 200, body: [{ self_service_token_envelope: null }] })],
      ['/rpc/store_deposit_payment_notification_link', (_callCount, calls) => {
        const call = calls.find((entry) => entry.url.includes('/rpc/store_deposit_payment_notification_link'));
        return { status: 200, body: { ok: true, token_envelope: call.body.p_token_envelope } };
      }],
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: {
        ok: true, notification: { id: event.id, status: 'sent' },
      } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => TOKEN });
    const response = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await response.json();

    assert.equal(items[0].self_service_url, `https://clinic-test.local/appointment/${TOKEN}`);
    const stored = rpcCalls(fetchImpl, 'store_deposit_payment_notification_link')[0].body;
    assert.equal(stored.p_notification_id, event.id);
    assert.equal(stored.p_token_hash, createHash('sha256').update(TOKEN).digest('hex'));
    assert.notEqual(stored.p_token_envelope, TOKEN);
    assert.equal(await decryptDepositLinkToken(stored.p_token_envelope, SERVICE_KEY), TOKEN);
    assert.ok(!JSON.stringify(stored).includes(TOKEN));
  });

  test('deposit events use stable queue identity and expose only their approved message fields', async () => {
    const instructionsToken = 'deposit-instructions-link-0123456789abcdef';
    const instructionsEnvelope = await encryptDepositLinkToken(instructionsToken, SERVICE_KEY);
    const depositEvents = [
      ['deposit_payment_instructions', 'awaiting_payment'],
      ['deposit_payment_reminder', 'awaiting_payment'],
      ['deposit_review_request', 'awaiting_payment'],
      ['deposit_rejected', 'rejected'],
      ['deposit_expired', 'expired'],
    ].map(([type, paymentState], index) => ({
      ...CLAIM_ITEM,
      id: `a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c${String(index).padStart(2, '0')}`,
      appointment_id: `b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5${String(index).padStart(3, '0')}`,
      type,
      deposit_payment_cycle_id: '11111111-1111-4111-8111-111111111111',
      deposit_payment_state: paymentState,
      booking_reference: 'QVFTDJWJ',
      deposit_amount_egp: 175,
      deposit_due_at: '2026-11-22T12:00:00Z',
      payment_method_name: 'InstaPay',
      payment_method_account: 'clinic@example.test',
      payment_instructions_ar: 'تعليمات الدفع',
      payment_instructions_en: 'Payment instructions',
      doctor: { slug: 'dr-example', name_en: 'Dr Example', name_ar: 'د. مثال' },
      internal_review_reason: 'must never be returned',
    }));
    const statuses = depositEvents.map((item) => ({
      id: item.appointment_id,
      status: ['deposit_rejected', 'deposit_expired'].includes(item.type) ? 'cancelled' : 'pending',
      deposit_payment_state: item.deposit_payment_state,
      deposit_payment_cycle_id: item.deposit_payment_cycle_id,
      phone: CLAIM_ITEM.appointment_phone,
    }));
    const routes = claimRoutes({ claimItems: depositEvents, statuses });
    routes.push(['/rest/v1/appointment_notifications?', () => ({ status: 200, body: [
      { self_service_token_envelope: instructionsEnvelope },
    ] })]);
    const fetchImpl = mockFetch(routes);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await response.json();

    assert.equal(items.length, depositEvents.length);
    assert.deepEqual(items.map((item) => item.delivery_id), depositEvents.map((item) => item.id));
    assert.deepEqual(items.map((item) => item.event), [
      'appointment.deposit_payment_instructions', 'appointment.deposit_payment_reminder',
      'appointment.deposit_review_requested',
      'appointment.deposit_rejected', 'appointment.deposit_expired',
    ]);
    assert.deepEqual(items[0], {
      notification_id: depositEvents[0].id,
      delivery_id: depositEvents[0].id,
      deposit_payment_cycle_id: depositEvents[0].deposit_payment_cycle_id,
      event: 'appointment.deposit_payment_instructions',
      booking_reference: 'QVFTDJWJ',
      patient: { name: CLAIM_ITEM.patient_name, phone: CLAIM_ITEM.appointment_phone },
      deposit: {
        amount_egp: 175,
        due_at: '2026-11-22T12:00:00Z',
        payment_method: 'InstaPay',
        payment_account: 'clinic@example.test',
        instructions_ar: 'تعليمات الدفع',
        instructions_en: 'Payment instructions',
      },
      self_service_url: `https://clinic-test.local/appointment/${instructionsToken}`,
    });
    assert.deepEqual(items[2], {
      notification_id: depositEvents[2].id,
      delivery_id: depositEvents[2].id,
      deposit_payment_cycle_id: depositEvents[2].deposit_payment_cycle_id,
      event: 'appointment.deposit_review_requested',
      booking_reference: 'QVFTDJWJ',
      patient_name: CLAIM_ITEM.patient_name,
      patient: { name: CLAIM_ITEM.patient_name, phone: CLAIM_ITEM.appointment_phone },
      doctor: { slug: 'dr-example', name_en: 'Dr Example', name_ar: 'د. مثال' },
      deposit_amount_egp: 175,
      deadline: '2026-11-22T12:00:00Z',
    });
    assert.ok(items.every((item) => !JSON.stringify(item).includes('internal_review_reason')));
    assert.deepEqual(items[2].patient, {
      name: CLAIM_ITEM.patient_name,
      phone: CLAIM_ITEM.appointment_phone,
    });
  });

  test('deposit instructions, reminder, and review request are withheld after payment leaves awaiting state', async () => {
    for (const type of ['deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request']) {
      const event = { ...CLAIM_ITEM, type, deposit_payment_state: 'awaiting_payment', deposit_payment_cycle_id: '11111111-1111-4111-8111-111111111111' };
      const fetchImpl = mockFetch(claimRoutes({
        claimItems: [event],
        statuses: [{ id: APPOINTMENT_ID, status: 'confirmed', deposit_payment_state: 'approved', deposit_payment_cycle_id: event.deposit_payment_cycle_id }],
      }));
      const handler = makeHandler({ env: ENV, fetchImpl });
      const response = await boundaryRequest(handler, { op: 'claim' });
      assert.deepEqual((await response.json()).items, [], `${type} should be suppressed after approval`);
      assert.equal(rpcCalls(fetchImpl, 'report_appointment_notification')[0].body.p_ok, false);
    }
  });

  test('a deposit event from an old payment cycle is reported unsendable', async () => {
    const event = {
      ...CLAIM_ITEM,
      type: 'deposit_review_request',
      deposit_payment_state: 'awaiting_payment',
      deposit_payment_cycle_id: '11111111-1111-4111-8111-111111111111',
    };
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [event],
      statuses: [{
        id: APPOINTMENT_ID,
        status: 'pending',
        deposit_payment_state: 'awaiting_payment',
        deposit_payment_cycle_id: '22222222-2222-4222-8222-222222222222',
      }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await boundaryRequest(handler, { op: 'claim' });
    assert.deepEqual((await response.json()).items, []);
    assert.equal(rpcCalls(fetchImpl, 'report_appointment_notification')[0].body.p_ok, false);
  });

  test('the ordinary pre-visit reminder is suppressed while a deposit or disruption is unresolved', async () => {
    for (const paymentState of ['awaiting_payment', 'paused_for_disruption']) {
      const fetchImpl = mockFetch(claimRoutes({
        statuses: [{ id: APPOINTMENT_ID, status: 'pending', deposit_payment_state: paymentState }],
      }));
      const handler = makeHandler({ env: ENV, fetchImpl });
      const response = await boundaryRequest(handler, { op: 'claim' });
      assert.deepEqual((await response.json()).items, [], `ordinary reminder suppressed for ${paymentState}`);
      assert.equal(rpcCalls(fetchImpl, 'report_appointment_notification')[0].body.p_ok, false);
    }
  });

  test('claim re-check: multiple claims across appointments each get their own status', async () => {
    const second = 'c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f';
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [
        { ...CLAIM_ITEM, type: 'feedback_request' },
        { ...CLAIM_ITEM, appointment_id: second },
      ],
      statuses: [
        { id: APPOINTMENT_ID, status: 'completed' },
        { id: second, status: 'cancelled' },
      ],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    const { items } = await res.json();
    assert.deepEqual(items.map((i) => i.type), ['feedback_request']);
    const report = rpcCalls(fetchImpl, 'report_appointment_notification')[0];
    assert.equal(report.body.p_notification_id, CLAIM_ITEM.id);
  });

  test('schedule disruption claim returns a minimal event payload with one stable delivery id and a secure link', async () => {
    const cycleId = 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f';
    const token = 'a'.repeat(43);
    const envelope = await encryptDisruptionTokenEnvelope(token, SERVICE_KEY);
    const event = {
      ...CLAIM_ITEM,
      type: 'schedule_disruption',
      disruption_cycle_id: cycleId,
      booking_reference: 'AB23CDEF',
      doctor: { slug: 'dr-mariam-ahmed', name_ar: 'د. مريم أحمد' },
      visit_time_local: '2026-12-03 04:30 PM',
      patient_message: 'Your appointment needs to be rescheduled because the doctor is unavailable.',
      // This is an internal schedule-exception reason and must never escape.
      internal_reason: 'private leave details',
    };
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, items: [event] } })],
      ['/rest/v1/appointments?', () => ({ status: 200, body: [{
        id: APPOINTMENT_ID, status: 'reschedule_required', disruption_cycle_id: cycleId,
      }] })],
      ['/rpc/store_schedule_disruption_link', () => ({ status: 200, body: {
        ok: true, code: null, token_envelope: envelope,
      } })],
    ]);
    const handler = makeHandler({ env: { ...ENV, PUBLIC_APP_URL: 'https://clinic.example.test/' }, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.items.length, 1);
    assert.deepEqual(body.items[0], {
      notification_id: NOTIFICATION_ID,
      delivery_id: NOTIFICATION_ID,
      event: 'appointment.schedule_disruption',
      booking_reference: 'AB23CDEF',
      patient: { name: CLAIM_ITEM.patient_name, phone: CLAIM_ITEM.appointment_phone },
      doctor: event.doctor,
      visit_time_local: event.visit_time_local,
      patient_message: event.patient_message,
      self_service_url: `https://clinic.example.test/appointment/${token}`,
    });
    assert.ok(!JSON.stringify(body).includes('private leave details'));
    assert.deepEqual(fetchImpl.calls.map((call) => new URL(call.url).pathname), [
      '/rest/v1/rpc/claim_appointment_notifications',
      '/rest/v1/appointments',
      '/rest/v1/rpc/store_schedule_disruption_link',
    ], 'the function only calls Supabase and delegates message delivery to n8n');
  });

  test('reclaiming a disruption notice reuses its delivery identity and self-service URL', async () => {
    const cycleId = 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f';
    const token = 'b'.repeat(43);
    const envelope = await encryptDisruptionTokenEnvelope(token, SERVICE_KEY);
    const event = {
      ...CLAIM_ITEM,
      type: 'schedule_disruption',
      disruption_cycle_id: cycleId,
      booking_reference: 'AB23CDEF',
      doctor: { slug: 'dr-mariam-ahmed', name_ar: 'د. مريم أحمد' },
      visit_time_local: '2026-12-03 04:30 PM',
      patient_message: 'Your appointment needs to be rescheduled because the doctor is unavailable.',
    };
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, items: [event] } })],
      ['/rest/v1/appointments?', () => ({ status: 200, body: [{
        id: APPOINTMENT_ID, status: 'reschedule_required', disruption_cycle_id: cycleId,
      }] })],
      ['/rpc/store_schedule_disruption_link', () => ({ status: 200, body: {
        ok: true, code: null, token_envelope: envelope,
      } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const first = await (await boundaryRequest(handler, { op: 'claim' })).json();
    const second = await (await boundaryRequest(handler, { op: 'claim' })).json();
    assert.equal(first.items[0].delivery_id, second.items[0].delivery_id);
    assert.equal(first.items[0].self_service_url, second.items[0].self_service_url);
    assert.equal(rpcCalls(fetchImpl, 'store_schedule_disruption_link').length, 2);
  });

  test('a cleared disruption returns a minimal correction with no self-service link', async () => {
    const cycleId = 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f';
    const event = {
      ...CLAIM_ITEM,
      type: 'schedule_disruption_correction',
      disruption_cycle_id: cycleId,
      booking_reference: 'AB23CDEF',
      doctor: { slug: 'dr-mariam-ahmed', name_ar: 'د. مريم أحمد' },
      visit_time_local: '2026-12-03 04:30 PM',
      patient_message: 'لم يعد موعدك متأثرًا. يُرجى الاحتفاظ بموعدك الأصلي.',
      self_service_token_envelope: 'must-not-leak',
    };
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [event],
      statuses: [{ id: APPOINTMENT_ID, status: 'confirmed', disruption_cycle_id: cycleId }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.items, [{
      notification_id: NOTIFICATION_ID,
      delivery_id: NOTIFICATION_ID,
      booking_reference: 'AB23CDEF',
      patient: { name: CLAIM_ITEM.patient_name, phone: CLAIM_ITEM.appointment_phone },
      doctor: event.doctor,
      visit_time_local: event.visit_time_local,
      event: 'appointment.disruption_cleared',
      patient_message: event.patient_message,
    }]);
    assert.ok(!JSON.stringify(body).includes('must-not-leak'));
    assert.equal(fetchImpl.calls.length, 2, 'no link-storage or provider request is made for a correction');
  });

  test('claim re-check drops stale disruption and correction events after resolution or a newer cycle', async () => {
    const cycleId = 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f';
    const event = {
      ...CLAIM_ITEM,
      type: 'schedule_disruption',
      disruption_cycle_id: cycleId,
      booking_reference: 'AB23CDEF',
      doctor: { slug: 'dr-mariam-ahmed', name_ar: 'د. مريم أحمد' },
      visit_time_local: '2026-12-03 04:30 PM',
      patient_message: 'Generic schedule disruption.',
    };
    const fetchImpl = mockFetch(claimRoutes({
      claimItems: [event],
      statuses: [{ id: APPOINTMENT_ID, status: 'confirmed', disruption_cycle_id: cycleId }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.deepEqual((await res.json()).items, []);
    assert.equal(rpcCalls(fetchImpl, 'report_appointment_notification')[0].body.p_reason, null);
  });

  test('claim failure: an upstream database error is a 502 that leaks nothing', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 500, body: { message: `role ${SERVICE_KEY} failed` } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error, 'upstream_unavailable');
    assert.ok(!JSON.stringify(body).includes(SERVICE_KEY), 'the service-role key never leaves the boundary');
  });

  test('report contract: success forwards EXACTLY the RPC report arguments and stamps the provider id', async () => {
    const providerMessageId = 'wamid.HBgLMjAxMDA0NzU3NDUBFQIAEhggNzFENzdBODM2NTJCRA==';
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({
        status: 200,
        body: { ok: true, code: null, notification: { id: NOTIFICATION_ID, status: 'sent', attempt_count: 1 } },
      })],
      ['/rpc/record_appointment_notification_provider_id', () => ({
        status: 200,
        body: { ok: true, code: null, provider_message_id: providerMessageId },
      })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: providerMessageId });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.notification.status, 'sent');
    assert.equal(body.message_id_recorded, true);
    const report = rpcCalls(fetchImpl, 'report_appointment_notification')[0];
    // Regression: `report_appointment_notification` accepts EXACTLY these
    // five arguments (issue #34 signatures, unchanged) — an extra key like a
    // provider message id would make PostgREST reject the call and the
    // delivery outcome would never be recorded. The stamp is the only place
    // a provider id is persisted.
    assert.deepEqual(report.body, {
      p_notification_id: NOTIFICATION_ID,
      p_ok: true,
      p_reason: null,
      p_max_attempts: 5,
      p_now: null,
    });
    const stamp = rpcCalls(fetchImpl, 'record_appointment_notification_provider_id')[0];
    assert.deepEqual(stamp.body, {
      p_notification_id: NOTIFICATION_ID,
      p_provider_message_id: providerMessageId,
    });
  });

  test('report contract: a success without provider id performs no stamp', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: { ok: true, code: null, notification: { id: NOTIFICATION_ID, status: 'sent' } } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: true });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal('message_id_recorded' in body, false);
    assert.equal(rpcCalls(fetchImpl, 'record_appointment_notification_provider_id').length, 0);
  });

  test('report contract: failures forward the safe reason, never a stamp', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({
        status: 200,
        body: { ok: true, code: null, notification: { id: NOTIFICATION_ID, status: 'pending', next_retry_at: '2026-11-01T10:05:00Z' } },
      })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, {
      op: 'report', notification_id: NOTIFICATION_ID, ok: false, reason: 'recipient_unreachable',
    });
    assert.equal(res.status, 200);
    const report = rpcCalls(fetchImpl, 'report_appointment_notification')[0];
    assert.equal(report.body.p_ok, false);
    assert.equal(report.body.p_reason, 'recipient_unreachable');
    assert.equal(rpcCalls(fetchImpl, 'record_appointment_notification_provider_id').length, 0);
  });

  test('report validation: raw provider text, bad ids, and bad booleans never reach the database', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const cases = [
      [{ op: 'report', notification_id: NOTIFICATION_ID, ok: false, reason: 'provider error for +201234567890: SMTP down' }, 400, 'invalid_reason'],
      [{ op: 'report', notification_id: NOTIFICATION_ID, ok: false, reason: 'send_failed;  extra' }, 400, 'invalid_reason'],
      [{ op: 'report', notification_id: 'not-a-uuid', ok: true }, 400, 'invalid_notification_id'],
      [{ op: 'report', notification_id: NOTIFICATION_ID, ok: 'yes' }, 400, 'invalid_ok'],
      [{ op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: 'bad id!' }, 400, 'invalid_message_id'],
      [{ op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: 'x'.repeat(129) }, 400, 'invalid_message_id'],
    ];
    for (const [body, expectedStatus, expectedError] of cases) {
      const res = await boundaryRequest(handler, body);
      assert.equal(res.status, expectedStatus, JSON.stringify(body));
      assert.equal((await res.json()).error, expectedError);
    }
    assert.equal(fetchImpl.calls.length, 0, 'invalid reports touch nothing');
  });

  test('report validation: every allowlisted reason is accepted; unknown ones are not', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: { ok: true, code: null, notification: {} } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    for (const reason of ALLOWED_REASONS) {
      const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: false, reason });
      assert.equal(res.status, 200, reason);
    }
    // A WhatsApp-irrelevant but RPC-accepted code stays accepted at the
    // boundary: the allowlist is exactly the database's contract.
    assert.ok(ALLOWED_REASONS.has('no_email_on_file'));
  });

  test('report failure: an upstream error is a 502, and no stamp is attempted', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({ status: 404, body: { message: 'missing function' } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: 'wamid.abc' });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'upstream_unavailable');
    assert.equal(rpcCalls(fetchImpl, 'record_appointment_notification_provider_id').length, 0);
  });

  test('a stamp failure after a successful report still answers 200 (never retried as a send)', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: { ok: true, code: null, notification: { id: NOTIFICATION_ID, status: 'sent' } } })],
      ['/rpc/record_appointment_notification_provider_id', () => ({ status: 500, body: { message: 'boom' } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: 'wamid.abc' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.message_id_recorded, false, 'the delivery is reported even when the supplementary stamp fails');
  });

  test('regression: the report call carries ONLY the five accepted arguments (never a provider id)', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/report_appointment_notification', () => ({ status: 200, body: { ok: true, code: null, notification: { id: NOTIFICATION_ID, status: 'sent' } } })],
      ['/rpc/record_appointment_notification_provider_id', () => ({ status: 200, body: { ok: true, code: null, provider_message_id: 'wamid.abc' } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'report', notification_id: NOTIFICATION_ID, ok: true, message_id: 'wamid.abc' });
    assert.equal(res.status, 200);
    const report = rpcCalls(fetchImpl, 'report_appointment_notification')[0];
    assert.deepEqual(Object.keys(report.body).sort(), [
      'p_max_attempts', 'p_notification_id', 'p_now', 'p_ok', 'p_reason',
    ]);
    assert.ok(!JSON.stringify(report.body).includes('provider_message_id'),
      'the report RPC has no provider-message-id argument; the stamp RPC persists it');
    // The stamp is still issued with the id.
    const stamp = rpcCalls(fetchImpl, 'record_appointment_notification_provider_id')[0];
    assert.deepEqual(stamp.body, {
      p_notification_id: NOTIFICATION_ID,
      p_provider_message_id: 'wamid.abc',
    });
  });

  test('regression: the ineligible-claim cleanup report carries ONLY the accepted arguments', async () => {
    const fetchImpl = mockFetch(claimRoutes({ statuses: [{ id: APPOINTMENT_ID, status: 'cancelled' }] }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).items, []);
    const reports = rpcCalls(fetchImpl, 'report_appointment_notification');
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0].body, {
      p_notification_id: NOTIFICATION_ID,
      p_ok: false,
      p_reason: null,
      p_max_attempts: 5,
      p_now: null,
    });
  });

  test('an empty claim answers immediately without the eligibility re-check', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/claim_appointment_notifications', () => ({ status: 200, body: { ok: true, code: null, items: [] } })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await boundaryRequest(handler, { op: 'claim' });
    assert.deepEqual((await res.json()).items, []);
    assert.equal(fetchImpl.calls.length, 1, 'no appointment reads for an empty batch');
  });
});
