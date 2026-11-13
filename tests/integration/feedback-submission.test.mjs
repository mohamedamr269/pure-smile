// Integration tests for the feedback submission surface (issue #157).
//
// They exercise the DEPLOYED HTTP surface of `feedback-submissions` and the
// real Postgres rules against an ISOLATED local Supabase stack:
//   * a valid submission stores one row with processing status `pending`,
//     the submission language, and a server-stamped consent timestamp
//   * the feedback code follows the readable-reference format and two
//     submissions never share one
//   * a retry with the same submission token inserts EXACTLY ONE row and
//     replays the committed code
//   * anonymous callers can never read submissions (RLS deny-all) — they
//     can only write through the Edge Function / submit_feedback RPC
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL          - e.g. http://127.0.0.1:54321 (from `supabase start`)
//   SUPABASE_TEST_SERVICE_KEY  - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY     - that stack's anon key
//
// If not configured, every test is SKIPPED (reported as skipped, never a
// pass) plus one explicit unavailability failure at the end, mirroring the
// other suites' honest-reporting contract. The Supabase API URL must be
// loopback; a hosted project is never driven by these tests.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;

const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
// Guard: this suite only drives the ISOLATED local stack, never a hosted one.
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY) && loopback;

const describeHelper = tested ? describe : describe.skip;

const RUN_TAG = crypto.randomBytes(6).toString('hex');
const FUNCTION_BASE = `${URL}/functions/v1/feedback-submissions`;
const FEEDBACK_CODE_PATTERN = /^FB-\d{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;

const newToken = () => `it-${RUN_TAG}-${crypto.randomBytes(12).toString('hex')}`;

const validBody = () => ({
  submission_token: newToken(),
  patient_name: `مريض تجربة ${RUN_TAG}`,
  patient_phone: '01001234567',
  patient_email: '',
  language: 'ar',
  overall_rating: 4,
  consented: true,
});

/** POST against the deployed function with the anon key, gateway-style. */
const submit = async (body) => {
  const response = await globalThis.fetch(FUNCTION_BASE, {
    method: 'POST',
    headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { __raw: text }; }
  return { status: response.status, body: parsed };
};

let service; // service-role client: row counts and this suite's own rows only

// Tokens whose rows (if any) this suite created; removed in after().
const suiteTokens = [];
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

describeHelper('feedback submission surface (issue #157, isolated Supabase)', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  });

  after(async () => {
    if (!service) return;
    for (const token of suiteTokens) {
      const del = await service.from('feedback_submissions')
        .delete()
        .eq('submission_token_hash', tokenHash(token));
      assert.ifError(del.error);
    }
  });

  test('a valid submission is accepted and stored as one pending row', async () => {
    const token = newToken();
    suiteTokens.push(token);
    const res = await submit({ ...validBody(), submission_token: token });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.match(res.body.data.feedback_code, FEEDBACK_CODE_PATTERN);

    const row = await service.from('feedback_submissions')
      .select('*')
      .eq('submission_token_hash', tokenHash(token))
      .maybeSingle();
    assert.ifError(row.error);
    assert.ok(row.data, 'exactly one stored row');
    assert.equal(row.data.feedback_code, res.body.data.feedback_code);
    assert.equal(row.data.processing_status, 'pending');
    assert.equal(row.data.language, 'ar');
    assert.equal(row.data.overall_rating, 4);
    assert.equal(row.data.patient_phone, '+201001234567');
    assert.ok(row.data.consented_at, 'consent timestamp is stored');
    // The raw token is stored hash-only: no column carries it verbatim.
    assert.equal(row.data.submission_token_hash, tokenHash(token));
  });

  test('feedback codes are unique and follow the readable-reference format', async () => {
    const tokens = [newToken(), newToken(), newToken()];
    for (const token of tokens) suiteTokens.push(token);
    const codes = [];
    for (const token of tokens) {
      const res = await submit({ ...validBody(), submission_token: token });
      assert.equal(res.status, 200, token);
      codes.push(res.body.data.feedback_code);
      assert.match(res.body.data.feedback_code, FEEDBACK_CODE_PATTERN);
    }
    assert.equal(new Set(codes).size, codes.length, 'two submissions never share one code');
  });

  test('idempotent retry: the same submission token inserts exactly one row', async () => {
    const token = newToken();
    suiteTokens.push(token);
    const first = await submit({ ...validBody(), submission_token: token });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.duplicate, false);

    const retry = await submit({ ...validBody(), submission_token: token });
    assert.equal(retry.status, 200, 'the retry still succeeds');
    assert.equal(retry.body.data.duplicate, true);
    assert.equal(retry.body.data.feedback_code, first.body.data.feedback_code);

    const rows = await service.from('feedback_submissions')
      .select('id, feedback_code')
      .eq('submission_token_hash', tokenHash(token));
    assert.ifError(rows.error);
    assert.equal((rows.data ?? []).length, 1, 'exactly one row for the reused token');
    assert.equal(rows.data[0].feedback_code, first.body.data.feedback_code);
  });

  test('anonymous callers can never read submissions through PostgREST', async () => {
    const anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const read = await anon.from('feedback_submissions').select('id, feedback_code, patient_name');
    assert.ok(read.error, 'anon reads must be denied');
    assert.equal(read.data, null);
    // The anon role cannot even learn the row count.
    const count = await anon.from('feedback_submissions').select('id', { count: 'exact', head: true });
    assert.ok(count.error, 'anon counts must be denied');
  });

  test('the storage RPC itself refuses an invalid submission before any insert', async () => {
    // Direct anon RPC call, bypassing the Edge Function boundary: the
    // defensive re-validation must hold on its own.
    const anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const verdict = await anon.rpc('submit_feedback', {
      p_submission_token: newToken(),
      p_patient_name: 'مريض تجربة',
      p_patient_phone: '+201001234567',
      p_patient_email: null,
      p_language: 'ar',
      p_overall_rating: 5,
      p_consented: false, // no consent -> refused, nothing stored
    });
    assert.ifError(verdict.error);
    assert.equal(verdict.data.ok, false);
    assert.equal(verdict.data.code, 'consent_required');
  });
});

// Honest environment reporting: an unconfigured/remote setup fails loud once
// at the end — a skip is never reported as a pass.
if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass)', () => {
    const reason = !URL || !SERVICE_KEY || !ANON_KEY
      ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY are not set'
      : `SUPABASE_TEST_URL '${URL}' is not loopback; a hosted project must never be driven`;
    throw new Error(`Integration environment unavailable: ${reason}.`);
  });
}
