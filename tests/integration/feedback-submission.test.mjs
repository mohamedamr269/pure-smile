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

// Visit-details catalog rows seeded by this suite (issue #159); removed in
// after(). Slugs carry the run tag so concurrent runs never collide.
const SEED = {
  service: `fbt-${RUN_TAG}-cleaning`,
  serviceInactive: `fbt-${RUN_TAG}-inactive`,
  serviceOther: `fbt-${RUN_TAG}-other`,
  doctor: `fbt-${RUN_TAG}-dr`,
};

const newToken = () => `it-${RUN_TAG}-${crypto.randomBytes(12).toString('hex')}`;

const validBody = () => ({
  submission_token: newToken(),
  patient_name: `مريض تجربة ${RUN_TAG}`,
  patient_phone: '01001234567',
  patient_email: '',
  language: 'ar',
  service_slug: SEED.service,
  doctor_slug: SEED.doctor,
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
  overall_rating: 4,
  consented: true,
});

/** POST against the deployed function with the anon key, gateway-style.
 *  Every call carries a DISTINCT forwarded-for IP (issue #158): the
 *  deployed per-IP limiter allows five submissions per ten minutes, so
 *  tests that do not target the limiter must never share a bucket. */
let forwardedCounter = 0;
const nextForwardedFor = () => {
  forwardedCounter += 1;
  return `198.${parseInt(RUN_TAG.slice(0, 2), 16)}.${Math.floor(forwardedCounter / 256) % 256}.${forwardedCounter % 256}`;
};
const submit = async (body, forwardedFor) => {
  const response = await globalThis.fetch(FUNCTION_BASE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ANON_KEY}`,
      'content-type': 'application/json',
      'x-forwarded-for': forwardedFor ?? nextForwardedFor(),
    },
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

/** Total feedback rows through the service role (row-count only). */
const countRows = async () => {
  const res = await service.from('feedback_submissions')
    .select('id', { count: 'exact', head: true });
  assert.ifError(res.error);
  return res.count ?? 0;
};

describeHelper('feedback submission surface (issue #157, isolated Supabase)', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    // Seed the visit-details catalog (issue #159): one active service the
    // doctor offers, one active service it does NOT offer, one inactive
    // service. The doctor must exist and be active.
    const seedService = (slug, isActive) => service.from('services').upsert({
      slug,
      name_ar: 'خدمة اختبار',
      name_en: 'Test service',
      is_active: isActive,
    });
    for (const [slug, isActive] of [
      [SEED.service, true],
      [SEED.serviceInactive, false],
      [SEED.serviceOther, true],
    ]) {
      const up = await seedService(slug, isActive);
      assert.ifError(up.error);
    }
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
    for (const token of suiteTokens) {
      const del = await service.from('feedback_submissions')
        .delete()
        .eq('submission_token_hash', tokenHash(token));
      assert.ifError(del.error);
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
    for (const slug of [SEED.service, SEED.serviceInactive, SEED.serviceOther]) {
      const del = await service.from('services').delete().eq('slug', slug);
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
      p_service_slug: SEED.service,
      p_doctor_slug: SEED.doctor,
      p_visit_date: '2026-01-15',
      p_answers: {
        staff_satisfaction: 'satisfied',
        waiting_time: 'good',
        cleanliness: 'excellent',
        doctor_clear_helpful: 'somewhat',
        recommend: 'probably',
        contact_requested: false,
      },
      p_free_text: null,
      p_overall_rating: 5,
      p_consented: false, // no consent -> refused, nothing stored
    });
    assert.ifError(verdict.error);
    assert.equal(verdict.data.ok, false);
    assert.equal(verdict.data.code, 'consent_required');
  });

  test('visit details are stored on the submission row (issue #159)', async () => {
    const token = newToken();
    suiteTokens.push(token);
    const res = await submit({ ...validBody(), submission_token: token });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const row = await service.from('feedback_submissions')
      .select('service_slug,doctor_slug,visit_date')
      .eq('submission_token_hash', tokenHash(token))
      .maybeSingle();
    assert.ifError(row.error);
    assert.ok(row.data, 'exactly one stored row');
    assert.equal(row.data.service_slug, SEED.service);
    assert.equal(row.data.doctor_slug, SEED.doctor);
    assert.equal(row.data.visit_date, '2026-01-15');
  });

  test('an inactive service is refused with invalid_service (issue #159)', async () => {
    const res = await submit({ ...validBody(), service_slug: SEED.serviceInactive });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'invalid_service');
  });

  test('an unknown service is refused with invalid_service — existence never leaks', async () => {
    const res = await submit({ ...validBody(), service_slug: `fbt-${RUN_TAG}-missing` });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'invalid_service');
    assert.notEqual(res.body.code, 'invalid_doctor');
  });

  test('an inactive doctor is refused with invalid_doctor (issue #159)', async () => {
    // Deactivate the doctor, submit, then restore — the seeded rows are
    // restored to their before() state for the remaining tests.
    const off = await service.from('doctors').update({ is_active: false }).eq('slug', SEED.doctor);
    assert.ifError(off.error);
    try {
      const res = await submit(validBody());
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'invalid_doctor');
    } finally {
      const on = await service.from('doctors').update({ is_active: true }).eq('slug', SEED.doctor);
      assert.ifError(on.error);
    }
  });

  test('a doctor who does not offer the service is refused with doctor_service_mismatch (issue #159)', async () => {
    const res = await submit({ ...validBody(), service_slug: SEED.serviceOther });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'doctor_service_mismatch');
  });

  test('a visit date in the future is refused with invalid_visit_date (issue #159)', async () => {
    const todayCairo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    const future = new Date(`${todayCairo}T12:00:00Z`);
    future.setUTCDate(future.getUTCDate() + 3);
    const futureDate = future.toISOString().slice(0, 10);
    const res = await submit({ ...validBody(), visit_date: futureDate });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'invalid_visit_date');
  });

  test('base answers, contact-request flag, and free text are stored (issue #160)', async () => {
    const token = newToken();
    suiteTokens.push(token);
    const answers = {
      staff_satisfaction: 'very_dissatisfied',
      waiting_time: 'poor',
      cleanliness: 'average',
      doctor_clear_helpful: 'no',
      recommend: 'probably_not',
      contact_requested: true,
    };
    const res = await submit({
      ...validBody(),
      submission_token: token,
      answers,
      free_text: '  التعامل يحتاج تحسين\u0007  ',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const row = await service.from('feedback_submissions')
      .select('answers,contact_requested,free_text')
      .eq('submission_token_hash', tokenHash(token))
      .maybeSingle();
    assert.ifError(row.error);
    assert.ok(row.data, 'exactly one stored row');
    assert.deepEqual(row.data.answers, answers);
    assert.equal(row.data.contact_requested, true, 'the flag is mirrored into its own column');
    assert.equal(row.data.free_text, 'التعامل يحتاج تحسين', 'trimmed, control-character-free');
  });

  test('the storage RPC refuses a missing or off-vocabulary base answer (issue #160)', async () => {
    const anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const base = {
      staff_satisfaction: 'satisfied',
      waiting_time: 'good',
      cleanliness: 'excellent',
      doctor_clear_helpful: 'somewhat',
      recommend: 'probably',
      contact_requested: false,
    };
    // A missing answer is a per-question field error, straight at the DB.
    const missing = { ...base };
    delete missing.recommend;
    const missingVerdict = await anon.rpc('submit_feedback', {
      p_submission_token: newToken(),
      p_patient_name: 'مريض تجربة',
      p_patient_phone: '+201001234567',
      p_patient_email: null,
      p_language: 'ar',
      p_service_slug: SEED.service,
      p_doctor_slug: SEED.doctor,
      p_visit_date: '2026-01-15',
      p_answers: missing,
      p_free_text: null,
      p_overall_rating: 4,
      p_consented: true,
    });
    assert.ifError(missingVerdict.error);
    assert.equal(missingVerdict.data.ok, false);
    assert.equal(missingVerdict.data.code, 'invalid_recommend');

    // An off-vocabulary value never passes either.
    const offVocab = { ...base, waiting_time: 'excellent service' };
    const offVocabVerdict = await anon.rpc('submit_feedback', {
      p_submission_token: newToken(),
      p_patient_name: 'مريض تجربة',
      p_patient_phone: '+201001234567',
      p_patient_email: null,
      p_language: 'ar',
      p_service_slug: SEED.service,
      p_doctor_slug: SEED.doctor,
      p_visit_date: '2026-01-15',
      p_answers: offVocab,
      p_free_text: null,
      p_overall_rating: 4,
      p_consented: true,
    });
    assert.ifError(offVocabVerdict.error);
    assert.equal(offVocabVerdict.data.ok, false);
    assert.equal(offVocabVerdict.data.code, 'invalid_waiting_time');

    // An unknown question key inside answers is a structural refusal.
    const unknownKey = { ...base, liked_least: 'the doctor' };
    const unknownVerdict = await anon.rpc('submit_feedback', {
      p_submission_token: newToken(),
      p_patient_name: 'مريض تجربة',
      p_patient_phone: '+201001234567',
      p_patient_email: null,
      p_language: 'ar',
      p_service_slug: SEED.service,
      p_doctor_slug: SEED.doctor,
      p_visit_date: '2026-01-15',
      p_answers: unknownKey,
      p_free_text: null,
      p_overall_rating: 4,
      p_consented: true,
    });
    assert.ifError(unknownVerdict.error);
    assert.equal(unknownVerdict.data.ok, false);
    assert.equal(unknownVerdict.data.code, 'invalid_answers');
  });

  test('an over-long free text is refused by the deployed boundary (issue #160)', async () => {
    const res = await submit({ ...validBody(), free_text: 'أ'.repeat(1001) });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'invalid_free_text');
  });

  test('a sixth submission from one IP within the window is refused with 429 (issue #158)', async () => {
    const ip = `203.0.113.${parseInt(RUN_TAG.slice(2, 4), 16) % 250 + 1}`;
    const outcomes = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const body = validBody();
      suiteTokens.push(body.submission_token);
      outcomes.push(await submit(body, ip));
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(outcomes[attempt].status, 200, `submission ${attempt + 1} of the same IP`);
      assert.match(outcomes[attempt].body.data.feedback_code, FEEDBACK_CODE_PATTERN);
    }
    assert.equal(outcomes[5].status, 429, 'the sixth same-IP submission is throttled');
    assert.equal(outcomes[5].body.code, 'too_many_requests');

    // A different IP at the same moment is unaffected.
    const otherBody = validBody();
    suiteTokens.push(otherBody.submission_token);
    const otherIp = await submit(otherBody, `198.51.100.${parseInt(RUN_TAG.slice(4, 6), 16) % 250 + 1}`);
    assert.equal(otherIp.status, 200, 'a different IP is never throttled by another bucket');
  });

  test('a honeypot submission answers a silent success and stores nothing (issue #158)', async () => {
    const botBody = { ...validBody(), website: 'http://spam.example/buy-now' };
    suiteTokens.push(botBody.submission_token);
    const before = await countRows();
    const res = await submit(botBody);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.data.feedback_code, null, 'no code is minted for a bot');
    assert.equal(res.body.data.duplicate, false);

    // Nothing reached the database: the row count is unchanged and the
    // bot's token hashes to no row.
    const after = await countRows();
    assert.equal(after, before, 'no row stored for a honeypot hit');
    const tokenRow = await service.from('feedback_submissions')
      .select('submission_token_hash')
      .eq('submission_token_hash', tokenHash(botBody.submission_token))
      .maybeSingle();
    assert.ifError(tokenRow.error);
    assert.equal(tokenRow.data, null, 'the bot token never stored a row');
  });

  test('legitimate single submissions are never throttled (issue #158)', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const body = validBody();
      suiteTokens.push(body.submission_token);
      const res = await submit(body, nextForwardedFor());
      assert.equal(res.status, 200, `single submission ${attempt + 1} from a fresh IP`);
    }
  });

  test('each rating branch persists exactly its own answers (issue #161)', async () => {
    // Rating 5: the optional liked_most text, no other branch keys.
    const positiveToken = newToken();
    suiteTokens.push(positiveToken);
    const positive = await submit({
      ...validBody(),
      submission_token: positiveToken,
      overall_rating: 5,
      answers: { ...validBody().answers, liked_most: '  الدكتور شرح\u0007 بوضوح  ' },
    });
    assert.equal(positive.status, 200, JSON.stringify(positive.body));
    const positiveRow = await service.from('feedback_submissions')
      .select('answers')
      .eq('submission_token_hash', tokenHash(positiveToken))
      .maybeSingle();
    assert.ifError(positiveRow.error);
    assert.equal(positiveRow.data.answers.liked_most, 'الدكتور شرح بوضوح', 'trimmed, control-char-free');
    assert.equal(positiveRow.data.answers.improvement_areas, undefined, 'no inactive-branch key stored');
    assert.equal(positiveRow.data.answers.problem_categories, undefined, 'no inactive-branch key stored');

    // Rating 3: required improvement areas + optional improvement text.
    const neutralToken = newToken();
    suiteTokens.push(neutralToken);
    const neutral = await submit({
      ...validBody(),
      submission_token: neutralToken,
      overall_rating: 3,
      answers: {
        ...validBody().answers,
        improvement_areas: ['waiting_time', 'pricing'],
        improvement_text: 'الانتظار طويل قبل الفحص',
      },
    });
    assert.equal(neutral.status, 200, JSON.stringify(neutral.body));
    const neutralRow = await service.from('feedback_submissions')
      .select('answers')
      .eq('submission_token_hash', tokenHash(neutralToken))
      .maybeSingle();
    assert.ifError(neutralRow.error);
    assert.deepEqual(neutralRow.data.answers.improvement_areas, ['waiting_time', 'pricing']);
    assert.equal(neutralRow.data.answers.improvement_text, 'الانتظار طويل قبل الفحص');
    assert.equal(neutralRow.data.answers.liked_most, undefined, 'no inactive-branch key stored');

    // Rating 2: the negative branch with the involved name-or-role field.
    const negativeToken = newToken();
    suiteTokens.push(negativeToken);
    const negative = await submit({
      ...validBody(),
      submission_token: negativeToken,
      overall_rating: 2,
      answers: {
        ...validBody().answers,
        problem_categories: ['staff', 'other'],
        involved_party: 'reception',
        involved_name: '  موظفة الاستقبال\u0007 سارة  ',
        problem_description: 'الاستقبال تأخر في الرد على المكالمات أكثر من اللازم جدًا',
      },
    });
    assert.equal(negative.status, 200, JSON.stringify(negative.body));
    const negativeRow = await service.from('feedback_submissions')
      .select('answers')
      .eq('submission_token_hash', tokenHash(negativeToken))
      .maybeSingle();
    assert.ifError(negativeRow.error);
    assert.deepEqual(negativeRow.data.answers.problem_categories, ['staff', 'other']);
    assert.equal(negativeRow.data.answers.involved_party, 'reception');
    assert.equal(negativeRow.data.answers.involved_name, 'موظفة الاستقبال سارة', 'trimmed, control-char-free');
    assert.equal(negativeRow.data.answers.problem_description, 'الاستقبال تأخر في الرد على المكالمات أكثر من اللازم جدًا');
    assert.equal(negativeRow.data.answers.improvement_areas, undefined, 'no inactive-branch key stored');
  });

  test('the deployed boundary enforces branch requiredness and omission (issue #161)', async () => {
    // A rating-3 submission without improvement areas is refused.
    const missingAreas = await submit({
      ...validBody(),
      overall_rating: 3,
    });
    assert.equal(missingAreas.status, 400);
    assert.equal(missingAreas.body.code, 'invalid_improvement_areas');

    // A rating-2 submission with a too-short problem description is refused.
    const shortDescription = await submit({
      ...validBody(),
      overall_rating: 2,
      answers: {
        ...validBody().answers,
        problem_categories: ['other'],
        involved_party: 'doctor',
        problem_description: 'too short',
      },
    });
    assert.equal(shortDescription.status, 400);
    assert.equal(shortDescription.body.code, 'invalid_problem_description');

    // An inactive-branch key is refused outright at the direct RPC seam.
    const anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const inactive = await anon.rpc('submit_feedback', {
      p_submission_token: newToken(),
      p_patient_name: 'مريض تجربة',
      p_patient_phone: '+201001234567',
      p_patient_email: null,
      p_language: 'ar',
      p_service_slug: SEED.service,
      p_doctor_slug: SEED.doctor,
      p_visit_date: '2026-01-15',
      p_answers: {
        ...validBody().answers,
        liked_most: 'smuggled at rating 3',
        improvement_areas: ['staff'],
      },
      p_free_text: null,
      p_overall_rating: 3,
      p_consented: true,
    });
    assert.ifError(inactive.error);
    assert.equal(inactive.data.ok, false);
    assert.equal(inactive.data.code, 'invalid_answers', 'inactive-branch keys are refused');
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
