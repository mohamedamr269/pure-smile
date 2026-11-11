// Unit tests for the clinic-speech Edge Function boundary (issue #110).
//
// Node 22 with injected fakes: no Deno, no edge runtime, no network. The
// fake fetch routes on URL substrings exactly like the other handler
// suites; the two seams are the GoTrue caller-verification endpoint
// (`/auth/v1/user`) and the paid upstream (`api.bland.ai`).
//
// Coverage:
//   * caller authorization gate: no Authorization, anon-key-only, expired,
//     and malformed tokens are rejected IN-FUNCTION before the paid
//     upstream is ever fetched (audit lead 2, spec #96 #110)
//   * fail-closed: an unreachable verification endpoint never reaches the
//     paid upstream
//   * the intended caller shape (a real authenticated user JWT) passes
//     through to the mocked upstream with the operator key, and the audio
//     response keeps its status, content type, and cost headers
//   * shape validation and CORS behavior are unchanged from the deployed
//     handler this gate was added to

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import('../../supabase/functions/clinic-speech/handler.js');

const BASE = 'http://127.0.0.1:54321';

const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
  BLAND_API_KEY: 'bland-operator-key',
  BLAND_VOICE_ID: 'voice-123',
};

const VALID_TOKEN = `${'a'.repeat(24)}.${'b'.repeat(24)}.${'c'.repeat(24)}`;

/** A GoTrue /auth/v1/user fake: 200 with a user only for VALID_TOKEN,
 *  401 for anything else (anon JWT, expired, malformed). */
const authRoutes = () => [
  ['/auth/v1/user', (init) => ({
    status: init?.headers?.authorization === `Bearer ${VALID_TOKEN}` ? 200 : 401,
    body: { id: 'user-1', role: 'authenticated' },
  })],
];

/** The paid upstream fake: records the call, answers WAV bytes. */
const upstreamCalls = (calls) => [
  ['/v2/tts', (init) => {
    calls.push({ body: JSON.parse(init?.body ?? '{}'), auth: init?.headers?.Authorization });
    return {
      status: 200,
      body: 'RIFF....',
      headers: { 'Content-Type': 'audio/wav', 'x-cost': '0.05', 'x-request-id': 'req-1' },
    };
  }],
];

/** Route mock shaped like the other handler suites: first matching prefix
 *  wins; records every call for assertions. */
const mockFetch = (routes) => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    for (const [prefix, answer] of routes) {
      if (String(url).includes(prefix)) {
        const result = answer(init);
        return new Response(typeof result.body === 'string' ? result.body : JSON.stringify(result.body), {
          status: result.status,
          headers: result.headers ?? { 'content-type': 'application/json' },
        });
      }
    }
    return new Response(JSON.stringify({ error: 'unrouted' }), { status: 500 });
  };
  impl.calls = calls;
  return impl;
};

describe('clinic-speech caller authorization gate (issue #110)', () => {
  test('no Authorization header: rejected in-function, upstream never called', async () => {
    const calls = { upstream: [] };
    const fetchImpl = mockFetch([...authRoutes(), ...upstreamCalls(calls.upstream)]);
    const handler = makeHandler({ env: ENV, fetchImpl });

    const res = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'مرحباً' }),
    }));
    assert.equal(res.status, 401);
    assert.equal(calls.upstream.length, 0, 'the paid fetch must never run');
  });

  test('anon-key-only callers: rejected in-function, upstream never called', async () => {
    const calls = { upstream: [] };
    const fetchImpl = mockFetch([...authRoutes(), ...upstreamCalls(calls.upstream)]);
    const handler = makeHandler({ env: ENV, fetchImpl });

    const res = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        apikey: ENV.SUPABASE_ANON_KEY,
        authorization: `Bearer ${ENV.SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({ text: 'hello' }),
    }));
    assert.equal(res.status, 401);
    assert.equal(calls.upstream.length, 0, 'an anon key is not a caller the operator pays for');
  });

  test('expired or malformed tokens: rejected with the auth endpoint verdict', async () => {
    for (const token of [`${'x'.repeat(30)}`, 'garbage', VALID_TOKEN.slice(0, 10)]) {
      const calls = { upstream: [] };
      const fetchImpl = mockFetch([...authRoutes(), ...upstreamCalls(calls.upstream)]);
      const handler = makeHandler({ env: ENV, fetchImpl });

      const res = await handler(new Request(`${BASE}/clinic-speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ text: 'hello' }),
      }));
      assert.equal(res.status, 401, `${token.slice(0, 8)}... must be rejected`);
      assert.equal(calls.upstream.length, 0);
    }
  });

  test('fail-closed: unreachable verification endpoint answers 503, upstream never called', async () => {
    const calls = { upstream: [] };
    const fetchImpl = mockFetch([
      ['/auth/v1/user', () => { throw new Error('dns down'); }],
      ...upstreamCalls(calls.upstream),
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl });

    const res = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: JSON.stringify({ text: 'hello' }),
    }));
    assert.equal(res.status, 503);
    assert.equal(calls.upstream.length, 0, 'an unverifiable caller never reaches the paid fetch');
  });

  test('an authenticated user JWT passes through to the upstream with the operator key', async () => {
    const calls = { upstream: [] };
    const fetchImpl = mockFetch([...authRoutes(), ...upstreamCalls(calls.upstream)]);
    const handler = makeHandler({ env: ENV, fetchImpl });

    const res = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: JSON.stringify({ text: 'مرحباً بكم في عيادات بيور سمايل' }),
    }));
    assert.equal(res.status, 200);
    assert.equal(calls.upstream.length, 1, 'the intended caller shape reaches the paid fetch');
    assert.equal(calls.upstream[0].auth, `Bearer ${ENV.BLAND_API_KEY}`);
    assert.equal(calls.upstream[0].body.text, 'مرحباً بكم في عيادات بيور سمايل');
    assert.equal(calls.upstream[0].body.voice, ENV.BLAND_VOICE_ID);

    // The audio response keeps the upstream status, content type, and cost headers.
    assert.equal(res.headers.get('content-type'), 'audio/wav');
    assert.equal(res.headers.get('x-cost'), '0.05');
    assert.equal(res.headers.get('access-control-allow-origin'), '*', 'CORS stays as deployed');
    assert.equal(await res.text(), 'RIFF....');
  });

  test('shape and config behavior are unchanged behind the gate', async () => {
    const calls = { upstream: [] };
    const routes = [...authRoutes(), ...upstreamCalls(calls.upstream)];
    const handler = makeHandler({ env: ENV, fetchImpl: mockFetch(routes) });

    const get = await handler(new Request(`${BASE}/clinic-speech`, { method: 'GET' }));
    assert.equal(get.status, 405, 'non-POST stays rejected');

    const malformed = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: '{not json',
    }));
    assert.equal(malformed.status, 400);

    const noText = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: JSON.stringify({ text: '   ' }),
    }));
    assert.equal(noText.status, 400);

    const tooLong = await handler(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: JSON.stringify({ text: 'x'.repeat(5001) }),
    }));
    assert.equal(tooLong.status, 400);
    assert.equal(calls.upstream.length, 0, 'invalid shapes never reach the paid fetch');

    const options = await handler(new Request(`${BASE}/clinic-speech`, { method: 'OPTIONS' }));
    assert.equal(options.status, 200, 'CORS preflight stays as deployed');

    const unconfigured = makeHandler({
      env: { ...ENV, BLAND_API_KEY: null, BLAND_VOICE_ID: null },
      fetchImpl: mockFetch(routes),
    });
    const notConfigured = await unconfigured(new Request(`${BASE}/clinic-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_TOKEN}` },
      body: JSON.stringify({ text: 'hello' }),
    }));
    assert.equal(notConfigured.status, 503, 'missing operator secrets stay a 503');
  });
});
