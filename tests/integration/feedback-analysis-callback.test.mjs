// Integration coverage for the #163 callback against an isolated local stack.
// It exercises the actual Edge Function, atomic RPC, RLS, and stored rows.
// Submissions carry the full valid visit-details body (issue #159) and the
// required negative-branch answers for the rating-2 patient (issue #161):
// the callback can only be exercised through a row the current handler
// would really accept.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const CALLBACK_SECRET = process.env.SUPABASE_TEST_FEEDBACK_ANALYSIS_CALLBACK_SECRET;
const stackHost = (() => {
  try { return new globalThis.URL(URL ?? 'about:blank').hostname; } catch { return 'invalid'; }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY && CALLBACK_SECRET) && loopback;
const describeHelper = tested ? describe : describe.skip;
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const SUBMISSION_URL = `${URL}/functions/v1/feedback-submissions`;
const CALLBACK_URL = `${URL}/functions/v1/feedback-analysis-callback`;
const newToken = () => `it-${RUN_TAG}-${crypto.randomBytes(12).toString('hex')}`;
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const tokens = [];

// Visit-details catalog rows seeded by this suite (issue #159); removed in
// after(). Slugs carry the run tag so concurrent runs never collide.
const SEED = {
  service: `fbc-${RUN_TAG}-cleaning`,
  doctor: `fbc-${RUN_TAG}-dr`,
};

// Every submission POST carries a DISTINCT forwarded-for IP (issue #158):
// the deployed per-IP limiter allows five submissions per ten minutes, so
// this suite never shares a bucket — with itself or with another suite.
let forwardedCounter = 0;
const nextForwardedFor = () => {
  forwardedCounter += 1;
  return `198.${parseInt(RUN_TAG.slice(0, 2), 16)}.${Math.floor(forwardedCounter / 256) % 256}.${forwardedCounter % 256}`;
};

const submit = async (token) => {
  const response = await globalThis.fetch(SUBMISSION_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ANON_KEY}`,
      'content-type': 'application/json',
      'x-forwarded-for': nextForwardedFor(),
    },
    body: JSON.stringify({
      submission_token: token,
      patient_name: `Callback test ${RUN_TAG}`,
      patient_phone: '01001234567',
      patient_email: '',
      language: 'en',
      service_slug: SEED.service,
      doctor_slug: SEED.doctor,
      visit_date: '2026-01-15',
      answers: {
        staff_satisfaction: 'dissatisfied',
        waiting_time: 'poor',
        cleanliness: 'good',
        doctor_clear_helpful: 'somewhat',
        recommend: 'probably_not',
        contact_requested: false,
        problem_categories: ['waiting_time', 'doctor_communication'],
        involved_party: 'doctor',
        problem_description: 'The visit started late and the explanation was unclear.',
      },
      free_text: '',
      overall_rating: 2,
      consented: true,
    }),
  });
  return { status: response.status, body: await response.json() };
};

const analysis = (feedback_code) => ({
  feedback_code,
  sentiment_score: 0.18,
  satisfaction_label: 'negative',
  issue_categories: ['waiting_time', 'doctor_communication'],
  issue_summary: 'The patient reported a long wait and unclear explanation.',
  severity: 'medium',
});

const callback = async (body, secret = CALLBACK_SECRET) => {
  const headers = { 'content-type': 'application/json' };
  if (secret !== null) headers['x-feedback-analysis-secret'] = secret;
  const response = await globalThis.fetch(CALLBACK_URL, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

let service;
describeHelper('feedback analysis callback (issue #163, isolated Supabase)', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    // Seed the visit-details catalog (issue #159): one active service the
    // doctor offers; the doctor must exist and be active.
    const seeded = await service.from('services').upsert({
      slug: SEED.service,
      name_ar: 'خدمة اختبار',
      name_en: 'Test service',
      is_active: true,
    });
    assert.ifError(seeded.error);
    const doctor = await service.from('doctors').upsert({
      slug: SEED.doctor,
      name_ar: 'دكتور تجربة',
      name_en: 'Test doctor',
      specialty_ar: 'تخصص تجربة',
      specialty_en: 'Test specialty',
      is_active: true,
    });
    assert.ifError(doctor.error);
    const eligibility = await service.from('doctor_services').upsert({
      doctor_slug: SEED.doctor,
      service_slug: SEED.service,
    });
    assert.ifError(eligibility.error);
  });

  after(async () => {
    if (!service) return;
    for (const token of tokens) {
      // feedback_analysis rows cascade with their submission (issue #163
      // migration), so deleting by token hash removes both sides.
      const result = await service.from('feedback_submissions').delete().eq('submission_token_hash', tokenHash(token));
      assert.ifError(result.error);
    }
    // Catalog cleanup is row-addressed and reversed (eligibility first,
    // because the doctor rows carry the FK).
    const eligibility = await service.from('doctor_services')
      .delete()
      .eq('doctor_slug', SEED.doctor)
      .eq('service_slug', SEED.service);
    assert.ifError(eligibility.error);
    const doctor = await service.from('doctors').delete().eq('slug', SEED.doctor);
    assert.ifError(doctor.error);
    const services = await service.from('services').delete().eq('slug', SEED.service);
    assert.ifError(services.error);
  });

  test('authenticated callback writes separate analysis and atomically marks submission analyzed', async () => {
    const token = newToken();
    tokens.push(token);
    const submitted = await submit(token);
    assert.equal(submitted.status, 200);
    const feedbackCode = submitted.body.data.feedback_code;
    const result = await callback(analysis(feedbackCode));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body, { ok: true, code: null, data: { duplicate: false } });

    const submission = await service.from('feedback_submissions').select('*').eq('feedback_code', feedbackCode).single();
    assert.ifError(submission.error);
    assert.equal(submission.data.processing_status, 'analyzed');
    assert.equal(submission.data.overall_rating, 2);
    assert.equal(submission.data.patient_name, `Callback test ${RUN_TAG}`);

    const stored = await service.from('feedback_analysis').select('*').eq('feedback_code', feedbackCode).single();
    assert.ifError(stored.error);
    assert.equal(stored.data.feedback_submission_id, submission.data.id);
    assert.equal(Number(stored.data.sentiment_score), 0.18);
    assert.equal(stored.data.satisfaction_label, 'negative');
    assert.deepEqual(stored.data.issue_categories, ['waiting_time', 'doctor_communication']);
    assert.ok(stored.data.analyzed_at);
  });

  test('same callback is idempotent and updates only the separate analysis row', async () => {
    const token = newToken();
    tokens.push(token);
    const submitted = await submit(token);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const code = submitted.body.data.feedback_code;
    const first = await callback(analysis(code));
    const replay = await callback({ ...analysis(code), sentiment_score: 0.3, severity: 'high' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.deepEqual(replay.body.data, { duplicate: true });
    const rows = await service.from('feedback_analysis').select('*').eq('feedback_code', code);
    assert.ifError(rows.error);
    assert.equal(rows.data.length, 1);
    assert.equal(Number(rows.data[0].sentiment_score), 0.3);
    assert.equal(rows.data[0].severity, 'high');
  });

  test('wrong secret, invalid body, and unknown code have no database side effects', async () => {
    const token = newToken();
    tokens.push(token);
    const submitted = await submit(token);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const code = submitted.body.data.feedback_code;

    const unauthorized = await callback(analysis(code), 'wrong-secret');
    assert.equal(unauthorized.status, 401);
    const invalid = await callback({ ...analysis(code), severity: 'urgent-ish' });
    assert.equal(invalid.status, 400);
    const missing = await callback(analysis('FB-2026-K7QM2X4P'));
    assert.equal(missing.status, 404);

    const row = await service.from('feedback_submissions').select('processing_status').eq('feedback_code', code).single();
    assert.ifError(row.error);
    // The invariant is that no CALLBACK ran: background webhook delivery
    // (issue #162) may already have moved the row to `sent` or `failed`,
    // but only `record_feedback_analysis` ever writes `analyzed`.
    assert.ok(
      ['pending', 'sent', 'failed'].includes(row.data.processing_status),
      `expected an unanalyzed status, got ${row.data.processing_status}`,
    );
    const stored = await service.from('feedback_analysis').select('id').eq('feedback_code', code);
    assert.ifError(stored.error);
    assert.equal(stored.data.length, 0);
  });

  test('anonymous clients cannot read analysis rows or call the write RPC', async () => {
    const anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const read = await anon.from('feedback_analysis').select('feedback_code');
    assert.ok(read.error);
    const write = await anon.rpc('record_feedback_analysis', {
      p_feedback_code: 'FB-2026-K7QM2X4P',
      p_sentiment_score: 0.5,
      p_satisfaction_label: 'neutral',
      p_issue_categories: [],
      p_issue_summary: '',
      p_severity: 'none',
    });
    assert.ok(write.error);
  });
});

if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass)', () => {
    const missing = [
      ['SUPABASE_TEST_URL', URL],
      ['SUPABASE_TEST_SERVICE_KEY', SERVICE_KEY],
      ['SUPABASE_TEST_ANON_KEY', ANON_KEY],
      ['SUPABASE_TEST_FEEDBACK_ANALYSIS_CALLBACK_SECRET', CALLBACK_SECRET],
    ].filter(([, value]) => !value).map(([name]) => name);
    const reason = missing.length ? `${missing.join(' / ')} are not set`
      : `SUPABASE_TEST_URL '${URL}' is not loopback; hosted projects are never driven`;
    throw new Error(`Integration environment unavailable: ${reason}.`);
  });
}
