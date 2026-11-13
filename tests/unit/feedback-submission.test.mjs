// Unit tests for the feedback-submissions Edge Function boundary (issue #157).
//
// Node 22 with injected fakes: no Deno, no network, no Supabase project.
// The fake fetch routes on URL substrings like the public-clinic-api suite.
//
// Coverage (tracer bullet, spec #156 / ticket #157):
//   * strict submission validation — unknown fields, consent, Egyptian mobile
//     phone (local + international), control characters, length limits,
//     rating range, language, submission token
//   * one storage RPC call per accepted request, never on a rejected one
//   * idempotent retry (same submission token replays the committed answer)
//   * safe failure responses — no raw database errors leaked

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler, normalizeEgyptianPhone } = await import(
  '../../supabase/functions/feedback-submissions/handler.js'
);

const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
};
const BASE = 'https://edge.public.invalid/feedback-submissions';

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

const submitFeedbackRoutes = (verdict) => [
  ['/rpc/submit_feedback', () => ({ status: 200, body: verdict })],
];

/** A complete, valid submission; each rejection test bends one field. */
const validBody = () => ({
  submission_token: 'tok-0123456789abcdef',
  patient_name: 'محمد أحمد',
  patient_phone: '01001234567',
  patient_email: '',
  language: 'ar',
  overall_rating: 5,
  consented: true,
});

const postFeedback = async (fetchImpl, body, env = ENV) => {
  const handler = makeHandler({ env, fetchImpl });
  const res = await handler(
    new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  const responseBody = await res.json().catch(() => null);
  return { status: res.status, body: responseBody };
};

describe('feedback submission boundary (Node 22, mocked HTTP)', () => {
  test('method: GET is refused with 405 before any validation or call', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(new Request(BASE, { method: 'GET' }));
    assert.equal(res.status, 405);
    assert.equal((await res.json()).code, 'method_not_allowed');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('unconfigured backend answers a safe 503 before any call', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({
      env: { SUPABASE_URL: ENV.SUPABASE_URL },
      fetchImpl,
    });
    const res = await handler(
      new Request(BASE, { method: 'POST', body: JSON.stringify(validBody()) }),
    );
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'backend_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('malformed JSON is refused without touching the database', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const res = await handler(
      new Request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      }),
    );
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'invalid_json');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('unknown fields are rejected — nothing beyond the allowlist is accepted', async () => {
    for (const extra of [
      { timezone: 'Africa/Cairo' },
      { processing_status: 'sent' },
      { feedback_code: 'FB-2026-AAAAAAAA' },
      { consented_at: '2026-11-13T00:00:00Z' },
    ]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, { ...validBody(), ...extra });
      assert.equal(status, 400, JSON.stringify(extra));
      assert.equal(body.code, 'unknown_field');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('missing or false consent is rejected — consent_required, never stored', async () => {
    for (const consented of [false, 'yes', undefined]) {
      const fetchImpl = mockFetch([]);
      const body = validBody();
      if (consented === undefined) delete body.consented;
      else body.consented = consented;
      const { status, body: resBody } = await postFeedback(fetchImpl, body);
      assert.equal(status, 400, String(consented));
      assert.equal(resBody.code, 'consent_required');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('invalid phones are rejected — Egyptian mobile only, local or international', async () => {
    for (const phone of [
      '012345',              // too short
      '01901234567',         // 19 is not an Egyptian mobile prefix
      '0500123456',          // landline-style prefix
      '+20100123456',        // 11-digit national number, wrong length
      '+201901234567',       // international with an invalid prefix
      '00000000000',         // repeated digits
      '0100123456a',         // letters
      '0100\t1234567',       // control characters
    ]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, { ...validBody(), patient_phone: phone });
      assert.equal(status, 400, phone);
      assert.equal(body.code, 'invalid_phone');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('over-long text is rejected at the boundary limits', async () => {
    const fetchImpl = mockFetch([]);
    const { status, body: resBody } = await postFeedback(fetchImpl, {
      ...validBody(),
      patient_name: 'أ'.repeat(201),
    });
    assert.equal(status, 400);
    assert.equal(resBody.code, 'invalid_name');

    const fetchImpl2 = mockFetch([]);
    const { status: status2, body: resBody2 } = await postFeedback(fetchImpl2, {
      ...validBody(),
      patient_email: `${'a'.repeat(190)}@example.com`,
    });
    assert.equal(status2, 400);
    assert.equal(resBody2.code, 'invalid_email');
    assert.equal(fetchImpl2.calls.length, 0);
  });

  test('rating must be an integer 1-5; language must be ar or en', async () => {
    for (const overall_rating of [0, 6, 4.5, '5', null]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, { ...validBody(), overall_rating });
      assert.equal(status, 400, String(overall_rating));
      assert.equal(body.code, 'invalid_rating');
      assert.equal(fetchImpl.calls.length, 0);
    }
    for (const language of ['fr', 'ar-EG', 1, '']) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, { ...validBody(), language });
      assert.equal(status, 400, String(language));
      assert.equal(body.code, 'invalid_language');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('a missing or malformed submission token is rejected', async () => {
    for (const submission_token of [undefined, '', 'short', { id: 1 }, 'x'.repeat(201)]) {
      const fetchImpl = mockFetch([]);
      const body = validBody();
      if (submission_token === undefined) delete body.submission_token;
      else body.submission_token = submission_token;
      const { status, body: resBody } = await postFeedback(fetchImpl, body);
      assert.equal(status, 400, JSON.stringify(submission_token));
      assert.equal(resBody.code, 'invalid_token');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('phone normalization: local, international, and spaced forms collapse to one E.164 value', () => {
    assert.equal(normalizeEgyptianPhone('01001234567'), '+201001234567');
    assert.equal(normalizeEgyptianPhone('+20 100 123 4567'), '+201001234567');
    assert.equal(normalizeEgyptianPhone('00201001234567'), '+201001234567');
    assert.equal(normalizeEgyptianPhone('+201001234567'), '+201001234567');
    assert.equal(normalizeEgyptianPhone('01112345678'), '+201112345678');
    assert.equal(normalizeEgyptianPhone('01212345678'), '+201212345678');
    assert.equal(normalizeEgyptianPhone('01512345678'), '+201512345678');
    assert.equal(normalizeEgyptianPhone('01901234567'), null);
    assert.equal(normalizeEgyptianPhone('012345'), null);
    assert.equal(normalizeEgyptianPhone('abc'), null);
  });

  test('accepted submission calls the storage RPC exactly once with the canonical values', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status, body } = await postFeedback(fetchImpl, {
      ...validBody(),
      patient_name: '  محمد\u0007 أحمد ',
      patient_phone: '+20 100 123 4567',
      patient_email: 'patient@example.com',
    });
    assert.equal(status, 200);
    assert.deepEqual(body, {
      ok: true,
      code: null,
      data: { feedback_code: 'FB-2026-K7QM2X4P', duplicate: false },
    });

    assert.equal(fetchImpl.calls.length, 1, 'exactly one storage call');
    const call = fetchImpl.calls[0];
    assert.ok(call.url.includes('/rpc/submit_feedback'), call.url);
    assert.equal(call.headers.authorization, `Bearer ${ENV.SUPABASE_ANON_KEY}`);
    assert.equal(call.headers.apikey, ENV.SUPABASE_ANON_KEY);
    assert.deepEqual(call.body, {
      p_submission_token: 'tok-0123456789abcdef',
      p_patient_name: 'محمد أحمد', // trimmed, control characters stripped
      p_patient_phone: '+201001234567', // canonical E.164
      p_patient_email: 'patient@example.com',
      p_language: 'ar',
      p_overall_rating: 5,
      p_consented: true,
    });
  });

  test('an optional email left empty is passed as null, not an empty string', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    await postFeedback(fetchImpl, validBody());
    assert.equal(fetchImpl.calls[0].body.p_patient_email, null);
  });

  test('idempotent retry: the same submission token replays the committed answer', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: true, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const first = await postFeedback(fetchImpl, validBody());
    const retry = await postFeedback(fetchImpl, validBody());
    assert.equal(first.status, 200);
    assert.equal(retry.status, 200);
    assert.equal(first.body.data.feedback_code, retry.body.data.feedback_code);
    assert.equal(retry.body.data.duplicate, true, 'the retry is flagged as a replay');
  });

  test('an RPC refusal is surfaced with its safe verdict code and never a success', async () => {
    const fetchImpl = mockFetch(submitFeedbackRoutes({ ok: false, code: 'consent_required' }));
    const { status, body } = await postFeedback(fetchImpl, validBody());
    assert.equal(status, 400);
    assert.equal(body.code, 'consent_required');
  });

  test('a data-layer failure answers 503 unavailable — never a raw error echo', async () => {
    const failingFetch = async () => { throw new Error('connection refused'); };
    const { status, body } = await postFeedback(failingFetch, validBody());
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');

    const http500 = mockFetch([['/rpc/submit_feedback', () => ({ status: 500, body: { message: 'boom' } })]]);
    const res = await postFeedback(http500, validBody());
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'unavailable');
  });

  test('a raised database contact check surfaces its safe verdict code', async () => {
    // The storage trigger raises check_violation with the verdict message;
    // PostgREST wraps it as a 400 carrying that message.
    const fetchImpl = mockFetch([
      ['/rpc/submit_feedback', () => ({ status: 400, body: { code: 'check_violation', message: 'invalid_phone' } })],
    ]);
    const { status, body } = await postFeedback(fetchImpl, validBody());
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_phone');
  });

  test('a malformed RPC answer is a refusal, not a success', async () => {
    for (const verdict of [null, {}, { ok: true }, { ok: true, feedback_code: 'garbage' }]) {
      const fetchImpl = mockFetch(submitFeedbackRoutes(verdict));
      const { status, body } = await postFeedback(fetchImpl, validBody());
      assert.ok(status >= 400, JSON.stringify(verdict));
      assert.notEqual(body.ok, true);
      assert.equal(fetchImpl.calls.length, 1);
    }
  });
});
