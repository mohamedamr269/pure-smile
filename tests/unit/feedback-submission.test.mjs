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
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
};
const BASE = 'https://edge.public.invalid/feedback-submissions';

/** Routing fake fetch matching on URL substrings, recording every call. */
const mockFetch = (routes) => {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    for (const [selector, respond] of routes) {
      if (String(url).includes(selector)) {
        const verdict = respond(calls.length, url, init) ?? {};
        // A hanging endpoint: the promise rejects only when the caller's
        // AbortSignal fires, so timeout behavior is exercised for real.
        if (verdict.hang) {
          return new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        const { status = 200, body = {} } = verdict;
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
  ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: { allowed: true, limit: 5, remaining: 4 } })],
  ['/rpc/submit_feedback', () => ({ status: 200, body: verdict })],
];

/** Gateway headers of an ordinary human submission (issue #158): the
 *  limiter keys on the forwarded IP, so every acceptance-path test carries
 *  one. Use a DISTINCT value per acceptance test when the limiter's
 *  per-IP budget could otherwise interfere. */
const HUMAN_HEADERS = () => ({ 'x-forwarded-for': `203.0.113.${1 + Math.floor(Math.random() * 200)}` });

/** A complete, valid submission; each rejection test bends one field.
 *  The visit date is deliberately far in the past so it stays valid
 *  regardless of when the suite runs (issue #159). */
const validBody = () => ({
  submission_token: 'tok-0123456789abcdef',
  patient_name: 'محمد أحمد',
  patient_phone: '01001234567',
  patient_email: '',
  language: 'ar',
  service_slug: 'teeth-cleaning',
  doctor_slug: 'dr-hany',
  visit_date: '2026-01-15',
  answers: {
    staff_satisfaction: 'satisfied',
    waiting_time: 'average',
    cleanliness: 'good',
    doctor_clear_helpful: 'yes_absolutely',
    recommend: 'definitely',
    contact_requested: false,
  },
  free_text: '',
  overall_rating: 5,
  consented: true,
});

const postFeedback = async (fetchImpl, body, env = ENV, headers = {}, deps = {}) => {
  const handler = makeHandler({ env, fetchImpl, ...deps });
  const res = await handler(
    new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
  const responseBody = await res.json().catch(() => null);
  return { status: res.status, body: responseBody, res };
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
    }, ENV, { 'x-forwarded-for': '203.0.113.9' });
    assert.equal(status, 200);
    assert.deepEqual(body, {
      ok: true,
      code: null,
      data: { feedback_code: 'FB-2026-K7QM2X4P', duplicate: false },
    });

    assert.equal(fetchImpl.calls.length, 2, 'one limiter call + one storage call');
    const limiter = fetchImpl.calls[0];
    assert.ok(limiter.url.includes('/rpc/check_public_api_rate_limit'), limiter.url);
    assert.equal(limiter.headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY, 'the limiter runs under the service role');
    assert.equal(limiter.body.p_limit, 5, 'default: five submissions');
    assert.equal(limiter.body.p_window_seconds, 600, 'default: per ten minutes');
    assert.match(limiter.body.p_client_key, /^[0-9a-f]{64}$/, 'the client key is a pre-hashed SHA-256');
    const call = fetchImpl.calls[1];
    assert.ok(call.url.includes('/rpc/submit_feedback'), call.url);
    assert.equal(call.headers.authorization, `Bearer ${ENV.SUPABASE_ANON_KEY}`);
    assert.equal(call.headers.apikey, ENV.SUPABASE_ANON_KEY);
    assert.deepEqual(call.body, {
      p_submission_token: 'tok-0123456789abcdef',
      p_patient_name: 'محمد أحمد', // trimmed, control characters stripped
      p_patient_phone: '+201001234567', // canonical E.164
      p_patient_email: 'patient@example.com',
      p_language: 'ar',
      p_service_slug: 'teeth-cleaning',
      p_doctor_slug: 'dr-hany',
      p_visit_date: '2026-01-15',
      p_answers: {
        staff_satisfaction: 'satisfied',
        waiting_time: 'average',
        cleanliness: 'good',
        doctor_clear_helpful: 'yes_absolutely',
        recommend: 'definitely',
        contact_requested: false,
      },
      p_free_text: null,
      p_overall_rating: 5,
      p_consented: true,
    });
  });

  test('an optional email left empty is passed as null, not an empty string', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(fetchImpl.calls[1].body.p_patient_email, null);
  });

  test('idempotent retry: the same submission token replays the committed answer', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: true, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const first = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    const retry = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(first.status, 200);
    assert.equal(retry.status, 200);
    assert.equal(first.body.data.feedback_code, retry.body.data.feedback_code);
    assert.equal(retry.body.data.duplicate, true, 'the retry is flagged as a replay');
  });

  test('an RPC refusal is surfaced with its safe verdict code and never a success', async () => {
    const fetchImpl = mockFetch(submitFeedbackRoutes({ ok: false, code: 'consent_required' }));
    const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(status, 400);
    assert.equal(body.code, 'consent_required');
  });

  test('a data-layer failure answers 503 unavailable — never a raw error echo', async () => {
    const failingFetch = async () => { throw new Error('connection refused'); };
    const { status, body } = await postFeedback(failingFetch, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');

    const http500 = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: { allowed: true, limit: 5, remaining: 4 } })],
      ['/rpc/submit_feedback', () => ({ status: 500, body: { message: 'boom' } })],
    ]);
    const res = await postFeedback(http500, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'unavailable');
  });

  test('a raised database contact check surfaces its safe verdict code', async () => {
    // The storage trigger raises check_violation with the verdict message;
    // PostgREST wraps it as a 400 carrying that message.
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: { allowed: true, limit: 5, remaining: 4 } })],
      ['/rpc/submit_feedback', () => ({ status: 400, body: { code: 'check_violation', message: 'invalid_phone' } })],
    ]);
    const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_phone');
  });

  test('a malformed RPC answer is a refusal, not a success', async () => {
    for (const verdict of [null, {}, { ok: true }, { ok: true, feedback_code: 'garbage' }]) {
      const fetchImpl = mockFetch(submitFeedbackRoutes(verdict));
      const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
      assert.ok(status >= 400, JSON.stringify(verdict));
      assert.notEqual(body.ok, true);
      assert.equal(fetchImpl.calls.length, 2, 'limiter + storage, no third call');
    }
  });
});

describe('visit details validation (issue #159, mocked HTTP)', () => {
  // A submission with an injected "today" so the future-date rule is
  // deterministic no matter when the suite runs.
  const postWithToday = async (fetchImpl, body, todayCairo) => {
    const handler = makeHandler({ env: ENV, fetchImpl, todayCairo });
    const res = await handler(
      new Request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...HUMAN_HEADERS() },
        body: JSON.stringify(body),
      }),
    );
    const responseBody = await res.json().catch(() => null);
    return { status: res.status, body: responseBody };
  };

  const bodyForToday = () => ({ ...validBody(), visit_date: '2026-11-10' });

  test('the storage RPC receives the visit details unchanged', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postWithToday(fetchImpl, validBody(), '2026-11-13');
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls[1].body.p_service_slug, 'teeth-cleaning');
    assert.equal(fetchImpl.calls[1].body.p_doctor_slug, 'dr-hany');
    assert.equal(fetchImpl.calls[1].body.p_visit_date, '2026-01-15');
  });

  test('a missing, empty, or malformed service slug is rejected with invalid_service', async () => {
    for (const service_slug of [undefined, '', '   ', 'teeth cleaning', 'a'.repeat(121), { id: 1 }]) {
      const fetchImpl = mockFetch([]);
      const body = bodyForToday();
      if (service_slug === undefined) delete body.service_slug;
      else body.service_slug = service_slug;
      const { status, body: resBody } = await postWithToday(fetchImpl, body, '2026-11-13');
      assert.equal(status, 400, JSON.stringify(service_slug));
      assert.equal(resBody.code, 'invalid_service');
      assert.equal(fetchImpl.calls.length, 0, 'no database call for a bad service');
    }
  });

  test('a missing, empty, or malformed doctor slug is rejected with invalid_doctor', async () => {
    for (const doctor_slug of [undefined, '', '   ', 'dr hany', 'd'.repeat(121), []]) {
      const fetchImpl = mockFetch([]);
      const body = bodyForToday();
      if (doctor_slug === undefined) delete body.doctor_slug;
      else body.doctor_slug = doctor_slug;
      const { status, body: resBody } = await postWithToday(fetchImpl, body, '2026-11-13');
      assert.equal(status, 400, JSON.stringify(doctor_slug));
      assert.equal(resBody.code, 'invalid_doctor');
      assert.equal(fetchImpl.calls.length, 0, 'no database call for a bad doctor');
    }
  });

  test('a visit date in the future (Cairo calendar) is rejected with invalid_visit_date', async () => {
    for (const visit_date of ['2026-11-14', '2027-01-01']) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postWithToday(fetchImpl, { ...bodyForToday(), visit_date }, '2026-11-13');
      assert.equal(status, 400, visit_date);
      assert.equal(body.code, 'invalid_visit_date');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('today itself (Cairo) is accepted; a past date is accepted', async () => {
    for (const visit_date of ['2026-11-13', '2026-11-12', '2020-02-29']) {
      const fetchImpl = mockFetch(
        submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
      );
      const { status } = await postWithToday(fetchImpl, { ...bodyForToday(), visit_date }, '2026-11-13');
      assert.equal(status, 200, visit_date);
    }
  });

  test('a non-calendar or non-ISO visit date is rejected with invalid_visit_date', async () => {
    for (const visit_date of [
      '2026-02-30',            // not a real calendar day
      '2026-2-3',              // not zero-padded
      '13/11/2026',            // wrong order/format
      '2026-11-13T10:00:00Z',  // a timestamp, not a date
      'yesterday',
      20261110,                // a number
      null,
    ]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postWithToday(fetchImpl, { ...bodyForToday(), visit_date }, '2026-11-13');
      assert.equal(status, 400, JSON.stringify(visit_date));
      assert.equal(body.code, 'invalid_visit_date');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('control characters in catalog slugs never reach the database', async () => {
    for (const [field, code] of [['service_slug', 'invalid_service'], ['doctor_slug', 'invalid_doctor']]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postWithToday(
        fetchImpl,
        { ...bodyForToday(), [field]: 'dr-\u0007hany' },
        '2026-11-13',
      );
      assert.equal(status, 400, field);
      assert.equal(body.code, code);
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('an RPC catalog refusal is surfaced with its safe verdict code', async () => {
    for (const code of ['invalid_service', 'invalid_doctor', 'doctor_service_mismatch', 'invalid_visit_date']) {
      const fetchImpl = mockFetch(submitFeedbackRoutes({ ok: false, code }));
      const { status, body } = await postWithToday(fetchImpl, bodyForToday(), '2026-11-13');
      assert.equal(status, 400, code);
      assert.equal(body.code, code);
    }
  });
});

describe('base questions and free text (issue #160, mocked HTTP)', () => {
  const validAnswers = () => ({
    staff_satisfaction: 'satisfied',
    waiting_time: 'average',
    cleanliness: 'good',
    doctor_clear_helpful: 'yes_absolutely',
    recommend: 'definitely',
    contact_requested: false,
  });

  test('the storage RPC receives the cleaned answers and the trimmed free text', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      answers: { ...validAnswers(), contact_requested: true },
      free_text: '  خدمة ممتازة\u0007 بشكل عام  ',
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls.length, 2);
    assert.deepEqual(fetchImpl.calls[1].body.p_answers, {
      staff_satisfaction: 'satisfied',
      waiting_time: 'average',
      cleanliness: 'good',
      doctor_clear_helpful: 'yes_absolutely',
      recommend: 'definitely',
      contact_requested: true,
    });
    assert.equal(fetchImpl.calls[1].body.p_free_text, 'خدمة ممتازة بشكل عام'); // trimmed, control char gone
  });

  test('an empty or absent free text is passed as null — the comments step is optional', async () => {
    for (const free_text of [undefined, '', '   ']) {
      const fetchImpl = mockFetch(
        submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
      );
      const body = validBody();
      if (free_text === undefined) delete body.free_text;
      else body.free_text = free_text;
      const { status } = await postFeedback(fetchImpl, body, ENV, HUMAN_HEADERS());
      assert.equal(status, 200, JSON.stringify(free_text));
      assert.equal(fetchImpl.calls[1].body.p_free_text, null);
    }
  });

  test('every base question is required: a missing or empty answer is a per-question field error', async () => {
    for (const question of Object.keys(validAnswers())) {
      for (const value of [undefined, null, '']) {
        const fetchImpl = mockFetch([]);
        const answers = { ...validAnswers() };
        if (value === undefined) delete answers[question];
        else answers[question] = value;
        const { status, body } = await postFeedback(fetchImpl, { ...validBody(), answers });
        assert.equal(status, 400, `${question} = ${JSON.stringify(value)}`);
        assert.equal(body.code, `invalid_${question}`);
        assert.equal(fetchImpl.calls.length, 0, 'no database call for a missing answer');
      }
    }
  });

  test('an answer outside the agreed value vocabulary is a per-question field error', async () => {
    const badValues = {
      staff_satisfaction: ['excellent', 'good', 5, true, 'VERY_SATISFIED'],
      waiting_time: ['very_satisfied', 'poor boy', 3, null],
      cleanliness: ['satisfied', 4, {}],
      doctor_clear_helpful: ['yes', 'definitely', 7],
      recommend: ['yes_absolutely', 'maybe', '2'],
      contact_requested: ['yes', 'no', 1, 'true', null],
    };
    for (const [question, values] of Object.entries(badValues)) {
      for (const value of values) {
        const fetchImpl = mockFetch([]);
        const { status, body } = await postFeedback(fetchImpl, {
          ...validBody(),
          answers: { ...validAnswers(), [question]: value },
        });
        assert.equal(status, 400, `${question} = ${JSON.stringify(value)}`);
        assert.equal(body.code, `invalid_${question}`);
        assert.equal(fetchImpl.calls.length, 0);
      }
    }
  });

  test('an unknown question key inside answers is rejected — nothing unmodeled passes', async () => {
    for (const extra of [
      { liked_least: 'the waiting room' },
      { overall_rating: 5 },
      { free_text: 'sneaky' },
      { improvement_areas: ['staff'] }, // an inactive branch's key (rating 5)
    ]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        answers: { ...validAnswers(), ...extra },
      });
      assert.equal(status, 400, JSON.stringify(extra));
      assert.equal(body.code, 'invalid_answers');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('a non-object answers field is rejected', async () => {
    for (const answers of [null, 'satisfied', 42, [], true]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, { ...validBody(), answers });
      assert.equal(status, 400, JSON.stringify(answers));
      assert.equal(body.code, 'invalid_answers');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('the free text is capped at 1000 characters', async () => {
    const fetchImpl = mockFetch([]);
    const { status, body } = await postFeedback(fetchImpl, {
      ...validBody(),
      free_text: 'أ'.repeat(1001),
    });
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_free_text');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('control characters never survive in the free text', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      free_text: 'line\u0007broken\u001ftext',
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls[1].body.p_free_text, 'linebrokentext');
  });

  test('an RPC answers/free-text refusal is surfaced with its safe verdict code', async () => {
    for (const code of ['invalid_answers', 'invalid_free_text', 'invalid_staff_satisfaction', 'invalid_recommend']) {
      const fetchImpl = mockFetch(submitFeedbackRoutes({ ok: false, code }));
      const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
      assert.equal(status, 400, code);
      assert.equal(body.code, code);
    }
  });
});

describe('spam hardening: per-IP rate limit and honeypot (issue #158, mocked HTTP)', () => {
  /** Every accepted submission in these tests carries a gateway IP so the
   *  limiter's client key is deterministic. */
  const withIp = { 'x-forwarded-for': '203.0.113.7' };

  test('the honeypot answers a silent success and never calls the database', async () => {
    for (const website of ['http://spam.example', '   ', 'buy-now']) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(
        fetchImpl,
        { ...validBody(), website },
        ENV,
        withIp,
      );
      assert.equal(status, 200, JSON.stringify(website));
      assert.deepEqual(body, {
        ok: true,
        code: null,
        data: { feedback_code: null, duplicate: false },
      });
      assert.equal(fetchImpl.calls.length, 0, 'no limiter and no storage call for a bot');
    }
  });

  test('a honeypot hit is classified before rate limiting: even the limiter is not called', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: { allowed: false, limit: 5, remaining: 0 } })],
    ]);
    await postFeedback(fetchImpl, { ...validBody(), website: 'spam' }, ENV, withIp);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('an empty or absent honeypot field is a normal human submission', async () => {
    for (const website of [undefined, '', null]) {
      const fetchImpl = mockFetch(
        submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
      );
      const body = validBody();
      if (website === undefined) delete body.website;
      else body.website = website;
      const { status } = await postFeedback(fetchImpl, body, ENV, withIp);
      assert.equal(status, 200, JSON.stringify(website));
      assert.equal(fetchImpl.calls.length, 2, 'limiter + storage');
    }
  });

  test('a refused limiter verdict is a 429 with retry-after and no storage call', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: { allowed: false, limit: 5, remaining: 0 } })],
    ]);
    const { status, body, res } = await postFeedback(fetchImpl, validBody(), ENV, withIp);
    assert.equal(status, 429);
    assert.equal(body.code, 'too_many_requests');
    assert.equal(fetchImpl.calls.length, 1, 'no storage call after the refusal');
    assert.match(res.headers.get('retry-after') ?? '', /^\d+$/, 'a numeric retry-after header');
    assert.equal(body.retry_after_seconds > 0, true);
  });

  test('the limiter client key is the SHA-256 of the forwarded IP and the scope salt', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    await postFeedback(fetchImpl, validBody(), ENV, withIp);
    const limiter = fetchImpl.calls[0];
    const expected = await (async () => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('203.0.113.7\nfeedback-submissions'));
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    })();
    assert.equal(limiter.body.p_client_key, expected);
    assert.equal(limiter.body.p_limit, 5);
    assert.equal(limiter.body.p_window_seconds, 600);
  });

  test('a blank forwarded IP cannot share one unbounded bucket', async () => {
    for (const headers of [{}, { 'x-forwarded-for': '' }, { 'x-forwarded-for': '   ' }]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, headers);
      assert.equal(status, 400, JSON.stringify(headers));
      assert.equal(body.code, 'invalid_client');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('a limiter RPC failure is a safe 503 with no storage call', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => { throw new Error('limiter down'); }],
    ]);
    const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, withIp);
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');
    assert.equal(fetchImpl.calls.length, 1, 'the storage seam is never reached');
  });

  test('a non-ok limiter HTTP status is also a safe 503', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 500, body: { message: 'boom' } })],
    ]);
    const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, withIp);
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('missing SUPABASE_SERVICE_ROLE_KEY is a 503 before any call: the limiter cannot run', async () => {
    const fetchImpl = mockFetch([]);
    const { status, body } = await postFeedback(
      fetchImpl,
      validBody(),
      { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_ANON_KEY: ENV.SUPABASE_ANON_KEY },
      withIp,
    );
    assert.equal(status, 503);
    assert.equal(body.code, 'backend_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('the rate-limit knobs are env-configurable within safe clamps', async () => {
    const env = {
      ...ENV,
      FEEDBACK_RATE_LIMIT: '3',
      FEEDBACK_RATE_LIMIT_WINDOW_SECONDS: '120',
    };
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    await postFeedback(fetchImpl, validBody(), env, withIp);
    assert.equal(fetchImpl.calls[0].body.p_limit, 3);
    assert.equal(fetchImpl.calls[0].body.p_window_seconds, 120);
  });
});

describe('conditional rating branches (issue #161, mocked HTTP)', () => {
  const baseAnswers = () => ({
    staff_satisfaction: 'satisfied',
    waiting_time: 'average',
    cleanliness: 'good',
    doctor_clear_helpful: 'yes_absolutely',
    recommend: 'definitely',
    contact_requested: false,
  });

  test('rating 4-5: the optional liked_most free text is cleaned and stored', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      overall_rating: 5,
      answers: { ...baseAnswers(), liked_most: '  الدكتور كان ممتاز\u0007 معايا  ' },
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    const stored = fetchImpl.calls[1].body.p_answers;
    assert.equal(stored.liked_most, 'الدكتور كان ممتاز معايا'); // trimmed, control char gone
    assert.equal(stored.improvement_areas, undefined, 'no neutral-branch key');
    assert.equal(stored.problem_categories, undefined, 'no negative-branch key');
  });

  test('rating 4-5: liked_most is optional and absent means absent', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, { ...validBody(), overall_rating: 4 }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls[1].body.p_answers.liked_most, undefined);
  });

  test('inactive-branch answers are refused — nothing unmodeled is stored (issue #161)', async () => {
    const cases = [
      // A rating-5 sender cannot smuggle neutral- or negative-branch keys.
      { rating: 5, key: 'improvement_areas', value: ['waiting_time'] },
      { rating: 4, key: 'improvement_text', value: 'please improve' },
      { rating: 5, key: 'problem_categories', value: ['staff'] },
      { rating: 4, key: 'involved_party', value: 'doctor' },
      { rating: 5, key: 'problem_description', value: 'a long enough description' },
      // A rating-3 sender cannot carry positive- or negative-branch keys.
      { rating: 3, key: 'liked_most', value: 'the doctor' },
      { rating: 3, key: 'involved_party', value: 'reception' },
      // A rating-1 sender cannot carry positive- or neutral-branch keys.
      { rating: 1, key: 'liked_most', value: 'nothing' },
      { rating: 2, key: 'improvement_areas', value: ['pricing'] },
    ];
    for (const { rating, key, value } of cases) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        overall_rating: rating,
        answers: { ...baseAnswers(), [key]: value },
      }, ENV, HUMAN_HEADERS());
      assert.equal(status, 400, `${rating} with ${key}`);
      assert.equal(body.code, 'invalid_answers', `${rating} with ${key}`);
      assert.equal(fetchImpl.calls.length, 0, `no database call for ${key} at rating ${rating}`);
    }
  });

  test('rating 3: improvement areas are a required multi-select from the fixed vocabulary', async () => {
    for (const improvement_areas of [undefined, [], null, 'waiting_time', ['excellent'], ['waiting_time', 'waiting_time'], { a: 1 }]) {
      const fetchImpl = mockFetch([]);
      const answers = { ...baseAnswers() };
      if (improvement_areas === undefined) delete answers.improvement_areas;
      else answers.improvement_areas = improvement_areas;
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        overall_rating: 3,
        answers,
      }, ENV, HUMAN_HEADERS());
      assert.equal(status, 400, JSON.stringify(improvement_areas));
      assert.equal(body.code, 'invalid_improvement_areas');
      assert.equal(fetchImpl.calls.length, 0);
    }
    // A real multi-select passes and keeps its identifiers.
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      overall_rating: 3,
      answers: { ...baseAnswers(), improvement_areas: ['waiting_time', 'pricing'] },
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.deepEqual(fetchImpl.calls[1].body.p_answers.improvement_areas, ['waiting_time', 'pricing']);
  });

  test('rating 3: the improvement text is optional, cleaned, and capped', async () => {
    // Present and cleaned.
    const kept = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const keptRes = await postFeedback(kept, {
      ...validBody(),
      overall_rating: 3,
      answers: { ...baseAnswers(), improvement_areas: ['staff'], improvement_text: '  زمن الانتظار\u0007 طويل  ' },
    }, ENV, HUMAN_HEADERS());
    assert.equal(keptRes.status, 200);
    assert.equal(kept.calls[1].body.p_answers.improvement_text, 'زمن الانتظار طويل');

    // Over the cap.
    const capped = mockFetch([]);
    const cappedRes = await postFeedback(capped, {
      ...validBody(),
      overall_rating: 3,
      answers: { ...baseAnswers(), improvement_areas: ['staff'], improvement_text: 'أ'.repeat(1001) },
    }, ENV, HUMAN_HEADERS());
    assert.equal(cappedRes.status, 400);
    assert.equal(cappedRes.body.code, 'invalid_improvement_text');
  });

  test('rating 1-2: problem categories, involved party, and a 20-character description are required', async () => {
    const negative = { ...baseAnswers(), problem_categories: ['staff'], involved_party: 'doctor', problem_description: 'الدكتور لم يشرح خطة العلاج بالتفصيل المطلوب أبدا' };
    // Requiredness: each key missing in turn.
    for (const key of ['problem_categories', 'involved_party', 'problem_description']) {
      const fetchImpl = mockFetch([]);
      const answers = { ...negative };
      delete answers[key];
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        overall_rating: 1,
        answers,
      }, ENV, HUMAN_HEADERS());
      assert.equal(status, 400, `missing ${key}`);
      assert.equal(body.code, `invalid_${key}`);
      assert.equal(fetchImpl.calls.length, 0);
    }
    // The happy path stores everything.
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      overall_rating: 2,
      answers: negative,
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    const stored = fetchImpl.calls[1].body.p_answers;
    assert.deepEqual(stored.problem_categories, ['staff']);
    assert.equal(stored.involved_party, 'doctor');
    assert.equal(stored.problem_description, 'الدكتور لم يشرح خطة العلاج بالتفصيل المطلوب أبدا');
    assert.equal(stored.involved_name, undefined, 'the doctor party carries no separate name');
  });

  test('rating 1-2: the problem description enforces its 20-character minimum after cleanup', async () => {
    for (const problem_description of ['too short', 'قصير جدًا', 'a'.repeat(19)]) {
      const fetchImpl = mockFetch([]);
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        overall_rating: 2,
        answers: {
          ...baseAnswers(),
          problem_categories: ['other'],
          involved_party: 'reception',
          problem_description,
        },
      }, ENV, HUMAN_HEADERS());
      assert.equal(status, 400, JSON.stringify(problem_description));
      assert.equal(body.code, 'invalid_problem_description');
      assert.equal(fetchImpl.calls.length, 0);
    }
    // Exactly 20 characters passes (the boundary).
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const { status } = await postFeedback(fetchImpl, {
      ...validBody(),
      overall_rating: 2,
      answers: {
        ...baseAnswers(),
        problem_categories: ['other'],
        involved_party: 'other',
        problem_description: 'a'.repeat(20),
      },
    }, ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls[1].body.p_answers.problem_description, 'a'.repeat(20));
  });

  test('rating 1-2: the involved party is a single value from its closed vocabulary', async () => {
    for (const involved_party of [undefined, '', 'manager', ['doctor'], 3, null]) {
      const fetchImpl = mockFetch([]);
      const answers = {
        ...baseAnswers(),
        problem_categories: ['facilities'],
        problem_description: 'a description long enough to pass',
      };
      if (involved_party === undefined) delete answers.involved_party;
      else answers.involved_party = involved_party;
      const { status, body } = await postFeedback(fetchImpl, {
        ...validBody(),
        overall_rating: 2,
        answers,
      }, ENV, HUMAN_HEADERS());
      assert.equal(status, 400, JSON.stringify(involved_party));
      assert.equal(body.code, 'invalid_involved_party');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('rating 1-2: the staff/reception name-or-role field is optional, cleaned, and capped', async () => {
    const kept = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: 'FB-2026-K7QM2X4P' }),
    );
    const keptRes = await postFeedback(kept, {
      ...validBody(),
      overall_rating: 1,
      answers: {
        ...baseAnswers(),
        problem_categories: ['staff'],
        involved_party: 'reception',
        involved_name: '  موظفة الاستقبال\u0007 سارة  ',
        problem_description: 'الاستقبال تأخر في الرد على المكالمات أكثر من اللازم',
      },
    }, ENV, HUMAN_HEADERS());
    assert.equal(keptRes.status, 200);
    assert.equal(kept.calls[1].body.p_answers.involved_name, 'موظفة الاستقبال سارة');

    const capped = mockFetch([]);
    const cappedRes = await postFeedback(capped, {
      ...validBody(),
      overall_rating: 1,
      answers: {
        ...baseAnswers(),
        problem_categories: ['staff'],
        involved_party: 'staff',
        involved_name: 'أ'.repeat(1001),
        problem_description: 'a description long enough to pass the minimum',
      },
    }, ENV, HUMAN_HEADERS());
    assert.equal(cappedRes.status, 400);
    assert.equal(cappedRes.body.code, 'invalid_involved_name');
  });

  test('an RPC branch refusal is surfaced with its safe verdict code', async () => {
    for (const code of ['invalid_improvement_areas', 'invalid_problem_description', 'invalid_involved_party']) {
      const fetchImpl = mockFetch(submitFeedbackRoutes({ ok: false, code }));
      const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
      assert.equal(status, 400, code);
      assert.equal(body.code, code);
    }
  });
});

describe('webhook delivery and processing status (issue #162, mocked HTTP)', () => {
  const FEEDBACK_CODE = 'FB-2026-K7QM2X4P';

  /** The stored row the delivery path reads back (source of truth for the
   *  payload). Deliberately a rating-3 neutral-branch submission so the
   *  payload's answers show exactly base + active branch keys. */
  const storedRow = () => [{
    feedback_code: FEEDBACK_CODE,
    created_at: '2026-11-14T10:00:00.000Z',
    language: 'ar',
    patient_name: 'محمد أحمد',
    patient_phone: '+201001234567',
    patient_email: null,
    service_slug: 'teeth-cleaning',
    doctor_slug: 'dr-hany',
    visit_date: '2026-01-15',
    overall_rating: 3,
    answers: {
      staff_satisfaction: 'satisfied',
      waiting_time: 'average',
      cleanliness: 'good',
      doctor_clear_helpful: 'yes_absolutely',
      recommend: 'definitely',
      contact_requested: false,
      improvement_areas: ['staff'],
      improvement_text: 'الانتظار طويل',
    },
    free_text: null,
    contact_requested: false,
  }];

  /** The same server-side-only configuration pattern as the appointment
   *  and chat webhooks (parent spec #156): URL plus optional auth header
   *  pair, nothing stored in the database. */
  const WEBHOOK_ENV = {
    ...ENV,
    FEEDBACK_ANALYSIS_WEBHOOK_URL: 'https://analysis.invalid/feedback',
    FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'x-analysis-key',
    FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'analysis-secret',
  };

  /** A controllable webhook fake: `failAttempts` POSTs fail first, then
   *  every POST succeeds (Infinity keeps failing). */
  const webhookFake = (failAttempts = 0) => ({ posts: [], failAttempts });

  /** Full route set for an accepted submission with delivery wired. */
  const deliveryRoutes = (webhook) => [
    ...submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: FEEDBACK_CODE }),
    ['/rest/v1/feedback_submissions?feedback_code=eq.', (n, url, init) => (
      init.method === 'PATCH'
        ? { status: 200, body: {} }
        : { status: 200, body: storedRow() }
    )],
    ['/rest/v1/services?slug=eq.', () => ({
      status: 200,
      body: [{ slug: 'teeth-cleaning', name_ar: 'تنظيف الأسنان', name_en: 'Teeth cleaning' }],
    })],
    ['/rest/v1/doctors?slug=eq.', () => ({
      status: 200,
      body: [{ slug: 'dr-hany', name_ar: 'د. هاني فريد', name_en: 'Dr. Hany Farid' }],
    })],
    ['analysis.invalid/feedback', (n, url, init) => {
      webhook.posts.push({ body: JSON.parse(init.body), headers: init.headers });
      return webhook.posts.length <= webhook.failAttempts
        ? { status: 500, body: { error: 'down' } }
        : { status: 200, body: { received: true } };
    }],
  ];

  const patchCalls = (fetchImpl) => fetchImpl.calls.filter(
    (call) => call.method === 'PATCH' && call.url.includes('/rest/v1/feedback_submissions?feedback_code=eq.'),
  );

  test('a fresh submission POSTs the agreed payload and flips the status to sent', async () => {
    const webhook = webhookFake(0);
    const fetchImpl = mockFetch(deliveryRoutes(webhook));
    const { status, body } = await postFeedback(
      fetchImpl,
      {
        ...validBody(),
        overall_rating: 3,
        answers: { ...validBody().answers, improvement_areas: ['staff'], improvement_text: 'الانتظار طويل' },
      },
      WEBHOOK_ENV,
      HUMAN_HEADERS(),
    );
    assert.equal(status, 200);
    assert.equal(body.ok, true, 'the patient always sees success');
    assert.equal(body.data.feedback_code, FEEDBACK_CODE);

    // Exactly one webhook POST per fresh insert.
    assert.equal(webhook.posts.length, 1);
    const payload = webhook.posts[0].body;

    // The agreed contract (parent spec #156): no more, no less.
    assert.deepEqual(Object.keys(payload).sort(), [
      'answers', 'contact_requested', 'feedback_code', 'free_text', 'language',
      'overall_rating', 'patient', 'submitted_at', 'visit',
    ]);
    assert.equal(payload.feedback_code, FEEDBACK_CODE);
    assert.equal(payload.submitted_at, '2026-11-14T10:00:00.000Z');
    assert.equal(payload.language, 'ar');
    assert.deepEqual(payload.patient, { name: 'محمد أحمد', phone: '+201001234567', email: null });
    assert.deepEqual(payload.visit.service, {
      slug: 'teeth-cleaning', name_ar: 'تنظيف الأسنان', name_en: 'Teeth cleaning',
    });
    assert.deepEqual(payload.visit.doctor, {
      slug: 'dr-hany', name_ar: 'د. هاني فريد', name_en: 'Dr. Hany Farid',
    });
    assert.equal(payload.visit.visit_date, '2026-01-15');
    assert.equal(payload.overall_rating, 3);
    assert.equal(payload.free_text, null);
    assert.equal(payload.contact_requested, false);

    // Stable question IDs with the ACTIVE branch's answers only: the
    // positive and negative branch keys are absent, never empty.
    assert.deepEqual(payload.answers.improvement_areas, ['staff']);
    assert.equal(payload.answers.improvement_text, 'الانتظار طويل');
    assert.equal(payload.answers.liked_most, undefined);
    assert.equal(payload.answers.problem_categories, undefined);

    // Idempotency-Key lets the analysis pipeline suppress duplicate events;
    // the configured auth header travels on the webhook POST only.
    assert.equal(webhook.posts[0].headers['idempotency-key'], FEEDBACK_CODE);
    assert.equal(webhook.posts[0].headers['x-analysis-key'], 'analysis-secret');

    // The status write: pending -> sent, under the service role.
    const patches = patchCalls(fetchImpl);
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].body, { processing_status: 'sent' });
    assert.equal(patches[0].headers.apikey, 'test-service-key');
  });

  test('a failing webhook retries exactly three attempts with exponential backoff and ends failed', async () => {
    const webhook = webhookFake(Number.POSITIVE_INFINITY);
    const sleeps = [];
    const fetchImpl = mockFetch(deliveryRoutes(webhook));
    const { status, body } = await postFeedback(
      fetchImpl,
      validBody(),
      WEBHOOK_ENV,
      HUMAN_HEADERS(),
      { sleepImpl: (ms) => { sleeps.push(ms); } },
    );
    assert.equal(status, 200, 'the patient always sees success regardless of delivery');
    assert.equal(body.data.feedback_code, FEEDBACK_CODE);

    assert.equal(webhook.posts.length, 3, 'bounded to three attempts');
    assert.deepEqual(sleeps, [500, 1000], 'exponential backoff between attempts');
    const patches = patchCalls(fetchImpl);
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].body, { processing_status: 'failed' });
  });

  test('a webhook that recovers on a later attempt still ends sent', async () => {
    const webhook = webhookFake(2); // attempts 1-2 fail, attempt 3 succeeds
    const fetchImpl = mockFetch(deliveryRoutes(webhook));
    const { status } = await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(webhook.posts.length, 3);
    const patches = patchCalls(fetchImpl);
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].body, { processing_status: 'sent' });
  });

  test('a transient stored-row read failure retries before delivering', async () => {
    const webhook = webhookFake(0);
    let rowReads = 0;
    const routes = deliveryRoutes(webhook).map(([selector, respond]) => [
      selector,
      (n, url, init) => {
        if (selector === '/rest/v1/feedback_submissions?feedback_code=eq.' && init.method !== 'PATCH') {
          rowReads += 1;
          if (rowReads === 1) return { status: 503, body: {} };
        }
        return respond(n, url, init);
      },
    ]);
    const sleeps = [];
    const fetchImpl = mockFetch(routes);
    const { status } = await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS(), {
      sleepImpl: (ms) => { sleeps.push(ms); },
    });
    assert.equal(status, 200);
    assert.equal(rowReads, 2);
    assert.deepEqual(sleeps, [500]);
    assert.equal(webhook.posts.length, 1);
    assert.deepEqual(patchCalls(fetchImpl)[0].body, { processing_status: 'sent' });
  });

  test('exhausted stored-row reads mark the accepted submission failed', async () => {
    const webhook = webhookFake(0);
    const routes = deliveryRoutes(webhook).map(([selector, respond]) => [
      selector,
      (n, url, init) => selector === '/rest/v1/feedback_submissions?feedback_code=eq.' && init.method !== 'PATCH'
        ? { status: 503, body: {} }
        : respond(n, url, init),
    ]);
    const sleeps = [];
    const fetchImpl = mockFetch(routes);
    const { status, body } = await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS(), {
      sleepImpl: (ms) => { sleeps.push(ms); },
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(sleeps, [500, 1000]);
    assert.equal(webhook.posts.length, 0);
    assert.deepEqual(patchCalls(fetchImpl)[0].body, { processing_status: 'failed' });
  });

  test('transient processing-status write failures are retried', async () => {
    const webhook = webhookFake(0);
    let statusWrites = 0;
    const routes = deliveryRoutes(webhook).map(([selector, respond]) => [
      selector,
      (n, url, init) => {
        if (selector === '/rest/v1/feedback_submissions?feedback_code=eq.' && init.method === 'PATCH') {
          statusWrites += 1;
          if (statusWrites < 3) return { status: 503, body: {} };
        }
        return respond(n, url, init);
      },
    ]);
    const sleeps = [];
    const fetchImpl = mockFetch(routes);
    const { status } = await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS(), {
      sleepImpl: (ms) => { sleeps.push(ms); },
    });
    assert.equal(status, 200);
    assert.equal(webhook.posts.length, 1);
    assert.equal(statusWrites, 3);
    assert.deepEqual(sleeps, [500, 1000]);
    assert.deepEqual(patchCalls(fetchImpl).at(-1).body, { processing_status: 'sent' });
  });

  test('a hung webhook endpoint can never wedge delivery or the patient', async () => {
    const webhook = webhookFake(Number.POSITIVE_INFINITY);
    const sleeps = [];
    const fetchImpl = mockFetch(deliveryRoutes(webhook).map(([selector, respond]) => [
      selector,
      selector === 'analysis.invalid/feedback'
        ? () => ({ hang: true })
        : respond,
    ]));
    // AbortSignal.timeout timers are unref'd in Node: without a ref'd
    // handle the event loop would drain before the first abort fires and
    // the test would wedge instead of proving the timeout.
    const keepAlive = setInterval(() => {}, 10);
    try {
      const { status, body } = await postFeedback(
        fetchImpl,
        validBody(),
        WEBHOOK_ENV,
        HUMAN_HEADERS(),
        {
          // A tiny real timeout so AbortSignal actually fires; the backoff
          // sleeps are recorded, not awaited.
          webhookTimeoutMs: 50,
          sleepImpl: (ms) => { sleeps.push(ms); },
        },
      );
      assert.equal(status, 200);
      assert.equal(body.data.feedback_code, FEEDBACK_CODE);
      assert.equal(webhook.posts.length, 0, 'no hanging POST resolves');
      assert.deepEqual(sleeps, [500, 1000]);
      const patches = patchCalls(fetchImpl);
      assert.deepEqual(patches[0]?.body, { processing_status: 'failed' });
    } finally {
      clearInterval(keepAlive);
    }
  });

  test('an unconfigured webhook stores the submission without delivery or status writes', async () => {
    // ENV carries no webhook URL: any fetch beyond the two RPC calls would
    // make the routing fake throw 'unexpected fetch'.
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: FEEDBACK_CODE }),
    );
    const { status, body } = await postFeedback(fetchImpl, validBody(), ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data.feedback_code, FEEDBACK_CODE);
    assert.equal(fetchImpl.calls.length, 2, 'limiter + storage RPC only');
  });

  test('a malformed webhook URL is a configuration error, not a delivery retry', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: FEEDBACK_CODE }),
    );
    const { status } = await postFeedback(
      fetchImpl,
      validBody(),
      { ...ENV, FEEDBACK_ANALYSIS_WEBHOOK_URL: 'ftp://not-a-webhook.invalid' },
      HUMAN_HEADERS(),
    );
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls.length, 2, 'no delivery attempt, no status write');
  });

  test('a half-configured auth header is a configuration error, not a delivery retry', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: FEEDBACK_CODE }),
    );
    const { status } = await postFeedback(
      fetchImpl,
      validBody(),
      { ...ENV, FEEDBACK_ANALYSIS_WEBHOOK_URL: WEBHOOK_ENV.FEEDBACK_ANALYSIS_WEBHOOK_URL, FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'x-analysis-key' },
      HUMAN_HEADERS(),
    );
    assert.equal(status, 200);
    assert.equal(fetchImpl.calls.length, 2);
  });

  test('malformed or reserved webhook auth headers are refused before delivery', async () => {
    const invalidConfigs = [
      { FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'x-analysis-key\r\ncontent-type', FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'secret' },
      { FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'content-type', FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'text/plain' },
      { FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'idempotency-key', FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'overridden' },
      { FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: '__proto__', FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'unsafe' },
      { FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER: 'x-analysis-key', FEEDBACK_ANALYSIS_WEBHOOK_AUTH_VALUE: 'secret\r\ncontent-type: text/plain' },
    ];

    for (const config of invalidConfigs) {
      const fetchImpl = mockFetch(
        submitFeedbackRoutes({ ok: true, code: null, duplicate: false, feedback_code: FEEDBACK_CODE }),
      );
      const { status } = await postFeedback(
        fetchImpl,
        validBody(),
        { ...WEBHOOK_ENV, ...config },
        HUMAN_HEADERS(),
      );
      assert.equal(status, 200, 'delivery configuration does not block patient success');
      assert.equal(fetchImpl.calls.length, 2, 'only limiter + insert RPC ran; no row lookup or webhook request');
    }
  });

  test('an idempotent replay never re-delivers the webhook event', async () => {
    const fetchImpl = mockFetch(
      submitFeedbackRoutes({ ok: true, code: null, duplicate: true, feedback_code: FEEDBACK_CODE }),
    );
    const { status, body } = await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS());
    assert.equal(status, 200);
    assert.equal(body.data.duplicate, true);
    assert.equal(fetchImpl.calls.length, 2, 'no webhook POST, no status write on a replay');
  });

  test('delivery failures are logged without full personal data', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...parts) => warnings.push(parts.map(String).join(' '));
    try {
      const webhook = webhookFake(Number.POSITIVE_INFINITY);
      const fetchImpl = mockFetch(deliveryRoutes(webhook));
      await postFeedback(fetchImpl, validBody(), WEBHOOK_ENV, HUMAN_HEADERS());
    } finally {
      console.warn = original;
    }
    const lines = warnings.join('\n');
    assert.match(lines, /FB-2026-K7QM2X4P/, 'the feedback code is logged');
    assert.equal(lines.includes('محمد'), false, 'no patient name in logs');
    assert.equal(lines.includes('+201001234567'), false, 'no patient phone in logs');
    assert.equal(lines.includes('analysis-secret'), false, 'no auth secret in logs');
  });
});
