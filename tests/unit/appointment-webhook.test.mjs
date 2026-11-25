// Unit tests for the appointment-webhook Edge Function handler (issue #7).
//
// The handler is a dependency-injected shared module
// (`supabase/functions/appointment-webhook/handler.js`), exercised here on
// Node 22 with mocked HTTP — no Deno, no edge runtime, no network egress, no
// n8n instance and no production credentials of any kind.
//
// Coverage:
//   * CORS/preflight handling for browser callers
//   * configuration gating (backend / webhook URL) is fail-safe `{ sent: false }`
//   * malformed webhook URL / one-sided auth header refuses delivery safely
//   * confirmed-status gating and the recent-bookings-only abuse guard
//   * secure token generation + storage (hash stored, raw token only in the
//     webhook payload)
//   * event payload: event/type, booking reference, patient name + phone,
//     e-mail only when present, doctor/service(s) display names, Cairo
//     date/time, and the self-service URL
//   * auth header forwarding without ever echoing credentials
//   * webhook failure vs. success; undelivered token dropped for retry
//   * idempotent replay and the concurrent unique- constraint race

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { makeHandler, randomToken, RECENT_WINDOW_MS, WEBHOOK_TIMEOUT_MS } = await import(
  '../../supabase/functions/appointment-webhook/handler.js'
);

const NOW = 1_700_000_000_000;

const sha256Hex = (raw) => createHash('sha256').update(raw).digest('hex');

// Minimal fake environment for a fully configured run.
const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  APPOINTMENT_WEBHOOK_URL: 'https://n8n.clinic-test.local/webhook/appointment-created',
  APPOINTMENT_WEBHOOK_AUTH_HEADER: 'x-webhook-secret',
  APPOINTMENT_WEBHOOK_AUTH_VALUE: 'test-webhook-secret-value',
  PUBLIC_APP_URL: 'https://clinic-test.local',
};

/** Build a routing fake fetch: map<selector, (init) => {status, body}> . */
const mockFetch = (routes) => {
  /** All calls recorded for assertions. */
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [selector, respond] of routes) {
      if (String(url).includes(selector)) {
        const { status = 200, body = {}, throw: doThrow = false } = respond(init, String(url)) ?? {};
        if (doThrow) throw new Error('boom');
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

const APPOINTMENT = {
  id: 'appt-1',
  status: 'confirmed',
  booking_reference: '7KQ2XH3M',
  full_name: 'Sara Mostafa',
  phone: '+201001234567',
  email: 'patient@clinic-test.local',
  doctor: 'dr-mariam-ahmed',
  service: 'teeth-cleaning',
  appointment_date: '2026-10-30',
  appointment_time: '03:30 PM',
  starts_at: '2026-10-30T13:30:00Z',
  created_at: new Date(NOW - 60_000).toISOString(), // one minute old
};

const DOCTOR_ROW = { slug: 'dr-mariam-ahmed', name_ar: 'د. مريم أحمد', name_en: 'Dr. Mariam Ahmed' };
const SERVICE_ROW = { slug: 'teeth-cleaning', name_ar: 'تنظيف الأسنان', name_en: 'Teeth Cleaning' };

/** Explicit routing table for a complete successful run. */
const successRoutes = ({
  appointments = [APPOINTMENT],
  doctors = [DOCTOR_ROW],
  services = [SERVICE_ROW],
  items = [{ service: 'teeth-cleaning', position: 0 }],
  insert = 201,
  webhook = 200,
} = {}) => [
  ['/rest/v1/appointments?', () => ({ status: 200, body: appointments })],
  ['/rest/v1/appointment_services?', () => ({ status: 200, body: items })],
  ['/rest/v1/appointment_access_tokens', (init) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    // Existence check is empty unless a test supplies its own route.
    if (method === 'GET') return { status: 200, body: [] };
    return { status: insert, body: {} };
  }],
  [`/rest/v1/doctors?`, () => ({ status: 200, body: doctors })],
  ['/rest/v1/services?', (_init, url) => {
    // One row per requested slug: `slug=eq.<service>` lookups resolve their
    // own catalog row, like the real PostgREST does.
    const slug = decodeURIComponent(String(url).match(/slug=eq\.([^&]+)/)?.[1] ?? '');
    return { status: 200, body: services.filter((s) => s.slug === slug) };
  }],
  ['https://n8n.clinic-test.local', () => ({ status: webhook, body: { ok: true } })],
];

const postRequest = (body) =>
  new Request('https://edge.appointment-webhook.invalid', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const webhookCalls = (fetchImpl) =>
  fetchImpl.calls.filter((c) => c.url.startsWith('https://n8n.clinic-test.local'));

describe('appointment-webhook handler (Node 22, mocked HTTP)', () => {
  test('CORS preflight: OPTIONS answered directly with browser headers', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(
      new Request('https://edge.appointment-webhook.invalid', { method: 'OPTIONS' }),
    );
    assert.ok(res.ok);
    assert.equal(await res.text(), 'ok');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/i);
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /content-type/i);
    assert.match(res.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.equal(fetchImpl.calls.length, 0, 'preflight triggers no backend calls');
  });

  test('method gating: non-POST/OPTIONS is refused without side effects', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(
      new Request('https://edge.appointment-webhook.invalid', { method: 'GET' }),
    );
    assert.equal(res.status, 405);
    assert.equal((await res.json()).sent, false);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('unconfigured backend stays fail-safe: { sent: false }', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: {}, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'backend_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('unconfigured webhook URL stays fail-safe: { sent: false }', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: { ...ENV, APPOINTMENT_WEBHOOK_URL: '' }, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'webhook_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('malformed webhook URL (wrong scheme / unparseable) never attempts delivery', async () => {
    for (const bad of [
      'not-a-url',
      'ftp://n8n.clinic-test.local/hook',
      'http://n8n.clinic-test.local/hook',
      'http://192.168.1.20/hook',
    ]) {
      const fetchImpl = mockFetch(successRoutes());
      const handler = makeHandler({ env: { ...ENV, APPOINTMENT_WEBHOOK_URL: bad }, fetchImpl });
      const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
      assert.equal((await res.json()).reason, 'webhook_not_configured');
      assert.equal(fetchImpl.calls.length, 0, `${bad}: no lookup, no delivery`);
    }
  });

  test('local-development HTTP webhook remains available for loopback testing', async () => {
    const routes = successRoutes();
    routes[routes.length - 1] = ['http://localhost:5678', () => ({ status: 200, body: { ok: true } })];
    const fetchImpl = mockFetch(routes);
    const handler = makeHandler({
      env: { ...ENV, APPOINTMENT_WEBHOOK_URL: 'http://localhost:5678/webhook/test' },
      fetchImpl,
      nowMs: () => NOW,
    });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).sent, true);
  });

  test('one-sided auth header (value without name) refuses delivery safely', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: { ...ENV, APPOINTMENT_WEBHOOK_AUTH_HEADER: '' }, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'webhook_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('missing appointmentId is a bad request without side effects', async () => {
    const fetchImpl = mockFetch(successRoutes());
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(postRequest({}));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).reason, 'bad_request');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('lookup failure returns { sent: false } (booking unaffected)', async () => {
    const fetchImpl = mockFetch([['/rest/v1/appointments?', () => ({ status: 500, body: { error: 'x' } })]]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'lookup_failed');
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('unknown appointment returns { sent: false } reason not_found', async () => {
    const fetchImpl = mockFetch([['/rest/v1/appointments?', () => ({ status: 200, body: [] })]]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'not_found');
  });

  test('non-confirmed appointment is never delivered (not_confirmable)', async () => {
    const fetchImpl = mockFetch(successRoutes({ appointments: [{ ...APPOINTMENT, status: 'cancelled' }] }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'not_confirmable');
    assert.equal(fetchImpl.calls.length, 1, 'only the lookup happened');
  });

  test('deposit-pending appointment is not sent to the booking webhook; the payment queue owns it', async () => {
    const pending = {
      ...APPOINTMENT,
      status: 'pending',
      deposit_payment_state: 'awaiting_payment',
      deposit_amount_egp: 175,
      deposit_due_at: new Date(NOW + 3_600_000).toISOString(),
      payment_method_name_snapshot: 'InstaPay',
      payment_method_account_snapshot: 'pure-smile@example',
      payment_instructions_ar_snapshot: 'حوّل العربون ثم احتفظ بالإيصال.',
      payment_instructions_en_snapshot: 'Send the deposit and keep the receipt.',
    };
    const fetchImpl = mockFetch(successRoutes({ appointments: [pending] }));
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.deepEqual(await res.json(), { sent: false, reason: 'payment_instructions_queued' });
    assert.equal(webhookCalls(fetchImpl).length, 0);
    assert.equal(fetchImpl.calls.some((call) => call.url.includes('appointment_access_tokens')), false,
      'the payment-instructions notification creates the patient link, not this handler');
  });

  test('deposit confirmation requires the service role and delivers one durable confirmed event with a secure link', async () => {
    const cycleId = '11111111-1111-4111-8111-111111111111';
    const eventRow = {
      id: 'event-confirmed-1',
      appointment_id: APPOINTMENT.id,
      event_type: 'appointment.confirmed',
      deposit_payment_cycle_id: cycleId,
      payload: {
        event_id: `appointment.confirmed:${APPOINTMENT.booking_reference}:${cycleId}`,
        event: 'appointment.confirmed',
        type: 'appointment.confirmed',
        booking_reference: APPOINTMENT.booking_reference,
        status: 'confirmed',
        schedule: { starts_at: APPOINTMENT.starts_at, timezone: 'Africa/Cairo' },
      },
      attempts: 0,
      status: 'pending',
      claimed_at: null,
      self_service_token_envelope: null,
    };
    const tokenRows = [];
    const webhookEvents = [];
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method ?? 'GET').toUpperCase();
      if (target.includes('/rest/v1/appointment_webhook_events?')) {
        if (method === 'GET') return new Response(JSON.stringify([eventRow]), { status: 200 });
        const body = JSON.parse(init.body);
        Object.assign(eventRow, body);
        if (body.status === 'processing') eventRow.attempts = body.attempts;
        return new Response(JSON.stringify([{ id: eventRow.id }]), { status: 200 });
      }
      if (target.includes('/rest/v1/appointment_access_tokens?token_hash=')) {
        const hash = new URL(target).searchParams.get('token_hash')?.replace(/^eq\./, '');
        return new Response(JSON.stringify(tokenRows.filter((row) => row.token_hash === hash)), { status: 200 });
      }
      if (target.endsWith('/rest/v1/appointment_access_tokens') && method === 'POST') {
        tokenRows.push(JSON.parse(init.body));
        return new Response('{}', { status: 201 });
      }
      if (target.startsWith(ENV.APPOINTMENT_WEBHOOK_URL)) {
        webhookEvents.push(JSON.parse(init.body));
        return new Response('{}', { status: 200 });
      }
      throw new Error(`unexpected fetch: ${target}`);
    };
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      nowMs: () => NOW,
      randomToken: () => 'confirmed-link-0123456789abcdefghijklmnop',
    });
    const internalRequest = (authorization) => new Request('https://edge.appointment-webhook.invalid', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ delivery: 'deposit-confirmed', appointmentId: APPOINTMENT.id, depositPaymentCycleId: cycleId }),
    });

    const denied = await handler(internalRequest('Bearer wrong-service-key'));
    assert.equal(denied.status, 401);
    assert.equal(webhookEvents.length, 0);

    const response = await handler(internalRequest(`Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`));
    assert.deepEqual(await response.json(), { sent: true, delivered: 1, failed: 0 });
    assert.equal(eventRow.status, 'sent');
    assert.equal(eventRow.claimed_at, null);
    assert.equal(webhookEvents.length, 1);
    assert.equal(webhookEvents[0].event, 'appointment.confirmed');
    assert.equal(webhookEvents[0].event_id, eventRow.payload.event_id);
    assert.equal(webhookEvents[0].self_service.url,
      `${ENV.PUBLIC_APP_URL}/appointment/confirmed-link-0123456789abcdefghijklmnop`);
    assert.equal(webhookEvents[0].self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');
    assert.deepEqual(tokenRows, [{
      token_hash: sha256Hex('confirmed-link-0123456789abcdefghijklmnop'),
      appointment_id: APPOINTMENT.id,
      is_primary: false,
    }]);

    const replay = await handler(internalRequest(`Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`));
    assert.deepEqual(await replay.json(), { sent: true, delivered: 0, failed: 0 });
    assert.equal(webhookEvents.length, 1, 'a replay recognizes the committed event without sending twice');
  });

  test('abuse guard: only recent bookings may trigger delivery', async () => {
    const fetchImpl = mockFetch(successRoutes({
      appointments: [{ ...APPOINTMENT, created_at: new Date(NOW - RECENT_WINDOW_MS - 60_000).toISOString() }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'too_late');
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('delivery success: hash-only token, one webhook POST with the full booking event', async () => {
    const TOKEN = 'unit-test-fixed-self-service-token-0123456789abcdefg';
    const fetchImpl = mockFetch(successRoutes());
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => TOKEN, nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).sent, true);

    // Token insert: hashed, never raw; scoped to the appointment.
    const insert = fetchImpl.calls.find(
      (c) => c.url.includes('appointment_access_tokens') && String(c.init.method ?? '').toUpperCase() === 'POST',
    );
    const insertBody = JSON.parse(insert.init.body);
    assert.equal(insertBody.token_hash, sha256Hex(TOKEN), 'stored value is the SHA-256 hash of the token');
    assert.ok(!insert.init.body.includes(TOKEN), 'raw token is never stored server-side');

    // Webhook POST: URL, auth header, and the minimal useful booking event.
    const [call] = webhookCalls(fetchImpl);
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers['x-webhook-secret'], ENV.APPOINTMENT_WEBHOOK_AUTH_VALUE);
    const rawBody = call.init.body;
    assert.ok(!rawBody.includes(ENV.APPOINTMENT_WEBHOOK_AUTH_VALUE), 'credentials are never echoed in payloads');
    const event = JSON.parse(rawBody);
    assert.equal(event.event_id, `appointment.created:${APPOINTMENT.booking_reference}`);
    assert.equal(call.init.headers['Idempotency-Key'], event.event_id,
      'the stable event id lets the receiver deduplicate ambiguous retries');
    assert.equal(JSON.stringify(call.init.body).includes('test-service-role-key'), false,
      'the service-role key never leaves the boundary');
    assert.equal(event.event, 'appointment.created');
    assert.equal(event.type, 'appointment.created');
    assert.equal(event.booking_reference, APPOINTMENT.booking_reference);
    assert.equal(event.status, 'confirmed');
    assert.equal(event.patient.name, APPOINTMENT.full_name);
    assert.equal(event.patient.phone, APPOINTMENT.phone);
    assert.equal(event.patient.email, APPOINTMENT.email, 'e-mail included when present');
    assert.equal(event.doctor.slug, DOCTOR_ROW.slug);
    assert.equal(event.doctor.name_en, DOCTOR_ROW.name_en);
    assert.equal(event.doctor.name_ar, DOCTOR_ROW.name_ar);
    assert.deepEqual(event.services, [SERVICE_ROW], 'itemized services with bilingual display names');
    assert.equal(event.schedule.starts_at, APPOINTMENT.starts_at);
    assert.equal(event.schedule.local_date, APPOINTMENT.appointment_date);
    assert.equal(event.schedule.local_time, APPOINTMENT.appointment_time);
    assert.equal(event.schedule.timezone, 'Africa/Cairo');
    const link = `${ENV.PUBLIC_APP_URL}/appointment/${TOKEN}`;
    assert.equal(event.self_service.url, link, 'self-service URL carries the raw token only to the webhook');
  });

  test('e-mail-absent patient: event still delivered (WhatsApp keys off the phone)', async () => {
    const fetchImpl = mockFetch(successRoutes({ appointments: [{ ...APPOINTMENT, email: null }] }));
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).sent, true);
    const event = JSON.parse(webhookCalls(fetchImpl)[0].init.body);
    assert.equal('email' in event.patient, false, 'no empty e-mail field is exposed');
    assert.equal(event.patient.phone, APPOINTMENT.phone);
  });

  test('legacy single-service appointment falls back to the appointment service column', async () => {
    const fetchImpl = mockFetch(successRoutes({ items: [] }));
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    const event = JSON.parse(webhookCalls(fetchImpl)[0].init.body);
    assert.deepEqual(event.services, [SERVICE_ROW], 'legacy service column resolves the same shape');
  });

  test('multi-service appointment lists services in booking order with bilingual names', async () => {
    const rows = [
      { slug: 'teeth-cleaning', name_ar: 'تنظيف الأسنان', name_en: 'Teeth Cleaning' },
      { slug: 'checkup', name_ar: 'كشف', name_en: 'Checkup' },
    ];
    const fetchImpl = mockFetch(successRoutes({
      items: [{ service: 'teeth-cleaning', position: 0 }, { service: 'checkup', position: 1 }],
      services: rows,
    }));
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    const event = JSON.parse(webhookCalls(fetchImpl)[0].init.body);
    assert.deepEqual(event.services, rows, 'both services, snapshot order, bilingual names');
  });

  test('webhook endpoint failure: { sent: false } reason webhook_failed, undelivered token dropped', async () => {
    const tokens = [];
    let webhookPosts = 0;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_services?', () => ({ status: 200, body: [{ service: 'teeth-cleaning' }] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') return { status: 200, body: tokens.map((token_hash) => ({ token_hash })) };
        if (method === 'POST') {
          tokens.push(JSON.parse(init.body).token_hash);
          return { status: 201, body: {} };
        }
        if (method === 'DELETE') {
          tokens.length = 0;
          return { status: 204, body: {} };
        }
        return { status: 200, body: {} };
      }],
      [`/rest/v1/doctors?`, () => ({ status: 200, body: [DOCTOR_ROW] })],
      [`/rest/v1/services?`, () => ({ status: 200, body: [SERVICE_ROW] })],
      ['https://n8n.clinic-test.local', () => {
        webhookPosts += 1;
        return { status: webhookPosts === 1 ? 503 : 200, body: { ok: webhookPosts === 2 } };
      }],
    ]);
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      randomToken: () => 'webhook-retry-token-0123456789abcdefghij',
      nowMs: () => NOW,
    });

    const failed = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await failed.json()).reason, 'webhook_failed');
    assert.equal(tokens.length, 0, 'undelivered token is not left live');

    const retried = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await retried.json()).sent, true);
    assert.equal(tokens.length, 1);
    assert.equal(webhookPosts, 2, 'exactly the retry needed, not an extra event');
  });

  test('webhook network error/timeout: { sent: false } reason webhook_failed, credentials never leak', async () => {
    const tokens = [];
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_services?', () => ({ status: 200, body: [] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') return { status: 200, body: tokens.map((token_hash) => ({ token_hash })) };
        if (method === 'POST') {
          tokens.push(JSON.parse(init.body).token_hash);
          return { status: 201, body: {} };
        }
        if (method === 'DELETE') {
          tokens.length = 0;
          return { status: 204, body: {} };
        }
        return { status: 200, body: {} };
      }],
      [`/rest/v1/doctors?`, () => ({ status: 200, body: [DOCTOR_ROW] })],
      [`/rest/v1/services?`, () => ({ status: 200, body: [SERVICE_ROW] })],
      ['https://n8n.clinic-test.local', () => ({ throw: true })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    const body = await res.json();
    assert.equal(body.reason, 'webhook_failed', 'the raw error text never crosses the boundary');
    assert.equal(JSON.stringify(body).includes('boom'), false, 'no provider error text leaks');
    assert.equal(tokens.length, 0, 'undelivered token is not left live');
  });

  test('repeat delivery is idempotent: one token and one webhook event', async () => {
    const tokens = [];
    let webhookPosts = 0;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_services?', () => ({ status: 200, body: [{ service: 'teeth-cleaning' }] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') return { status: 200, body: tokens.map((token_hash) => ({ token_hash })) };
        if (method === 'POST') {
          tokens.push(JSON.parse(init.body).token_hash);
          return { status: 201, body: {} };
        }
        return { status: 204, body: {} };
      }],
      [`/rest/v1/doctors?`, () => ({ status: 200, body: [DOCTOR_ROW] })],
      [`/rest/v1/services?`, () => ({ status: 200, body: [SERVICE_ROW] })],
      ['https://n8n.clinic-test.local', () => {
        webhookPosts += 1;
        return { status: 200, body: { ok: true } };
      }],
    ]);
    let n = 0;
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      randomToken: () => `replay-token-${++n}-0123456789abcdef`,
      nowMs: () => NOW,
    });

    const first = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    const second = await handler(postRequest({ appointmentId: APPOINTMENT.id }));

    assert.equal((await first.json()).sent, true);
    assert.equal((await second.json()).sent, true);
    assert.equal(tokens.length, 1, 'replay does not mint another usable token');
    assert.equal(webhookPosts, 1, 'replay does not post another booking event');
    assert.equal(
      fetchImpl.calls.filter((c) => c.url.includes('appointment_access_tokens') && String(c.init.method ?? 'GET').toUpperCase() === 'POST').length,
      1,
    );
  });

  test('unique-constraint loser does not post or keep a second token', async () => {
    let webhookPosts = 0;
    let concurrentTokenExists = false;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_services?', () => ({ status: 200, body: [] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') return { status: 200, body: concurrentTokenExists ? [{ token_hash: 'winner-hash' }] : [] };
        if (method === 'POST') {
          concurrentTokenExists = true;
          return { status: 409, body: { code: '23505', message: 'duplicate key value' } };
        }
        return { status: 204, body: {} };
      }],
      [`/rest/v1/doctors?`, () => ({ status: 200, body: [DOCTOR_ROW] })],
      [`/rest/v1/services?`, () => ({ status: 200, body: [SERVICE_ROW] })],
      ['https://n8n.clinic-test.local', () => {
        webhookPosts += 1;
        return { status: 200, body: { ok: true } };
      }],
    ]);
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      randomToken: () => 'loser-token-0123456789abcdefghijklmnop',
      nowMs: () => NOW,
    });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).sent, true);
    assert.equal(webhookPosts, 0, 'the request that lost the unique race does not deliver');
    assert.equal(
      fetchImpl.calls.filter((c) => c.url.includes('appointment_access_tokens') && String(c.init.method ?? 'GET').toUpperCase() === 'POST').length,
      1,
    );
    assert.ok(
      !fetchImpl.calls.some((c) => String(c.init.method ?? '').toUpperCase() === 'DELETE'),
      'the rejected insert is not a stored token to delete',
    );
  });

  test('token insert failure: { sent: false } reason token_failed, no webhook call', async () => {
    const fetchImpl = mockFetch(successRoutes({ insert: 400 }));
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'token_failed');
    assert.equal(webhookCalls(fetchImpl).length, 0);
  });

  test('outbound POST carries the bounded timeout signal (webhookTimeoutMs)', async () => {
    const fetchImpl = mockFetch(successRoutes());
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      randomToken: () => 't'.repeat(43),
      nowMs: () => NOW,
      webhookTimeoutMs: 1234,
    });
    await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    const [call] = webhookCalls(fetchImpl);
    assert.ok(call.init.signal, 'the delivery call is cancellable (AbortSignal)');
  });

  test('reschedule events include a retry-stable secure self-service link and cutoff policy', async () => {
    const patientToken = 'p'.repeat(43);
    const eventRow = {
      id: 'event-reschedule-1',
      appointment_id: APPOINTMENT.id,
      event_type: 'appointment.rescheduled',
      payload: {
        event_id: 'appointment.rescheduled:7KQ2XH3M:event-1',
        event: 'appointment.rescheduled',
        type: 'appointment.rescheduled',
        booking_reference: APPOINTMENT.booking_reference,
        schedule: { starts_at: '2026-11-06T13:30:00Z', timezone: 'Africa/Cairo' },
      },
      attempts: 0,
      self_service_token_envelope: null,
    };
    const tokenRows = [];
    const webhookEvents = [];
    const calls = [];
    let failFirstDelivery = true;
    let tokenGenerationCount = 0;
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method ?? 'GET').toUpperCase();
      calls.push({ target, method, body: init.body });
      if (target.includes('/rest/v1/appointment_webhook_events?') && method === 'GET') {
        return new Response(JSON.stringify([eventRow]), { status: 200 });
      }
      if (target.includes('/rest/v1/appointment_webhook_events?id=')) {
        if (method === 'PATCH') {
          const body = JSON.parse(init.body);
          if (body.status === 'processing') eventRow.attempts += 1;
          Object.assign(eventRow, body);
          return new Response(JSON.stringify([{ id: eventRow.id }]), { status: 200 });
        }
      }
      if (target.includes('/rest/v1/appointment_access_tokens?token_hash=')) {
        const hash = new URL(target).searchParams.get('token_hash')?.replace(/^eq\./, '');
        const found = tokenRows.filter((row) => row.token_hash === hash);
        return new Response(JSON.stringify(found), { status: 200 });
      }
      if (target.endsWith('/rest/v1/appointment_access_tokens') && method === 'POST') {
        tokenRows.push(JSON.parse(init.body));
        return new Response('{}', { status: 201 });
      }
      if (target.startsWith('https://n8n.clinic-test.local')) {
        webhookEvents.push(JSON.parse(init.body));
        const status = failFirstDelivery ? 503 : 200;
        failFirstDelivery = false;
        return new Response('{}', { status });
      }
      throw new Error(`unexpected fetch: ${target}`);
    };
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      nowMs: () => NOW,
      randomToken: () => `fresh-link-${++tokenGenerationCount}-0123456789abcdef`,
    });
    const request = () => postRequest({ delivery: 'changes', appointmentId: APPOINTMENT.id, token: patientToken });

    const first = await handler(request());
    assert.deepEqual(await first.json(), { sent: false, delivered: 0, failed: 1 });
    assert.equal(webhookEvents.length, 1, JSON.stringify(calls));
    const firstEvent = webhookEvents[0];
    assert.match(firstEvent.self_service.url, /^https:\/\/clinic-test\.local\/appointment\//);
    assert.equal(firstEvent.self_service.reschedule_until, 'visit start (Africa/Cairo)');
    assert.equal(firstEvent.self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');
    assert.equal(firstEvent.schedule.starts_at, '2026-11-06T13:30:00Z');
    assert.ok(!JSON.stringify(firstEvent).includes(patientToken));
    assert.ok(eventRow.self_service_token_envelope);
    assert.ok(!eventRow.self_service_token_envelope.includes('fresh-link-1'));
    const retryEnvelope = eventRow.self_service_token_envelope;
    assert.deepEqual(tokenRows, [{
      token_hash: sha256Hex('fresh-link-1-0123456789abcdef'),
      appointment_id: APPOINTMENT.id,
      is_primary: false,
    }]);

    const second = await handler(request());
    assert.deepEqual(await second.json(), { sent: true, delivered: 1, failed: 0 });
    assert.equal(tokenGenerationCount, 1, 'retry decrypts the same token instead of minting a different URL');
    assert.equal(webhookEvents.length, 2);
    assert.equal(webhookEvents[1].self_service.url, firstEvent.self_service.url);
    assert.equal(webhookEvents[1].event_id, firstEvent.event_id);
    assert.equal(eventRow.self_service_token_envelope, null,
      'discard encrypted link material once the webhook acknowledges delivery');
    assert.equal(tokenGenerationCount, 1, 'the saved retry envelope was used before being cleared');
    assert.ok(retryEnvelope, 'the failed attempt retained its encrypted token for retry');
  });

  test('default webhook timeout constant is bounded (8 seconds)', () => {
    assert.equal(WEBHOOK_TIMEOUT_MS, 8000);
  });

  test('default token generator: 43-char URL-safe, 32 bytes of entropy, unique', () => {
    const seen = new Set();
    for (let i = 0; i < 500; i++) {
      const t = randomToken();
      assert.match(t, /^[A-Za-z0-9_-]{43}$/, 'base64url of 32 bytes, un-padded');
      seen.add(t);
    }
    assert.equal(seen.size, 500, 'tokens are unique (non-guessable)');
  });

  describe('verification.requested delivery (issue #123, spec #122)', () => {
    const VERIFICATION_ID = '9f1d2a3b-1111-4222-8333-444455556666';
    const verificationRequest = (overrides = {}) => postRequest({
      delivery: 'verification',
      appointmentId: APPOINTMENT.id,
      verificationId: VERIFICATION_ID,
      code: '482913',
      expiresAt: new Date(NOW + 600_000).toISOString(),
      ...overrides,
    });

    test('delivers the verification.requested event with the raw code, phone, and idempotency key', async () => {
      const fetchImpl = mockFetch(successRoutes());
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(verificationRequest());
      assert.equal((await res.json()).sent, true);

      assert.equal(fetchImpl.calls.filter((c) => c.url.includes('appointment_access_tokens')).length, 0,
        'verification delivery mints no self-service token');
      const webhookCall = webhookCalls(fetchImpl)[0];
      assert.ok(webhookCall, 'the event must be posted to the configured endpoint');
      const event = JSON.parse(webhookCall.init.body);
      assert.equal(event.event_id, `verification.requested:${VERIFICATION_ID}`);
      assert.equal(event.event, 'verification.requested');
      assert.equal(event.type, 'verification.requested');
      assert.equal(event.booking_reference, APPOINTMENT.booking_reference);
      assert.equal(event.patient.phone, APPOINTMENT.phone);
      assert.equal(event.verification.code, '482913');
      assert.equal(event.verification.expires_at, new Date(NOW + 600_000).toISOString());
      assert.equal(event.occurred_at, new Date(NOW).toISOString());
      assert.equal(webhookCall.init.headers['Idempotency-Key'], `verification.requested:${VERIFICATION_ID}`);
      assert.equal(webhookCall.init.headers['x-webhook-secret'], ENV.APPOINTMENT_WEBHOOK_AUTH_VALUE);
      // The raw code never leaks anywhere except the delivered event payload.
      assert.ok(!JSON.stringify(fetchImpl.calls.filter((c) => !c.url.startsWith('https://n8n')).map((c) => c.init?.body ?? '')).includes('482913'));
    });

    test('confirmed-status gating without the recent-booking window: an old confirmed booking still delivers', async () => {
      const oldBooking = { ...APPOINTMENT, created_at: new Date(NOW - 86_400_000).toISOString() };
      const fetchImpl = mockFetch(successRoutes({ appointments: [oldBooking] }));
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(verificationRequest());
      assert.equal((await res.json()).sent, true,
        'a code request is patient-driven, not booking-creation-driven — no recent window applies');
    });

    test('non-confirmed appointment refuses delivery fail-safe', async () => {
      const fetchImpl = mockFetch(successRoutes({ appointments: [{ ...APPOINTMENT, status: 'cancelled' }] }));
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(verificationRequest());
      const result = await res.json();
      assert.equal(result.sent, false);
      assert.equal(result.reason, 'not_confirmable');
      assert.equal(webhookCalls(fetchImpl).length, 0);
    });

    test('malformed request (bad shape / missing code) answers 400 without any lookup', async () => {
      for (const body of [
        { delivery: 'verification', appointmentId: APPOINTMENT.id },
        { delivery: 'verification', appointmentId: APPOINTMENT.id, code: '48291' },
        { delivery: 'verification', appointmentId: APPOINTMENT.id, code: '482913x' },
        { delivery: 'verification', appointmentId: '', code: '482913' },
      ]) {
        const fetchImpl = mockFetch(successRoutes());
        const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
        const res = await handler(postRequest(body));
        assert.equal(res.status, 400);
        assert.equal((await res.json()).reason, 'bad_request');
        assert.equal(fetchImpl.calls.length, 0, `${JSON.stringify(body)}: no backend calls`);
      }
    });

    test('webhook failure and timeout stay fail-safe: { sent: false }', async () => {
      const failing = mockFetch([...successRoutes().slice(0, 1),
        ['https://n8n.clinic-test.local', () => ({ status: 500, body: {} })]]);
      const handler = makeHandler({ env: ENV, fetchImpl: failing, nowMs: () => NOW });
      let res = await handler(verificationRequest());
      assert.deepEqual(await res.json(), { sent: false, reason: 'webhook_failed' });

      const throwing = mockFetch([
        ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
        ['https://n8n.clinic-test.local', () => ({ throw: true })],
      ]);
      res = await makeHandler({ env: ENV, fetchImpl: throwing, nowMs: () => NOW })(verificationRequest());
      assert.deepEqual(await res.json(), { sent: false, reason: 'webhook_failed' });
    });
  });
});
