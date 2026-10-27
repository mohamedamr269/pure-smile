// Unit tests for the appointment-confirmation Edge Function handler (issue #3).
//
// The handler is a dependency-injected shared module
// (`supabase/functions/appointment-confirmation/handler.js`), exercised here on
// Node 22 with mocked HTTP — no Deno, no edge runtime, no network egress, no
// real e-mail provider and no production credentials of any kind.
//
// Coverage mirrors the code-review findings:
//   * CORS/preflight handling for browser callers
//   * configuration gating (backend / e-mail) is fail-safe `{ sent: false }`
//   * email-absent behavior (booking stays confirmed, nothing else happens)
//   * secure token generation + storage (hash stored, raw token only in mail)
//   * bilingual e-mail content with doctor/service display names + Cairo clock
//   * e-mail provider failure vs. success
//   * abuse guard (recent-bookings-only)

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { makeHandler, randomToken, RECENT_WINDOW_MS } = await import(
  '../../supabase/functions/appointment-confirmation/handler.js'
);

const NOW = 1_700_000_000_000;

const sha256Hex = (raw) => createHash('sha256').update(raw).digest('hex');

// Minimal fake environment for a fully configured run.
const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  RESEND_API_KEY: 'test-resend-key',
  APPOINTMENT_EMAIL_FROM: 'Clinic <appointments@clinic-test.local>',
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
        const { status = 200, body = {} } = respond(init) ?? {};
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
  email: 'patient@clinic-test.local',
  created_at: new Date(NOW - 60_000).toISOString(), // one minute old
  doctor: 'dr-mariam-ahmed',
  service: 'teeth-cleaning',
  appointment_date: '2026-10-30',
  appointment_time: '03:30 PM',
};

/** Explicit routing table for a complete successful run. */
const successRoutes = ({ appointments = [APPOINTMENT], doctors, services, insert = 201, resend = 200 } = {}) => [
  ['/rest/v1/appointments?', () => ({ status: 200, body: appointments })],
  ['/rest/v1/appointment_access_tokens', (init) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    // Existence check is empty unless a test supplies its own route.
    if (method === 'GET') return { status: 200, body: [] };
    return { status: insert, body: {} };
  }],
  [`/rest/v1/doctors?`, () => ({ status: 200, body: [doctors ?? { name_ar: 'د. مريم أحمد', name_en: 'Dr. Mariam Ahmed' }] })],
  [`/rest/v1/services?`, () => ({ status: 200, body: [services ?? { name_ar: 'تنظيف الأسنان', name_en: 'Teeth Cleaning' }] })],
  ['https://api.resend.com/emails', () => ({ status: resend, body: { id: 'mail-1' } })],
];

const postRequest = (body) =>
  new Request('https://edge.appointment-confirmation.invalid', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('appointment-confirmation handler (Node 22, mocked HTTP)', () => {
  test('CORS preflight: OPTIONS answered directly with browser headers', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(
      new Request('https://edge.appointment-confirmation.invalid', { method: 'OPTIONS' }),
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
      new Request('https://edge.appointment-confirmation.invalid', { method: 'GET' }),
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

  test('unconfigured e-mail provider stays fail-safe: { sent: false }', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: { ...ENV, RESEND_API_KEY: '' }, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'email_not_configured');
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

  test('email-absent behavior: confirmed booking without e-mail changes nothing', async () => {
    const fetchImpl = mockFetch(successRoutes({ appointments: [{ ...APPOINTMENT, email: null }] }));
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'no_email');
    // Only the lookup happened: no token insert, no provider call.
    assert.equal(fetchImpl.calls.length, 1);
    assert.match(fetchImpl.calls[0].url, /\/rest\/v1\/appointments\?/);
  });

  test('abuse guard: only recent bookings may trigger mail', async () => {
    const fetchImpl = mockFetch(successRoutes({
      appointments: [{ ...APPOINTMENT, created_at: new Date(NOW - RECENT_WINDOW_MS - 60_000).toISOString() }],
    }));
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'too_late');
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('provider success: token stored as SHA-256 hash, raw token only in the mailed link', async () => {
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

    // Provider call: link carries the raw token (URL-safe), bilingual body.
    const mail = fetchImpl.calls.find((c) => c.url.startsWith('https://api.resend.com/emails'));
    const mailBody = JSON.parse(mail.init.body);
    assert.deepEqual(mailBody.to, [APPOINTMENT.email]);
    assert.equal(mailBody.from, ENV.APPOINTMENT_EMAIL_FROM);
    assert.ok(mail.init.headers.Authorization.includes(ENV.RESEND_API_KEY));
    const link = `${ENV.PUBLIC_APP_URL}/appointment/${TOKEN}`;
    assert.ok(mailBody.text.includes(link), 'self-service link is in the e-mail only');
    assert.ok(mailBody.text.includes('Dr. Mariam Ahmed') && mailBody.text.includes('د. مريم أحمد'),
      'bilingual doctor display name from the catalog');
    assert.ok(mailBody.text.includes('Teeth Cleaning') && mailBody.text.includes('تنظيف الأسنان'),
      'bilingual service display name from the catalog');
    assert.ok(mailBody.text.includes('Africa/Cairo'), 'Cairo wall-clock is explicit');
    assert.ok(mailBody.text.includes(APPOINTMENT.appointment_date) && mailBody.text.includes(APPOINTMENT.appointment_time),
      'date and preserved display time are in the e-mail');
    assert.ok(/[A-za-z]/.test(mailBody.subject) && /[\u0600-\u06FF]/.test(mailBody.subject),
      'bilingual subject line');
  });

  test('provider failure: { sent: false } reason smtp_failed, booking still unchanged', async () => {
    const fetchImpl = mockFetch(successRoutes({ resend: 503 }));
    const handler = makeHandler({ env: ENV, fetchImpl, randomToken: () => 't'.repeat(43), nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'smtp_failed');
    assert.ok(fetchImpl.calls.some((c) => c.url.startsWith('https://api.resend.com/emails')),
      'a provider attempt happened before failing');
  });

  test('repeat confirmation is idempotent: one token and one e-mail', async () => {
    const tokens = [];
    let emails = 0;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          return { status: 200, body: tokens.map((token_hash) => ({ token_hash })) };
        }
        if (method === 'POST') {
          tokens.push(JSON.parse(init.body).token_hash);
          return { status: 201, body: {} };
        }
        return { status: 204, body: {} };
      }],
      ['/rest/v1/doctors?', () => ({ status: 200, body: [{ name_en: 'Dr. Mariam Ahmed', name_ar: 'د. مريم أحمد' }] })],
      ['/rest/v1/services?', () => ({ status: 200, body: [{ name_en: 'Teeth Cleaning', name_ar: 'تنظيف الأسنان' }] })],
      ['https://api.resend.com/emails', () => {
        emails += 1;
        return { status: 200, body: { id: 'mail-1' } };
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
    assert.equal(emails, 1, 'replay does not send another confirmation e-mail');
    assert.equal(
      fetchImpl.calls.filter((c) => c.url.includes('appointment_access_tokens') && String(c.init.method ?? 'GET').toUpperCase() === 'POST').length,
      1,
    );
  });

  test('provider failure drops the undelivered token so a retry can still deliver once', async () => {
    const tokens = [];
    let emails = 0;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          return { status: 200, body: tokens.map((token_hash) => ({ token_hash })) };
        }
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
      ['/rest/v1/doctors?', () => ({ status: 200, body: [] })],
      ['/rest/v1/services?', () => ({ status: 200, body: [] })],
      ['https://api.resend.com/emails', () => {
        emails += 1;
        return { status: emails === 1 ? 503 : 200, body: { id: 'mail-1' } };
      }],
    ]);
    const handler = makeHandler({
      env: ENV,
      fetchImpl,
      randomToken: () => 'smtp-retry-token-0123456789abcdefghij',
      nowMs: () => NOW,
    });

    const failed = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await failed.json()).reason, 'smtp_failed');
    assert.equal(tokens.length, 0, 'undelivered token is not left live');

    const retried = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await retried.json()).sent, true);
    assert.equal(tokens.length, 1);
    assert.equal(emails, 2);
  });

  test('unique-constraint loser does not e-mail or keep a second token', async () => {
    let emails = 0;
    let concurrentTokenExists = false;
    const fetchImpl = mockFetch([
      ['/rest/v1/appointments?', () => ({ status: 200, body: [APPOINTMENT] })],
      ['/rest/v1/appointment_access_tokens', (init) => {
        const method = String(init.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          return { status: 200, body: concurrentTokenExists ? [{ token_hash: 'winner-hash' }] : [] };
        }
        if (method === 'POST') {
          concurrentTokenExists = true;
          return { status: 409, body: { code: '23505', message: 'duplicate key value' } };
        }
        return { status: 204, body: {} };
      }],
      ['/rest/v1/doctors?', () => ({ status: 200, body: [] })],
      ['/rest/v1/services?', () => ({ status: 200, body: [] })],
      ['https://api.resend.com/emails', () => {
        emails += 1;
        return { status: 200, body: { id: 'mail-1' } };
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
    assert.equal(emails, 0, 'the request that lost the unique race does not send mail');
    assert.equal(
      fetchImpl.calls.filter((c) => c.url.includes('appointment_access_tokens') && String(c.init.method ?? 'GET').toUpperCase() === 'POST').length,
      1,
    );
    assert.ok(
      !fetchImpl.calls.some((c) => String(c.init.method ?? '').toUpperCase() === 'DELETE'),
      'the rejected insert is not a stored token to delete',
    );
  });

  test('token insert failure: { sent: false } reason token_failed, no provider call', async () => {
    const fetchImpl = mockFetch(successRoutes({ insert: 400 }));
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(postRequest({ appointmentId: APPOINTMENT.id }));
    assert.equal((await res.json()).reason, 'token_failed');
    assert.ok(!fetchImpl.calls.some((c) => c.url.startsWith('https://api.resend.com/emails')));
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
});
