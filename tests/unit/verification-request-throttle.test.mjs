// Unit tests for the distinguishable per-booking OTP request throttle
// (issue #172, spec #137 case `otp-request-throttling`).
//
// The request endpoint's per-booking budget (1/60 s, 3/rolling hour) is
// enforced inside the service-role RPC; this suite pins the BOUNDARY
// contract introduced by issue #172:
//   * the RPC's `rate_limited` verdict surfaces as HTTP 429 with the RPC's
//     exact `retry_after_seconds` (and a `Retry-After` header) — never a
//     guessed budget;
//   * a throttled refusal dispatches no verification delivery;
//   * unknown references keep the byte-identical indistinguishable
//     `sent_if_found` envelope (no existence oracle);
//   * any other or malformed verdict fails closed (safe 503) instead of
//     being guessed into an envelope — including the retired `suppressed`
//     verdict of the pre-#172 function;
//   * the confirm route keeps its own 401 envelope under the shared
//     dispatch seam.
//
// Node 22+ with injected fakes: no Deno, no edge runtime, no network, no
// Supabase project — the same harness as the public-clinic-api suite.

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
const REQUEST_PATH = '/v1/appointments/verification/request';
const CONFIRM_PATH = '/v1/appointments/verification/confirm';
const REFERENCE = 'MRWSWKF2';
const TEST_APPOINTMENT_ID = '6b0f9c1e-a1b2-4c3d-8e4f-5a6b7c8d9e0f';
// Fixed clock (the same instant the public-clinic-api suite pins).
const NOW = Date.parse('2026-11-03T14:00:00Z');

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

/** Granting verdict for the verification scope's IP counter. */
const granted = (remaining = 19) =>
  ({ allowed: true, limit: 20, remaining, retry_after_seconds: null });

const verificationRoutes = (rpcBody) => [
  ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: granted() })],
  ['/rpc/appointment_verification_request', () => ({ status: 200, body: rpcBody })],
  ['/rpc/appointment_verification_confirm', () => ({ status: 200, body: rpcBody })],
  ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
];

const postVerification = (fetchImpl, path = REQUEST_PATH, defaultBody = { booking_reference: REFERENCE }) => {
  const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
  return async (body = defaultBody) => {
    const res = await handler(new Request(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify(body),
    }));
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
};

describe('verification request per-booking throttle boundary (issue #172)', () => {
  test('the rate_limited verdict surfaces as 429 with the exact retry budget and Retry-After', async () => {
    const fetchImpl = mockFetch(verificationRoutes({
      ok: false, code: 'rate_limited', retry_after_seconds: 47,
    }));
    const { status, body, headers } = await postVerification(fetchImpl)();

    assert.equal(status, 429);
    assert.deepEqual(body, { ok: false, code: 'rate_limited', retry_after_seconds: 47 },
      'the refusal body is exactly the issue #172 envelope: the RPC verdict, unrounded');
    assert.equal(headers.get('retry-after'), '47',
      'the machine-readable header carries the same budget');
    assert.equal(headers.get('ratelimit-remaining'), null,
      'the per-IP budget was not spent, so no IP-bucket headers ride along');

    const rpcCall = fetchImpl.calls.find((c) => c.url.includes('/rpc/appointment_verification_request'));
    assert.ok(rpcCall, 'the verification RPC is consulted under the service role');
    assert.equal(rpcCall.headers.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')),
      'a throttled refusal must not dispatch any verification delivery');
  });

  test('the retry-budget boundaries: 1 and 3600 are honored, outside is a malformed verdict', async () => {
    for (const retryAfter of [1, 60, 3480, 3600]) {
      const fetchImpl = mockFetch(verificationRoutes({
        ok: false, code: 'rate_limited', retry_after_seconds: retryAfter,
      }));
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 429, `retry_after_seconds ${retryAfter}`);
      assert.equal(body.retry_after_seconds, retryAfter);
    }

    for (const badRetry of [0, -5, 3601, 60.5, '47', null]) {
      const fetchImpl = mockFetch(verificationRoutes({
        ok: false, code: 'rate_limited', retry_after_seconds: badRetry,
      }));
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 503, `malformed retry budget ${JSON.stringify(badRetry)} fails closed`);
      assert.deepEqual(body, { ok: false, code: 'unavailable' });
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')),
        'no delivery is dispatched on a fail-closed verdict');
    }

    // A rate_limited verdict without any budget is equally malformed.
    const fetchImpl = mockFetch(verificationRoutes({ ok: false, code: 'rate_limited' }));
    const { status, body } = await postVerification(fetchImpl)();
    assert.equal(status, 503);
    assert.deepEqual(body, { ok: false, code: 'unavailable' });
  });

  test('unknown references keep the byte-identical indistinguishable envelope (no existence oracle)', async () => {
    const fetchImpl = mockFetch(verificationRoutes({ ok: false, code: 'not_found' }));
    const { status, body } = await postVerification(fetchImpl)();
    assert.equal(status, 200);
    assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });
    assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')),
      'a not-found reference dispatches nothing');
  });

  test('the success path is unchanged: the code dispatches and the patient envelope stays identical', async () => {
    const fetchImpl = mockFetch(verificationRoutes({
      ok: true, code: '482913', appointment_id: TEST_APPOINTMENT_ID, verification_id: null,
      expires_at: '2026-11-03T14:10:00Z',
    }));
    const { status, body, headers } = await postVerification(fetchImpl)();
    assert.equal(status, 200);
    assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });
    assert.ok(headers.get('ratelimit-remaining') !== null,
      'only success carries the IP-budget headers');
    const webhookCall = fetchImpl.calls.find((c) => c.url.includes('/functions/v1/appointment-webhook'));
    assert.ok(webhookCall, 'a minted code is dispatched to the webhook function');
    assert.equal(webhookCall.body.delivery, 'verification');
    assert.equal(webhookCall.body.code, '482913');
  });

  test('any other RPC verdict fails closed as a safe 503 — including the retired suppressed verdict', async () => {
    for (const rpcBody of [
      { ok: false, code: 'suppressed' },
      { ok: false, code: 'something_unexpected' },
      { ok: 'yes', code: 'not_found' },
    ]) {
      const fetchImpl = mockFetch(verificationRoutes(rpcBody));
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 503, JSON.stringify(rpcBody));
      assert.deepEqual(body, { ok: false, code: 'unavailable' });
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')));
    }
  });

  test('the confirm route keeps its owner envelope under the shared dispatch seam', async () => {
    const fetchImpl = mockFetch(verificationRoutes({
      ok: false, code: 'invalid_or_expired_code', attempts_left: 2,
    }));
    const { status, body } = await postVerification(
      fetchImpl, CONFIRM_PATH, { booking_reference: REFERENCE, code: '482913' },
    )();
    assert.equal(status, 401);
    assert.deepEqual(body, { error: 'invalid_or_expired_code', attempts_left: 2 });
  });
});
