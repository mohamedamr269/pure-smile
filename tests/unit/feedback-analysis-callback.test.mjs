import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import(
  '../../supabase/functions/feedback-analysis-callback/handler.js'
);

const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  FEEDBACK_ANALYSIS_CALLBACK_SECRET: 'callback-secret-at-least-32-characters-long',
};
const URL = 'https://edge.public.invalid/feedback-analysis-callback';

const validBody = () => ({
  feedback_code: 'FB-2026-K7QM2X4P',
  sentiment_score: 0.82,
  satisfaction_label: 'positive',
  issue_categories: ['waiting_time', 'staff'],
  issue_summary: 'Patients praised the staff and noted a short wait.',
  severity: 'low',
});

const mockFetch = (body = { ok: true, code: null }) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {}, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};

const post = async (fetchImpl, body, secret = ENV.FEEDBACK_ANALYSIS_CALLBACK_SECRET, env = ENV) => {
  const handler = makeHandler({ env, fetchImpl });
  const headers = { 'content-type': 'application/json' };
  if (secret !== null) headers['x-feedback-analysis-secret'] = secret;
  const res = await handler(new Request(URL, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};

describe('feedback analysis callback boundary', () => {
  test('accepts valid authenticated analysis and calls one atomic RPC with normalized values', async () => {
    const fetchImpl = mockFetch({ ok: true, code: null, duplicate: false });
    const result = await post(fetchImpl, validBody());

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, code: null, data: { duplicate: false } });
    assert.equal(fetchImpl.calls.length, 1);
    assert.match(fetchImpl.calls[0].url, /\/rpc\/record_feedback_analysis$/);
    assert.equal(fetchImpl.calls[0].headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY);
    assert.deepEqual(fetchImpl.calls[0].body, {
      p_feedback_code: 'FB-2026-K7QM2X4P',
      p_sentiment_score: 0.82,
      p_satisfaction_label: 'positive',
      p_issue_categories: ['waiting_time', 'staff'],
      p_issue_summary: 'Patients praised the staff and noted a short wait.',
      p_severity: 'low',
    });
  });

  test('missing or incorrect shared secret is rejected before database access', async () => {
    for (const secret of [null, 'wrong-secret']) {
      const fetchImpl = mockFetch();
      const result = await post(fetchImpl, validBody(), secret);
      assert.equal(result.status, 401);
      assert.equal(result.body.code, 'unauthorized');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('invalid, unknown, and oversized payloads fail closed without database writes', async () => {
    const cases = [
      ['{bad json', 'invalid_json'],
      [null, 'invalid_json'],
      [{ ...validBody(), extra: true }, 'unknown_field'],
      [{ ...validBody(), sentiment_score: 2 }, 'invalid_sentiment_score'],
      [{ ...validBody(), satisfaction_label: 'maybe' }, 'invalid_satisfaction_label'],
      [{ ...validBody(), issue_categories: ['sql; drop table feedback_submissions'] }, 'invalid_issue_categories'],
      [{ ...validBody(), issue_summary: 'x'.repeat(2001) }, 'invalid_issue_summary'],
      [{ ...validBody(), severity: 'urgent-ish' }, 'invalid_severity'],
      [{ ...validBody(), feedback_code: 'missing' }, 'invalid_feedback_code'],
    ];
    for (const [body, code] of cases) {
      const fetchImpl = mockFetch();
      const result = await post(fetchImpl, body);
      assert.equal(result.status, 400, code);
      assert.equal(result.body.code, code);
      assert.equal(fetchImpl.calls.length, 0, code);
    }
    const fetchImpl = mockFetch();
    const oversized = await post(fetchImpl, JSON.stringify({ ...validBody(), issue_summary: 'x'.repeat(17000) }));
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.code, 'body_too_large');
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('an unknown feedback code is a safe 404 and is not mistaken for success', async () => {
    const fetchImpl = mockFetch({ ok: false, code: 'not_found' });
    const result = await post(fetchImpl, validBody());
    assert.equal(result.status, 404);
    assert.equal(result.body.code, 'not_found');
  });

  test('unconfigured callback authentication or database never accepts a request', async () => {
    for (const env of [
      { ...ENV, FEEDBACK_ANALYSIS_CALLBACK_SECRET: 'too-short' },
      { ...ENV, SUPABASE_SERVICE_ROLE_KEY: '' },
    ]) {
      const fetchImpl = mockFetch();
      const result = await post(fetchImpl, validBody(), ENV.FEEDBACK_ANALYSIS_CALLBACK_SECRET, env);
      assert.equal(result.status, 503);
      assert.equal(result.body.code, 'backend_not_configured');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });
});
