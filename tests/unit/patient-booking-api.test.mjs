// Unit tests for the patient booking & secure self-service API boundary
// (issue #65) — the POST /v1/appointments/{booking,lookup,cancel,reschedule}
// routes of the public-clinic-api Edge Function.
//
// Node 22 with injected fakes: no Deno, no edge runtime, no network, no
// Supabase project. The fake fetch routes on URL substrings exactly like the
// public-clinic-api suite; nothing here touches a real database.
//
// Coverage:
//   * route/method/shape validation with safe machine codes (POST-only
//     appointment routes; GET-only discovery routes)
//   * strict booking body validation (JSON content type, size cap, field
//     allowlist, doctor/services/start/contact bounds) and the required,
//     bounded Idempotency-Key header
//   * booking verdict -> HTTP status mapping (conflict/cutoff/key reuse),
//     replay passthrough, and the response allowlist: the readable Booking
//     ID crosses the boundary; the appointment UUID never does
//   * token-authorized lookup/cancel/reschedule: the response exposes the
//     website's minimal self-service fields (never phone, notes, or token
//     material) and NO appointment id; a Booking ID or UUID supplied as the
//     token never authorizes anything
//   * server-side rate limiting for POST routes (Postgres counters; 429 +
//     Retry-After) and safe opaque failures.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import(
  '../../supabase/functions/public-clinic-api/handler.js'
);

const ANON_KEY = 'test-anon-key';
const SERVICE_KEY = 'test-service-role-key';
const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_ANON_KEY: ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
};
const BASE = 'https://edge.public.invalid/public-clinic-api';

/** Routing fake fetch matching on URL substrings, recording every call. */
const mockFetch = (routes) => {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    for (const [selector, respond] of routes) {
      if (String(url).includes(selector)) {
        const { status = 200, body = {} } = respond(calls.length, url, init) ?? {};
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

/** Granting verdict for one `check_public_api_rate_limit` RPC call. */
const granted = (remaining = 59) =>
  ({ allowed: true, limit: 60, remaining, retry_after_seconds: null });

/** Accepts both rate-limit counters so the data routes stand out. */
const rateLimitRoutes = (verdict = granted()) => [
  ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: verdict })],
];

const rpcRoute = (name, respond) => [`/rpc/${name}`, respond];

const callHandler = (fetchImpl, pathSuffix, options = {}) => {
  const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => Date.parse('2026-11-03T14:00:00Z') });
  return async () => {
    const res = await handler(new Request(`${BASE}${pathSuffix}`, options));
    const body = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, body };
  };
};

const jsonRequest = (path, body, headers = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const bookingBody = (over = {}) => ({
  doctor: 'dr-mariam-ahmed',
  services: ['teeth-cleaning'],
  start: '2026-11-05T10:00:00Z',
  full_name: 'Sara Mostafa',
  phone: '+201001234567',
  ...over,
});

describe('patient booking API boundary (Node 22, mocked HTTP)', () => {
  test('routing: appointment routes are POST-only under one exact action segment', async () => {
    for (const [path, method] of [
      ['/v1/appointments/booking', 'GET'],
      ['/v1/appointments/lookup', 'GET'],
      ['/v1/appointments/cancel', 'GET'],
      ['/v1/appointments/reschedule', 'HEAD'],
      ['/v1/appointments/booking', 'PUT'],
    ]) {
      const fetchImpl = mockFetch([]);
      const send = callHandler(fetchImpl, path, { method });
      const { status, body, headers } = await send();
      assert.equal(status, 405, `${method} ${path}`);
      assert.equal(body.code, 'method_not_allowed');
      assert.equal(headers.get('allow'), 'POST, OPTIONS');
      assert.equal(fetchImpl.calls.length, 0, 'rejected before any call');
    }

    for (const path of [
      '/v1/appointments',             // missing action
      '/v1/appointments/unknown',     // unmodeled action
      '/v1/appointments/booking/x',   // unmodeled depth
      '/v1/appointments/self-service/lookup',
    ]) {
      const fetchImpl = mockFetch([]);
      const send = callHandler(fetchImpl, path, jsonRequest('', {}));
      const { status, body } = await send();
      assert.equal(status, 404, path);
      assert.equal(body.code, 'not_found');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('preflight: CORS exposes the idempotency-key header and POST', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const preflight = await handler(new Request(`${BASE}/v1/appointments/booking`, { method: 'OPTIONS' }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    assert.ok(
      preflight.headers.get('access-control-allow-headers')?.includes('idempotency-key'),
    );
  });

  test('booking body validation: strict shape, allowlisted fields, bounded contact data', async () => {
    const cases = [
      // Content/transport problems.
      { body: bookingBody(), headers: { 'content-type': 'text/plain' }, code: 'invalid_content_type' },
      { body: '[1,2]', headers: { 'content-type': 'application/json' }, code: 'invalid_input' },
      { body: 'not json', headers: { 'content-type': 'application/json' }, code: 'invalid_input' },
      { body: {}, code: 'invalid_input' },
      { body: { ...bookingBody(), extra: 1 }, code: 'unknown_field' },
      // Selection problems.
      { body: bookingBody({ doctor: 'Dr With Spaces!' }), code: 'invalid_input' },
      { body: bookingBody({ doctor: undefined }), code: 'invalid_input' },
      { body: bookingBody({ services: [] }), code: 'invalid_input' },
      { body: bookingBody({ services: 'teeth-cleaning' }), code: 'invalid_input' },
      { body: bookingBody({ services: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }), code: 'invalid_input' },
      { body: bookingBody({ services: ['Bogus Slug'] }), code: 'invalid_input' },
      { body: bookingBody({ start: '2026-11-05 10:00:00Z' }), code: 'invalid_input' },
      { body: bookingBody({ start: 'not-a-date' }), code: 'invalid_input' },
      { body: bookingBody({ start: 12345 }), code: 'invalid_input' },
      // Contact data problems.
      { body: bookingBody({ full_name: 'S' }), code: 'invalid_name' },
      { body: bookingBody({ full_name: 'a'.repeat(201) }), code: 'invalid_name' },
      { body: bookingBody({ phone: '12' }), code: 'invalid_phone' },
      { body: bookingBody({ phone: '12345' }), code: 'invalid_phone' },
      { body: bookingBody({ phone: '0000000000' }), code: 'invalid_phone' },
      { body: bookingBody({ phone: "' OR 1=1 --" }), code: 'invalid_phone' },
      { body: bookingBody({ phone: 'b'.repeat(33) }), code: 'invalid_phone' },
      { body: bookingBody({ email: 'not-an-email' }), code: 'invalid_email' },
      { body: bookingBody({ email: 'person@localhost' }), code: 'invalid_email' },
      { body: bookingBody({ email: 'a'.repeat(201) + '@mail.eg' }), code: 'invalid_email' },
      { body: bookingBody({ notes: 'n'.repeat(1001) }), code: 'invalid_input' },
    ];

    for (const { body, code, headers } of cases) {
      const fetchImpl = mockFetch(rateLimitRoutes());
      const send = callHandler(
        fetchImpl,
        '/v1/appointments/booking',
        jsonRequest('/v1/appointments/booking', body, headers ?? { 'idempotency-key': 'non-retry-alpha' }),
      );
      const { status, body: responded } = await send();
      assert.equal(status, 400, `${JSON.stringify(body).slice(0, 60)} -> ${code}`);
      assert.equal(responded.code, code);
      assert.ok(
        !fetchImpl.calls.some((c) => c.url.includes('book_appointment')),
        'a malformed body never reaches the booking RPC',
      );
    }

    // An oversized declared body is refused before parsing.
    const tooLarge = mockFetch(rateLimitRoutes());
    const sendLarge = callHandler(
      tooLarge,
      '/v1/appointments/booking',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k', 'content-length': String(16385) },
        body: JSON.stringify(bookingBody()),
      },
    );
    const large = await sendLarge();
    assert.equal(large.status, 413);
    assert.equal(large.body.code, 'payload_too_large');
  });

  test('Idempotency-Key header: required, bounded, forwarded verbatim', async () => {
    for (const [headers, code] of [
      [{}, 'missing_idempotency_key'],
      [['idempotency-key', '   '], 'missing_idempotency_key'],
      [['idempotency-key', 'k'.repeat(201)], 'invalid_idempotency_key'],
    ]) {
      const fetchImpl = mockFetch(rateLimitRoutes());
      const headerInit = {};
      if (Array.isArray(headers)) headerInit[headers[0]] = headers[1];
      const send = callHandler(fetchImpl, '/v1/appointments/booking',
        jsonRequest('', bookingBody(), headerInit));
      const { status, body } = await send();
      assert.equal(status, 400, code);
      assert.equal(body.code, code);
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('book_appointment')));
    }

    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: { ok: true, code: null, id: 'f0e8c1d2-1111-4111-8111-111111111111', booking_reference: '7KQ2XH3M', replayed: false },
      })),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody(), { 'idempotency-key': '  retry-attempt-2 ' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.equal(body.data.booking_reference, '7KQ2XH3M');
    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('book_appointment_idempotent'));
    assert.equal(rpcCall.body.p_idempotency_key, 'retry-attempt-2', 'header trimmed, not dropped');
  });

  test('booking success: readable Booking ID only — never the appointment UUID or contact data', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: {
          ok: true, code: null,
          id: 'e1f44d55-1111-4b1a-9ab1-1c34d129a7d1',
          booking_reference: '7KQ2XH3M',
          replayed: false,
        },
      })),
      ['/functions/v1/appointment-webhook', (_n, _url, init) => {
        assert.equal(init.method, 'POST');
        assert.equal(init.headers.Authorization, `Bearer ${ANON_KEY}`);
        assert.equal(JSON.parse(init.body).appointmentId, 'e1f44d55-1111-4b1a-9ab1-1c34d129a7d1');
        return { status: 200, body: { sent: true } };
      }],
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ email: 'sara@example.com', notes: 'window seat' }),
        { 'idempotency-key': 'alpha' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.deepEqual(body, {
      ok: true,
      code: null,
      data: {
        booking_reference: '7KQ2XH3M', replayed: false, status: 'confirmed',
        deposit_payment_state: 'not_required', deposit_amount_egp: 0,
        deposit_due_at: null, payment_method_name: null, payment_method_account: null,
        payment_instructions_ar: null, payment_instructions_en: null,
      },
    });
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes('e1f44d55'), 'the appointment UUID must never cross the boundary');
    assert.equal('id' in body.data, false);
    assert.ok(!raw.includes('Sara') && !raw.includes('sara@example'), 'contact data is never echoed');
    // Forwarded exactly (email/notes present, everything trimmed by the DB).
    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('book_appointment_idempotent'));
    assert.deepEqual(rpcCall.body, {
      p_idempotency_key: 'alpha',
      p_doctor: 'dr-mariam-ahmed',
      p_services: ['teeth-cleaning'],
      p_start: '2026-11-05T10:00:00Z',
      p_full_name: 'Sara Mostafa',
      p_phone: '+201001234567',
      p_email: 'sara@example.com',
      p_notes: 'window seat',
    });
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/functions/v1/appointment-webhook')).length, 1,
      'successful bookings request the booking webhook delivery');
  });

  test('booking verdict -> documented HTTP statuses', async () => {
    const verdicts = [
      ['conflict', 409],
      ['idempotency_key_reuse', 409],
      ['invalid_phone', 400],
      ['too_soon', 422],
      ['out_of_range', 422],
      ['not_offered', 422],
      ['not_published', 422],
      ['misaligned', 400],
      ['price_not_set', 422],
    ];
    for (const [code, status] of verdicts) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('book_appointment_idempotent', () => ({ status: 200, body: { ok: false, code } })),
      ]);
      const send = callHandler(fetchImpl, '/v1/appointments/booking',
        jsonRequest('', bookingBody(), { 'idempotency-key': 'alpha' }));
      const { status: got, body } = await send();
      assert.equal(got, status, `${code} -> ${status}`);
      assert.deepEqual(body, { ok: false, code });
    }
  });

  test('booking replay: a keyed retry returns the committed answer unchanged', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: { ok: true, code: null, id: '8a8a8a8a-1234-4a2a-9e2a-777777777777', booking_reference: '9QQWN2XP', replayed: true },
      })),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody(), { 'idempotency-key': 'alpha' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.equal(body.data.replayed, true);
    assert.equal(body.data.booking_reference, '9QQWN2XP');
  });

  test('booking with total_price_egp: forwards accepted quote and returns confirmed price snapshot (issue #85)', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: {
          ok: true,
          code: null,
          id: '8a8a8a8a-1234-4a2a-9e2a-777777777777',
          booking_reference: '9QQWN2XP',
          replayed: false,
          total_price_egp: 450,
        },
      })),
      ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ total_price_egp: 450 }), { 'idempotency-key': 'alpha' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.equal(body.data.booking_reference, '9QQWN2XP');
    assert.equal(body.data.total_price_egp, 450);

    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('book_appointment_idempotent'));
    assert.equal(rpcCall.body.p_total_price_egp, 450);
  });

  test('booking with accepted_deposit_egp forwards the exact quote and returns deposit-pending payment details', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: {
          ok: true, code: null,
          id: '8a8a8a8a-1234-4a2a-9e2a-777777777777',
          booking_reference: '9QQWN2XP', replayed: false,
          total_price_egp: 450, status: 'pending',
          deposit_payment_state: 'awaiting_payment', deposit_amount_egp: 112.5,
          deposit_due_at: '2026-11-05T12:00:00Z',
          payment_method_name: 'InstaPay', payment_method_account: 'clinic@example.test',
          payment_instructions_ar: 'حوّل المبلغ', payment_instructions_en: 'Send amount',
        },
      })),
      ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ total_price_egp: 450, accepted_deposit_egp: 112.5 }), { 'idempotency-key': 'deposit-key' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.equal(body.data.status, 'pending');
    assert.equal(body.data.deposit_payment_state, 'awaiting_payment');
    assert.equal(body.data.deposit_amount_egp, 112.5);
    assert.equal(body.data.payment_method_account, 'clinic@example.test');
    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('book_appointment_idempotent'));
    assert.equal(rpcCall.body.p_accepted_deposit_egp, 112.5);
  });

  test('accepted deposit amount accepts decimal cents despite binary floating-point representation', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: { ok: false, code: 'price_changed' },
      })),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ total_price_egp: 0.58, accepted_deposit_egp: 0.29 }), { 'idempotency-key': 'decimal-cents' }));
    const { status } = await send();
    assert.equal(status, 409, 'a valid two-decimal amount reaches the authoritative quote check');
    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('book_appointment_idempotent'));
    assert.equal(rpcCall.body.p_accepted_deposit_egp, 0.29);
  });

  test('accepted deposit amount rejects more than two decimal places before the RPC', async () => {
    const fetchImpl = mockFetch(rateLimitRoutes());
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ total_price_egp: 1, accepted_deposit_egp: 0.291 }), { 'idempotency-key': 'too-many-cents' }));
    const { status, body } = await send();
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_input');
    assert.equal(fetchImpl.calls.some((c) => c.url.includes('book_appointment_idempotent')), false);
  });

  test('booking price_changed verdict returns 409 and fresh server quote for reconfirmation (issue #85)', async () => {
    const freshItems = [
      { service: 'teeth-cleaning', position: 0, duration_minutes: 30, buffer_minutes: 10, price_egp: 400 },
    ];
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('book_appointment_idempotent', () => ({
        status: 200,
        body: {
          ok: false,
          code: 'price_changed',
          items: freshItems,
          total_price_egp: 400,
        },
      })),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/booking',
      jsonRequest('', bookingBody({ total_price_egp: 350 }), { 'idempotency-key': 'alpha' }));
    const { status, body } = await send();
    assert.equal(status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'price_changed');
    assert.equal(body.total_price_egp, 400);
    assert.deepEqual(body.items, freshItems);
  });

  test('booking failure modes: unknown verdict, RPC error, limiter outage -> safe opaque codes', async () => {
    for (const [rpcRoutes, expected] of [
      [rpcRoute('book_appointment_idempotent', () => ({ status: 200, body: { ok: false, code: 'db_exploded' } })), 503],
      [rpcRoute('book_appointment_idempotent', () => ({ status: 500, body: { message: 'x' } })), 503],
    ]) {
      const fetchImpl = mockFetch([...rateLimitRoutes(), rpcRoutes]);
      const send = callHandler(fetchImpl, '/v1/appointments/booking',
        jsonRequest('', bookingBody(), { 'idempotency-key': 'alpha' }));
      const { status, body } = await send();
      assert.equal(status, expected);
      assert.equal(body.code, 'unavailable');
      assert.ok(!JSON.stringify(body).includes('db_exploded'));
    }
  });

  test('rate limiting: POST routes consult both Postgres counters and refuse with Retry-After', async () => {
    const refusal = { allowed: false, limit: 60, remaining: 0, retry_after_seconds: 17 };
    const fetchImpl = mockFetch([
      // Both counters are always consulted before any data work; the
      // refusal comes back from the limiter itself.
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: refusal })],
      rpcRoute('self_service_cancel', () => ({ status: 200, body: { ok: true, code: null } })),
    ]);

    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => Date.parse('2026-11-03T14:00:00Z') });
    const res = await handler(new Request(`${BASE}/v1/appointments/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'abcd'.repeat(11) }),
    }));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '17');
    const body = await res.json();
    assert.deepEqual(body, { ok: false, code: 'too_many_requests' });
    // Both counters were consulted even though one refused.
    const limiterCalls = fetchImpl.calls.filter((c) => c.url.includes('check_public_api_rate_limit'));
    assert.equal(limiterCalls.length, 2);
    const keys = limiterCalls.map((c) => c.body.p_client_key);
    assert.equal(new Set(keys).size, 2, 'per-client and global buckets differ');
    assert.equal(
      fetchImpl.calls.some((c) => c.url.includes('self_service')),
      false,
      'a refused request never reaches the token RPCs',
    );
  });

  test('lookup: token-authorized, allowlisted response — no id, no phone/notes/token material', async () => {
    const appointment = {
      id: 'c1b246e8-0a9e-4a1a-823d-8b05ef2d8a33',
      booking_reference: '9QQWN2XP',
      status: 'confirmed',
      patient_name: 'Sara Mostafa',
      doctor_slug: 'dr-mariam-ahmed',
      doctor: 'Dr. Mariam Ahmed',
      doctor_l10n: { ar: 'د. مريم أحمد', en: 'Dr. Mariam Ahmed' },
      services: [{
        service: 'teeth-cleaning',
        service_l10n: { ar: 'تنظيف', en: 'Teeth Cleaning' },
        duration_minutes: 45,
        buffer_minutes: 10,
        internal_note: 'leak?',
      }],
      service_slug: 'teeth-cleaning',
      service: 'Teeth Cleaning',
      service_l10n: { ar: 'تنظيف', en: 'Teeth Cleaning' },
      starts_at: '2026-11-06T08:00:00Z',
      local_date: '2026-11-06',
      local_time: '10:00',
      editable: true,
      cancellable: true,
      phone: 'never',
      notes: 'never',
    };
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('self_service_get', (n, url, init) => {
        assert.equal(JSON.parse(init.body).p_token, 'base64urltoken1234567890');
        return { status: 200, body: { ok: true, code: null, appointment } };
      }),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/lookup',
      jsonRequest('', { token: 'base64urltoken1234567890' }));
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    const appt = body.data.appointment;
    // Exact allowlist of the website's self-service view, minus the UUID.
    assert.deepEqual(
      Object.keys(appt).sort(),
      [
        'booking_reference', 'status', 'patient_name',
        'doctor_slug', 'doctor', 'doctor_l10n',
        'services', 'service_slug', 'service', 'service_l10n',
        'starts_at', 'local_date', 'local_time',
        'editable', 'cancellable',
      ].sort(),
    );
    assert.deepEqual(
      Object.keys(appt.services[0]).sort(),
      ['service', 'service_l10n', 'duration_minutes', 'buffer_minutes'].sort(),
    );
    assert.ok(!JSON.stringify(body).includes('c1b246e8'), 'appointment UUID never crosses');
    assert.ok(!JSON.stringify(body).includes('never'), 'phone/notes must never cross');
  });

  test('denial: a Booking ID or appointment UUID alone never authorizes access', async () => {
    // A readable 8-character Booking ID is not even a candidate token (too
    // short for the token shape) — refused at the boundary without any data
    // access. There is no lookup-by-reference seam at all.
    const refFetch = mockFetch(rateLimitRoutes());
    const sendRef = callHandler(refFetch, '/v1/appointments/lookup',
      jsonRequest('', { token: '7KQ2XH3M' }));
    const refRes = await sendRef();
    assert.equal(refRes.status, 400);
    assert.equal(refRes.body.code, 'invalid_input');
    assert.ok(!refFetch.calls.some((c) => c.url.includes('self_service_get')));

    // Any Booking-ID- or UUID-shaped value that does pass the token shape
    // must still answer not_found: the RPC joins the token's SHA-256 hash
    // against `appointment_access_tokens` only.
    const notFound = { ok: false, code: 'not_found', appointment: null };
    for (const bogus of [
      '7KQ2XH3M7KQ2XH3M7KQ2XH3M7KQ2XH3M',                  // repeating booking id
      'c1b246e8-0a9e-4a1a-823d-8b05ef2d8a33',              // an appointment UUID
    ]) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('self_service_get', (n, url, init) => {
          assert.equal(JSON.parse(init.body).p_token, bogus);
          return { status: 200, body: notFound };
        }),
      ]);
      const send = callHandler(fetchImpl, '/v1/appointments/lookup',
        jsonRequest('', { token: bogus }));
      const res = await send();
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, code: 'not_found' });
      // And the token side returns no appointment data at all.
      const sendCancel = callHandler(mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('self_service_cancel', () => ({ status: 200, body: notFound })),
      ]), '/v1/appointments/cancel', jsonRequest('', { token: bogus }));
      const cancelRes = await sendCancel();
      assert.equal(cancelRes.status, 404);
      assert.deepEqual(cancelRes.body, { ok: false, code: 'not_found' });
    }
  });

  test('lookup verdicts and body-shape refusals', async () => {
    for (const [rpcVerdict, expectedStatus] of [
      ['not_found', 404],
      ['weird_code', 503],
    ]) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('self_service_get', () => ({ status: 200, body: { ok: false, code: rpcVerdict, appointment: null } })),
      ]);
      const send = callHandler(fetchImpl, '/v1/appointments/lookup',
        jsonRequest('', { token: 'base64urltoken1234567890' }));
      const { status, body } = await send();
      assert.equal(status, expectedStatus, rpcVerdict);
      assert.deepEqual(
        body,
        { ok: false, code: expectedStatus === 503 ? 'unavailable' : rpcVerdict },
      );
    }

    const badBodies = [
      [{}, 'invalid_input'],
      [{ token: null }, 'invalid_input'],
      [{ token: '' }, 'invalid_input'],
      [{ token: 'short' }, 'invalid_input'],
      [{ token: 'x'.repeat(201) }, 'invalid_input'],
      [{ token: 'bad chars here!' }, 'invalid_input'],
      [{ booking_reference: '7KQ2XH3M' }, 'unknown_field'],
      [{ appointment_id: 'c1b246e8-0a9e-4a1a-823d-8b05ef2d8a33' }, 'unknown_field'],
      [{ token: 'base64urltoken1234567890', phone: 'leak attempt' }, 'unknown_field'],
    ];
    for (const [body, code] of badBodies) {
      const fetchImpl = mockFetch(rateLimitRoutes());
      const send = callHandler(fetchImpl, '/v1/appointments/lookup', jsonRequest('', body));
      const { status, body: responded } = await send();
      assert.equal(status, 400, `${JSON.stringify(body).slice(0, 60)} -> ${code}`);
      assert.equal(responded.code, code);
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('self_service_get')));
    }
  });

  test('cancel: token-authorized; cutoff and conflict are documented verdict codes', async () => {
    const okFetch = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('self_service_cancel', (n, url, init) => {
        assert.equal(JSON.parse(init.body).p_token, 'base64urltoken1234567890');
        return { status: 200, body: { ok: true, code: null } };
      }),
    ]);
    const sendOk = callHandler(okFetch, '/v1/appointments/cancel',
      jsonRequest('', { token: 'base64urltoken1234567890' }));
    const okRes = await sendOk();
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.body, { ok: true, code: null, data: { cancelled: true } });

    for (const [code, status] of [
      ['cutoff', 422],
      ['not_found', 404],
      ['unavailable', 422],
      ['conflict', 409],
    ]) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('self_service_cancel', () => ({ status: 200, body: { ok: false, code } })),
      ]);
      const send = callHandler(fetchImpl, '/v1/appointments/cancel',
        jsonRequest('', { token: 'base64urltoken1234567890' }));
      const { status: got, body } = await send();
      assert.equal(got, status, code);
      assert.deepEqual(body, { ok: false, code });
    }
  });

  test('reschedule: token + validated start; verdict mapping mirrors the RPC', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(),
      rpcRoute('self_service_reschedule', (n, url, init) => {
        const sent = JSON.parse(init.body);
        assert.equal(sent.p_token, 'base64urltoken1234567890');
        assert.equal(sent.p_start, '2026-11-07T09:00:00Z');
        return { status: 200, body: { ok: true, code: null } };
      }),
    ]);
    const send = callHandler(fetchImpl, '/v1/appointments/reschedule',
      jsonRequest('', { token: 'base64urltoken1234567890', start: '2026-11-07T09:00:00Z' }));
    const res = await send();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, code: null, data: { rescheduled: true } });

    const badBodies = [
      [{ token: '   ' }, 'invalid_input'],
      [{ token: 'base64urltoken1234567890', start: 'oops' }, 'invalid_input'],
      [{ token: 'base64urltoken1234567890', start: undefined }, 'invalid_input'],
      [{ token: 'base64urltoken1234567890', start: '2026-11-07T09:00:00Z', token_repeat: 'x' }, 'unknown_field'],
    ];
    for (const [body, code] of badBodies) {
      const badFetch = mockFetch(rateLimitRoutes());
      const sendBad = callHandler(badFetch, '/v1/appointments/reschedule', jsonRequest('', body));
      const bad = await sendBad();
      assert.equal(bad.status, 400, code);
      assert.equal(bad.body.code, code);
      assert.ok(!badFetch.calls.some((c) => c.url.includes('self_service_reschedule')), code);
    }

    for (const [rpcCode, expectedStatus] of [
      ['too_soon', 422],
      ['conflict', 409],
      ['cutoff', 422],
      ['outside_hours', 422],
      ['not_configured', 422],
      ['misaligned', 400],
    ]) {
      const verdictFetch = mockFetch([
        ...rateLimitRoutes(),
        rpcRoute('self_service_reschedule', () => ({ status: 200, body: { ok: false, code: rpcCode } })),
      ]);
      const sendVerdict = callHandler(verdictFetch, '/v1/appointments/reschedule',
        jsonRequest('', { token: 'base64urltoken1234567890', start: '2026-11-07T09:00:00Z' }));
      const verdictRes = await sendVerdict();
      assert.equal(verdictRes.status, expectedStatus, rpcCode);
      assert.deepEqual(verdictRes.body, { ok: false, code: rpcCode });
    }
  });

  test('unconfigured backend: 503 before any call, on GET and POST alike', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: { SUPABASE_URL: ENV.SUPABASE_URL }, fetchImpl });
    for (const [method, url] of [
      ['GET', `${BASE}/v1/services`],
      ['POST', `${BASE}/v1/appointments/booking`],
    ]) {
      const res = await handler(new Request(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(bookingBody()) : undefined,
      }));
      assert.equal(res.status, 503, method);
      assert.equal((await res.json()).code, 'backend_not_configured');
    }
    assert.equal(fetchImpl.calls.length, 0);
  });
});
