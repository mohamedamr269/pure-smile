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
        return new Response(
          // 204/304 carry no body by definition; a body would throw.
          status === 204 || status === 304 ? null : JSON.stringify(body),
          { status, headers: { 'content-type': 'application/json' } },
        );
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

  describe('change-event delivery with self_service (issue #166)', () => {
    const APPT_ID = '11111111-2222-4333-8444-555555555555';
    const LINK_TOKEN = 'link-token-0123456789abcdefghijklmnopqr';
    const SESSION_TOKEN = 'session-token-0123456789abcdefghijkqrstuvwxyz';
    const CUTOFFS = {
      reschedule_until: 'visit start (Africa/Cairo)',
      cancel_until: '3 hours before visit start (Africa/Cairo)',
    };

    const rescheduledPayload = (overrides = {}) => ({
      event_id: 'appointment.rescheduled:7KQ2XH3M:9e9e9e9e-1111-4222-8333-444455556666',
      event: 'appointment.rescheduled',
      type: 'appointment.rescheduled',
      booking_reference: '7KQ2XH3M',
      status: 'confirmed',
      patient: { name: 'Sara Mostafa', phone: '+201001234567' },
      doctor: DOCTOR_ROW,
      services: [SERVICE_ROW],
      previous_schedule: {
        starts_at: '2026-10-30T13:30:00Z', local_date: '2026-10-30',
        local_time: '03:30 PM', timezone: 'Africa/Cairo',
      },
      schedule: {
        starts_at: '2026-11-05T10:00:00Z', local_date: '2026-11-05',
        local_time: '12:00 PM', timezone: 'Africa/Cairo',
      },
      occurred_at: '2026-11-01T08:00:00.000Z',
      ...overrides,
    });

    const changeRequest = (body, extraHeaders = {}) =>
      new Request('https://edge.appointment-webhook.invalid', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify({ delivery: 'changes', ...body }),
      });

    /** Stateful routes for one change-delivery run. `tokenHash` mirrors the
     *  single live `appointment_access_tokens` row (null = none); rotation
     *  and minted-token drops mutate it like PostgREST would. The first
     *  `insertFailures` token mints fail with `tokenInsert` (a later POST
     *  succeeds), so a restore-after-failed-rotate can be modelled. */
    const changeRoutes = ({
      eventRows,
      appointmentStatus = 'confirmed',
      tokenHash: initialTokenHash = null,
      tokenInsert = 201,
      insertFailures = 0,
      webhook = 200,
      user = { id: 'staff-user-0000-0000-0000-000000000000' },
      userOk = true,
    } = {}) => {
      let tokenHash = initialTokenHash;
      const state = { tokenHash, insertBodies: [], tokenDeletes: [], insertFailuresRemaining: insertFailures };
      const routes = [
        ['/rest/v1/appointments?id=eq.', (_init, url) => {
          // The delivery-time status guard reads the CURRENT status.
          if (String(url).includes('&select=id,status')) {
            return { status: 200, body: [{ id: APPT_ID, status: appointmentStatus }] };
          }
          return { status: 200, body: [] };
        }],
        ['/rest/v1/appointment_webhook_events?', (init, url) => {
          const method = String(init.method ?? 'GET').toUpperCase();
          if (method === 'GET') {
            state.eventsQuery = url;
            return { status: 200, body: eventRows };
          }
          if (method === 'PATCH') {
            if (String(url).includes('status=eq.processing')) return { status: 204, body: {} };
            // The compare-and-set claim answers with the claimed row.
            return { status: 200, body: eventRows };
          }
          return { status: 200, body: {} };
        }],
        ['/rest/v1/appointment_access_tokens', (init, url) => {
          const method = String(init.method ?? 'GET').toUpperCase();
          if (method === 'GET') {
            return { status: 200, body: tokenHash ? [{ token_hash: tokenHash }] : [] };
          }
          if (method === 'DELETE') {
            state.tokenDeletes.push(url);
            tokenHash = null;
            return { status: 204, body: {} };
          }
          if (method === 'POST') {
            const body = JSON.parse(init.body);
            state.insertBodies.push(body);
            if (state.insertFailuresRemaining > 0) {
              state.insertFailuresRemaining -= 1;
              return { status: tokenInsert, body: {} };
            }
            tokenHash = body.token_hash;
            return { status: 201, body: {} };
          }
          return { status: 200, body: {} };
        }],
        ['/auth/v1/user', () => (userOk ? { status: 200, body: user } : { status: 401, body: {} })],
        ['https://n8n.clinic-test.local', () => ({ status: webhook, body: { ok: true } })],
      ];
      routes.state = state;
      return routes;
    };

    test('link-driven reschedule: the in-hand token builds the URL, nothing is rotated', async () => {
      const row = {
        id: 'evt-1',
        appointment_id: APPT_ID,
        attempts: 0,
        payload: rescheduledPayload(),
      };
      const routes = changeRoutes({
        eventRows: [row],
        tokenHash: sha256Hex(LINK_TOKEN),
      });
      const fetchImpl = mockFetch(routes);
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(changeRequest({ token: LINK_TOKEN }));
      const result = await res.json();

      assert.deepEqual(result, { sent: true, delivered: 1, failed: 0 });
      assert.match(
        routes.state.eventsQuery ?? '',
        /authorization_hash=eq\.[0-9a-f]{64}/,
        'the patient credential hash authorizes the events query',
      );
      assert.equal(routes.state.insertBodies.length, 0, 'no token is minted for a link-driven change');
      assert.equal(routes.state.tokenDeletes.length, 0, 'no token is rotated for a link-driven change');

      const [call] = webhookCalls(fetchImpl);
      const event = JSON.parse(call.init.body);
      assert.equal(event.event_id, row.payload.event_id);
      assert.equal(call.init.headers['Idempotency-Key'], event.event_id,
        'the change event keeps its stable delivery identity');
      assert.equal(event.self_service.url, `${ENV.PUBLIC_APP_URL}/appointment/${LINK_TOKEN}`,
        'the URL is built from the token the patient already holds');
      assert.deepEqual(
        { reschedule_until: event.self_service.reschedule_until, cancel_until: event.self_service.cancel_until },
        CUTOFFS,
      );
      assert.equal(event.schedule.starts_at, row.payload.schedule.starts_at,
        'the updated schedule rides unchanged');
      assert.deepEqual(event.previous_schedule, row.payload.previous_schedule);

      // The raw token appears ONLY in the delivered webhook body.
      const otherBodies = fetchImpl.calls
        .filter((c) => !c.url.startsWith('https://n8n'))
        .map((c) => String(c.init?.body ?? ''));
      assert.ok(otherBodies.every((body) => !body.includes(LINK_TOKEN)),
        'the raw credential never enters any stored or forwarded request body');
    });

    test('session-driven reschedule: delivery rotates the hash-only token and delivers the fresh link', async () => {
      const row = {
        id: 'evt-2',
        appointment_id: APPT_ID,
        attempts: 0,
        // The QUEUED payload (what persists in the table) has no self_service.
        payload: rescheduledPayload(),
      };
      const routes = changeRoutes({
        eventRows: [row],
        tokenHash: 'existing-link-token-hash-not-the-session',
      });
      const fetchImpl = mockFetch(routes);
      const MINTED = 'minted-token-0123456789abcdefghijklmnopqrstuv';
      const handler = makeHandler({
        env: ENV, fetchImpl, randomToken: () => MINTED, nowMs: () => NOW,
      });
      const res = await handler(changeRequest({ token: SESSION_TOKEN }));
      const result = await res.json();

      assert.deepEqual(result, { sent: true, delivered: 1, failed: 0 });
      assert.equal(routes.state.insertBodies.length, 1, 'exactly one fresh token row');
      assert.deepEqual(routes.state.insertBodies[0], {
        token_hash: sha256Hex(MINTED),
        appointment_id: APPT_ID,
      }, 'the mint stores hash + appointment only, never the raw material');
      assert.equal(routes.state.tokenDeletes.length, 1, 'the old link row is rotated away');

      const [call] = webhookCalls(fetchImpl);
      const event = JSON.parse(call.init.body);
      assert.equal(event.self_service.url, `${ENV.PUBLIC_APP_URL}/appointment/${MINTED}`,
        'the delivered link carries the freshly minted token');
      assert.deepEqual(
        { reschedule_until: event.self_service.reschedule_until, cancel_until: event.self_service.cancel_until },
        CUTOFFS,
      );
      assert.ok(!JSON.stringify(row.payload).includes('self_service'),
        'the queued payload stays credential-free');

      const otherBodies = fetchImpl.calls
        .filter((c) => !c.url.startsWith('https://n8n'))
        .map((c) => String(c.init?.body ?? ''));
      assert.ok(otherBodies.every((body) => !body.includes(MINTED)),
        'the minted raw token exists only inside the delivered event');
    });

    test('staff-driven reschedule: bearer authorization, rotation, and the delivered link', async () => {
      const row = {
        id: 'evt-3',
        appointment_id: APPT_ID,
        attempts: 0,
        payload: rescheduledPayload(),
      };
      const routes = changeRoutes({ eventRows: [row], tokenHash: 'some-live-link-hash' });
      const fetchImpl = mockFetch(routes);
      const handler = makeHandler({
        env: ENV, fetchImpl, randomToken: () => 's'.repeat(43), nowMs: () => NOW,
      });
      const res = await handler(changeRequest({}, { authorization: `Bearer ${'J'.repeat(36)}` }));
      const result = await res.json();

      assert.deepEqual(result, { sent: true, delivered: 1, failed: 0 });
      assert.match(routes.state.eventsQuery ?? '', /actor_user_id=eq\./,
        'staff deliveries filter by the authenticated actor');
      assert.ok(!(routes.state.eventsQuery ?? '').includes('authorization_hash=eq.'));
      assert.equal(routes.state.insertBodies.length, 1, 'staff-driven delivery rotates the token');

      const [call] = webhookCalls(fetchImpl);
      const event = JSON.parse(call.init.body);
      assert.equal(event.self_service.url, `${ENV.PUBLIC_APP_URL}/appointment/${'s'.repeat(43)}`);
    });

    test('cancelled-after-reschedule: the event still delivers, without a link and without rotation', async () => {
      const row = {
        id: 'evt-4',
        appointment_id: APPT_ID,
        attempts: 0,
        payload: rescheduledPayload(),
      };
      const routes = changeRoutes({ eventRows: [row], appointmentStatus: 'cancelled', tokenHash: null });
      const fetchImpl = mockFetch(routes);
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(changeRequest({ token: SESSION_TOKEN }));
      const result = await res.json();

      assert.deepEqual(result, { sent: true, delivered: 1, failed: 0 });
      assert.equal(routes.state.insertBodies.length, 0, 'a cancelled visit gets no fresh token');
      assert.equal(routes.state.tokenDeletes.length, 0);
      const event = JSON.parse(webhookCalls(fetchImpl)[0].init.body);
      assert.equal('self_service' in event, false,
        'there is nothing left for a cancelled patient to manage');
    });

    test('no usable link (mint failure): the event is held back AND the patient keeps the old link', async () => {
      const row = {
        id: 'evt-5',
        appointment_id: APPT_ID,
        attempts: 0,
        payload: rescheduledPayload(),
      };
      const routes = changeRoutes({
        eventRows: [row],
        tokenHash: 'old-live-hash',
        tokenInsert: 400,
        insertFailures: 1,
      });
      const fetchImpl = mockFetch(routes);
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(changeRequest({ token: SESSION_TOKEN }));
      const result = await res.json();

      assert.deepEqual(result, { sent: false, delivered: 0, failed: 1 });
      assert.equal(webhookCalls(fetchImpl).length, 0,
        'a schedule update the patient can never act on is not delivered');
      const statusWrite = fetchImpl.calls.find((c) => String(c.url).includes('status=eq.processing'));
      assert.deepEqual(JSON.parse(statusWrite.init.body), { status: 'failed', sent_at: null },
        'the held-back event stays queued for a later retry');

      // A failed rotate is undone: the live hash captured before the delete
      // is re-inserted, so the patient never loses a working link to a
      // backend error.
      const restorePost = routes.state.insertBodies.find((b) => b.token_hash === 'old-live-hash');
      assert.ok(restorePost, 'the live hash is restored after the failed mint');
      assert.equal(routes.state.tokenHash, 'old-live-hash',
        'the appointment keeps exactly its previous working credential');
      assert.ok(routes.state.insertBodies.every((b) => !('raw' in b)),
        'only hash + appointment are ever sent');
    });

    test('partial delivery failure: a minted token whose event was delivered stays live, a full failure drops it', async () => {
      const firstRow = {
        id: 'evt-6', appointment_id: APPT_ID, attempts: 0,
        payload: rescheduledPayload({ event_id: 'appointment.rescheduled:7KQ2XH3M:aaaa' }),
      };
      const secondRow = {
        id: 'evt-7', appointment_id: APPT_ID, attempts: 0,
        payload: rescheduledPayload({ event_id: 'appointment.rescheduled:7KQ2XH3M:bbbb' }),
      };

      // Two queued events, the endpoint refuses everything: the minted
      // token is dropped so a later retry can mint exactly once.
      const failing = changeRoutes({ eventRows: [firstRow, secondRow], tokenHash: 'old-hash', webhook: 500 });
      const failingFetch = mockFetch(failing);
      await makeHandler({
        env: ENV, fetchImpl: failingFetch, randomToken: () => 'f'.repeat(43), nowMs: () => NOW,
      })(changeRequest({ token: SESSION_TOKEN }));
      assert.deepEqual(failing.state.tokenDeletes.length >= 2, true,
        'the rotate + the undelivered-token drop are both deletes');
      assert.ok(
        failingFetch.calls.some((c) => String(c.url).includes('token_hash=eq.') && String(c.init?.method ?? '').toUpperCase() === 'DELETE'),
        'the minted (undelivered) token row is dropped by hash',
      );

      // One of two delivers: the minted token stays (the clinic holds that link).
      const partial = changeRoutes({ eventRows: [firstRow, secondRow], tokenHash: 'old-hash', webhook: 200 });
      const partialFetch = mockFetch(partial);
      await makeHandler({
        env: ENV, fetchImpl: partialFetch, randomToken: () => 'k'.repeat(43), nowMs: () => NOW,
      })(changeRequest({ token: SESSION_TOKEN }));
      assert.equal(webhookCalls(partialFetch).length, 2,
        'both queued events carry the same freshly minted link (one rotation per batch)');
      const drops = partialFetch.calls.filter(
        (c) => String(c.url).includes('token_hash=eq.') && String(c.init?.method ?? '').toUpperCase() === 'DELETE',
      );
      assert.equal(drops.length, 0, 'a delivered link is never dropped');
    });

    test('cancelled change events deliver unchanged and never touch the token rows', async () => {
      const row = {
        id: 'evt-8',
        appointment_id: APPT_ID,
        attempts: 0,
        payload: {
          event_id: 'appointment.cancelled:7KQ2XH3M:cccc',
          event: 'appointment.cancelled',
          type: 'appointment.cancelled',
          booking_reference: '7KQ2XH3M',
          status: 'cancelled',
          patient: { phone: '+201001234567' },
          schedule: { starts_at: '2026-11-05T10:00:00Z', local_date: '2026-11-05', local_time: '12:00 PM', timezone: 'Africa/Cairo' },
          occurred_at: '2026-11-01T09:00:00.000Z',
        },
      };
      const routes = changeRoutes({ eventRows: [row], tokenHash: sha256Hex(LINK_TOKEN) });
      const fetchImpl = mockFetch(routes);
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(changeRequest({ token: LINK_TOKEN }));
      const result = await res.json();

      assert.deepEqual(result, { sent: true, delivered: 1, failed: 0 });
      const event = JSON.parse(webhookCalls(fetchImpl)[0].init.body);
      assert.equal('self_service' in event, false, 'a cancellation needs no management link');
      assert.equal(routes.state.insertBodies.length, 0);
      assert.equal(routes.state.tokenDeletes.length, 0);
    });

    test('neither a patient token nor a staff bearer authorizes delivery: 401 without any lookup', async () => {
      const fetchImpl = mockFetch([]);
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const res = await handler(changeRequest({}));
      assert.equal(res.status, 401);
      assert.equal((await res.json()).reason, 'unauthorized');
      assert.equal(fetchImpl.calls.length, 0);
    });
  });
});
