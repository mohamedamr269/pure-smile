// Integration tests for the staff feedback dashboard (issue #164, parent
// spec #156).
//
// They exercise the DEPLOYED Postgres rules against an ISOLATED local
// Supabase stack:
//   * the aggregate-only `feedback_dashboard` RPC is the ONLY read seam —
//     the raw submissions and analysis tables stay deny-all even for
//     signed-in staff, and anonymous callers cannot reach the RPC at all
//   * a non-staff signed-in user is refused by the RPC's internal
//     is_staff() gate; a signed-in staff member reads aggregates only
//   * overview metrics (total submissions, average rating, satisfaction
//     rate, contact-request rate) compute from REAL submission and
//     analysis rows
//   * per-doctor and per-service breakdowns carry the satisfaction
//     distribution and top issue categories
//   * issue analytics: category counts, severity breakdown, per-day trend
//   * recent negative feedback lists severity, summary, and the
//     contact-request highlight
//   * every filter (date range, service, doctor, rating, satisfaction
//     label) narrows the visible data
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL           - e.g. http://127.0.0.1:54321
//   SUPABASE_TEST_SERVICE_KEY   - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY      - that stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD - password for suite-created accounts
//
// If not configured, every test is SKIPPED (reported as skipped, never a
// pass) plus one explicit unavailability failure at the end, mirroring
// the other suites' honest-reporting contract. The Supabase API URL must
// be loopback; a hosted project is never driven by these tests.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const STACK_URL = process.env.SUPABASE_TEST_URL ?? '';
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY ?? '';
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY ?? '';
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const stackHost = STACK_URL ? new URL(STACK_URL).hostname : '';
// Guard: this suite only drives the ISOLATED local stack, never a hosted one.
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(STACK_URL && SERVICE_KEY && ANON_KEY) && loopback;

const describeHelper = tested ? describe : describe.skip;

const RUN_TAG = crypto.randomBytes(6).toString('hex');

// Visit-details catalog rows seeded by this suite; removed in after().
const SEED = {
  serviceA: `fbd-${RUN_TAG}-clean`,
  serviceB: `fbd-${RUN_TAG}-ortho`,
  doctor: `fbd-${RUN_TAG}-dr1`,
};

// Cairo-today anchoring computed ONCE so a midnight rollover mid-suite
// cannot split the fixtures across windows.
const cairoToday = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const cairoYesterday = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() - 24 * 3600 * 1000));

let service;
let anon;
let staff;
let plainUser; // signed-in but NOT staff

const RECEPTION_EMAIL = `fbd-reception-${RUN_TAG}@clinic-test.local`;
const PLAIN_EMAIL = `fbd-plain-${RUN_TAG}@clinic-test.local`;
const createdUserIds = [];

/** Real (hashed) idempotency token for a direct service-role insert. */
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Deterministic negative-recency: created_at is set explicitly per row.
const HOURS_AGO = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

// Five fixture submissions. feedback_code is allocated by the insert
// trigger and read back; analysis rows are written through the REAL
// service-role `record_feedback_analysis` RPC.
const FIXTURES = [
  { key: 'r5', rating: 5, service: 'A', visit: cairoToday, hoursAgo: 1,
    contact: false, analyzed: true, label: 'positive', categories: ['staff'],
    severity: 'none', summary: 'تجربة ممتازة بشكل عام' },
  { key: 'r4', rating: 4, service: 'A', visit: cairoToday, hoursAgo: 2,
    contact: false, analyzed: true, label: 'neutral', categories: ['waiting_time', 'facilities'],
    severity: 'low', summary: 'جيدة مع بعض الملاحظات' },
  { key: 'r2', rating: 2, service: 'B', visit: cairoToday, hoursAgo: 3,
    contact: true, analyzed: true, label: 'negative', categories: ['staff', 'doctor_communication'],
    severity: 'high', summary: 'التعامل غير لائق مع المراجع' },
  { key: 'r1', rating: 1, service: 'B', visit: cairoYesterday, hoursAgo: 5,
    contact: true, analyzed: false },
  { key: 'r3', rating: 3, service: 'A', visit: cairoYesterday, hoursAgo: 6,
    contact: false, analyzed: true, label: 'negative', categories: ['staff', 'pricing'],
    severity: 'medium', summary: 'الأسعار مرتفعة عن المتوقع' },
];

const seededCodes = {}; // key -> feedback_code

const dashboard = async (filters = {}) => {
  const { data, error } = await staff.rpc('feedback_dashboard', {
    p_date_from: filters.from ?? null,
    p_date_to: filters.to ?? null,
    p_service: filters.service ?? null,
    p_doctor: filters.doctor ?? null,
    p_rating: filters.rating ?? null,
    p_label: filters.label ?? null,
  });
  assert.ifError(error);
  return data;
};

const ratingDistribution = async (filters = {}) => {
  const { data, error } = await staff.rpc('feedback_rating_distribution', {
    p_date_from: filters.from ?? null,
    p_date_to: filters.to ?? null,
    p_service: filters.service ?? null,
    p_doctor: filters.doctor ?? null,
    p_rating: filters.rating ?? null,
    p_label: filters.label ?? null,
  });
  assert.ifError(error);
  return data;
};

describeHelper('staff feedback dashboard surface (issue #164, isolated Supabase)', () => {
  before(async () => {
    service = createClient(STACK_URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    // Catalog: two services, one active doctor offering BOTH (so the
    // service filter visibly narrows a shared doctor).
    const upsertService = (slug) => service.from('services').upsert({
      slug, name_ar: 'خدمة اختبار', name_en: 'Test service', is_active: true,
    });
    assert.ifError((await upsertService(SEED.serviceA)).error);
    assert.ifError((await upsertService(SEED.serviceB)).error);
    assert.ifError((await service.from('doctors').upsert({
      slug: SEED.doctor, name_ar: 'دكتور تجربة', name_en: 'Test doctor',
      specialty_ar: 'تخصص تجربة', specialty_en: 'Test specialty', is_active: true,
    })).error);
    for (const svc of [SEED.serviceA, SEED.serviceB]) {
      assert.ifError((await service.from('doctor_services').upsert({
        doctor_slug: SEED.doctor, service_slug: svc,
      })).error);
    }

    // Accounts: one receptionist (staff), one plain signed-in user.
    const recep = await service.auth.admin.createUser({
      email: RECEPTION_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(recep.error);
    createdUserIds.push(recep.data.user.id);
    assert.ifError((await service.from('staff_members').insert({
      user_id: recep.data.user.id, display_name: 'Dashboard Receptionist (test)', role: 'receptionist',
    })).error);

    const plain = await service.auth.admin.createUser({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(plain.error);
    createdUserIds.push(plain.data.user.id);
    plainUser = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    assert.ifError((await plainUser.auth.signInWithPassword({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD,
    })).error);

    staff = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    assert.ifError((await staff.auth.signInWithPassword({
      email: RECEPTION_EMAIL, password: STAFF_PASSWORD,
    })).error);

    // Submissions: direct service-role inserts (bypasses the deny-all
    // RLS); the BEFORE INSERT trigger allocates the readable code.
    for (const f of FIXTURES) {
      const svcSlug = f.service === 'A' ? SEED.serviceA : SEED.serviceB;
      const answers = {
        staff_satisfaction: 'satisfied', waiting_time: 'average', cleanliness: 'good',
        doctor_clear_helpful: 'yes_absolutely', recommend: 'definitely',
        contact_requested: f.contact,
      };
      const res = await service.from('feedback_submissions').insert({
        submission_token_hash: tokenHash(`tok-${RUN_TAG}-${f.key}`),
        patient_name: `مريض ${f.key} ${RUN_TAG}`,
        patient_phone: `+2010${String(FIXTURES.indexOf(f)).padStart(8, '0')}`,
        language: 'ar',
        overall_rating: f.rating,
        consented_at: HOURS_AGO(f.hoursAgo),
        created_at: HOURS_AGO(f.hoursAgo),
        service_slug: svcSlug,
        doctor_slug: SEED.doctor,
        visit_date: f.visit,
        answers,
        contact_requested: f.contact,
        free_text: null,
      }).select('feedback_code').single();
      assert.ifError(res.error, `fixture insert ${f.key}`);
      seededCodes[f.key] = res.data.feedback_code;
      assert.match(seededCodes[f.key], /^FB-\d{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/);
    }

    // Analysis rows through the REAL callback RPC (service role).
    for (const f of FIXTURES.filter((x) => x.analyzed)) {
      const res = await service.rpc('record_feedback_analysis', {
        p_feedback_code: seededCodes[f.key],
        p_sentiment_score: f.label === 'positive' ? 0.9 : f.label === 'neutral' ? 0.5 : 0.1,
        p_satisfaction_label: f.label,
        p_issue_categories: f.categories,
        p_issue_summary: f.summary,
        p_severity: f.severity,
      });
      assert.ifError(res.error);
      assert.equal(res.data.ok, true, `analysis seed ${f.key}: ${JSON.stringify(res.data)}`);
    }
  });

  after(async () => {
    if (!service) return;
    // Rows first (analysis cascades with submissions), then accounts and
    // catalog: leave NOTHING behind. Exact seeded codes only — the stack
    // is shared with other suites.
    for (const code of Object.values(seededCodes)) {
      await service.from('feedback_submissions').delete().eq('feedback_code', code);
    }
    for (const id of createdUserIds) {
      await service.auth.admin.deleteUser(id);
    }
    await service.from('doctor_services').delete().eq('doctor_slug', SEED.doctor);
    await service.from('doctors').delete().eq('slug', SEED.doctor);
    await service.from('services').delete().in('slug', [SEED.serviceA, SEED.serviceB]);
  });

  test('the raw feedback tables stay unreadable even to signed-in staff', async () => {
    const subs = await staff.from('feedback_submissions').select('feedback_code');
    assert.ok(subs.error, 'submissions deny-all for staff sessions too');
    const analysis = await staff.from('feedback_analysis').select('feedback_code');
    assert.ok(analysis.error, 'analysis deny-all for staff sessions too');
  });

  test('an anonymous caller cannot reach the dashboard RPC at all', async () => {
    const { data, error } = await anon.rpc('feedback_dashboard', {});
    assert.ok(error || data?.ok === false, 'anon never receives dashboard data');
    assert.ok(!data || data.ok === false || data.code === 'forbidden');
  });

  test('a signed-in non-staff user is refused by the internal staff gate', async () => {
    const { data, error } = await plainUser.rpc('feedback_dashboard', {});
    assert.ifError(error, 'the RPC is granted to authenticated; the refusal is a verdict');
    assert.equal(data.ok, false);
    assert.equal(data.code, 'forbidden');
  });

  test('rating distribution is aggregate-only, complete, filtered, and staff-gated', async () => {
    const { data: anonymousData, error: anonymousError } = await anon.rpc('feedback_rating_distribution', {});
    assert.ok(anonymousError || anonymousData?.ok === false, 'anonymous users cannot read rating aggregates');

    const { data: plainData, error: plainError } = await plainUser.rpc('feedback_rating_distribution', {});
    assert.ifError(plainError, 'authenticated callers receive a staff-gate verdict');
    assert.equal(plainData.ok, false);
    assert.equal(plainData.code, 'forbidden');

    const allRatings = await ratingDistribution();
    assert.deepEqual(allRatings.rating_distribution, [
      { rating: 1, count: 1 },
      { rating: 2, count: 1 },
      { rating: 3, count: 1 },
      { rating: 4, count: 1 },
      { rating: 5, count: 1 },
    ]);

    const serviceA = await ratingDistribution({ service: SEED.serviceA });
    assert.deepEqual(serviceA.rating_distribution, [
      { rating: 1, count: 0 },
      { rating: 2, count: 0 },
      { rating: 3, count: 1 },
      { rating: 4, count: 1 },
      { rating: 5, count: 1 },
    ]);
  });

  test('overview metrics compute from the seeded submissions and analysis', async () => {
    const view = await dashboard();
    assert.equal(view.ok, true);
    assert.equal(view.overview.total_submissions, 5);
    assert.equal(view.overview.average_rating, 3);
    assert.equal(view.overview.analyzed, 4);
    assert.equal(view.overview.satisfaction_rate, 0.25);
    assert.equal(view.overview.contact_request_rate, 0.4);
    assert.deepEqual((await ratingDistribution()).rating_distribution, [
      { rating: 1, count: 1 },
      { rating: 2, count: 1 },
      { rating: 3, count: 1 },
      { rating: 4, count: 1 },
      { rating: 5, count: 1 },
    ]);
  });

  test('per-doctor and per-service breakdowns carry distributions and top categories', async () => {
    const view = await dashboard();
    assert.equal(view.per_doctor.length, 1);
    const doc = view.per_doctor[0];
    assert.equal(doc.doctor_slug, SEED.doctor);
    assert.equal(doc.submissions, 5);
    assert.equal(doc.average_rating, 3);
    assert.deepEqual(
      { positive: doc.satisfaction.positive, neutral: doc.satisfaction.neutral, negative: doc.satisfaction.negative },
      { positive: 1, neutral: 1, negative: 2 },
    );
    assert.deepEqual(doc.top_categories, [
      { category: 'staff', count: 3 },
      { category: 'doctor_communication', count: 1 },
      { category: 'facilities', count: 1 },
    ]);

    assert.equal(view.per_service.length, 2);
    const byService = Object.fromEntries(view.per_service.map((s) => [s.service_slug, s]));
    const a = byService[SEED.serviceA];
    assert.equal(a.submissions, 3);
    assert.equal(a.average_rating, 4);
    assert.deepEqual(
      { positive: a.satisfaction.positive, neutral: a.satisfaction.neutral, negative: a.satisfaction.negative },
      { positive: 1, neutral: 1, negative: 1 },
    );
    const b = byService[SEED.serviceB];
    assert.equal(b.submissions, 2);
    assert.equal(b.average_rating, 1.5);
    assert.deepEqual(
      { positive: b.satisfaction.positive, neutral: b.satisfaction.neutral, negative: b.satisfaction.negative },
      { positive: 0, neutral: 0, negative: 1 },
    );
  });

  test('issue analytics: category counts, severity breakdown, per-day trend', async () => {
    const view = await dashboard();
    assert.deepEqual(view.issues.category_counts, [
      { category: 'staff', count: 3 },
      { category: 'doctor_communication', count: 1 },
      { category: 'facilities', count: 1 },
      { category: 'pricing', count: 1 },
      { category: 'waiting_time', count: 1 },
    ]);
    assert.deepEqual(view.issues.severity_breakdown, {
      none: 1, low: 1, medium: 1, high: 1, critical: 0,
    });
    const trend = Object.fromEntries(view.issues.trend.map((d) => [d.day, d]));
    assert.equal(trend[cairoToday].submissions, 3);
    assert.equal(trend[cairoToday].negative, 1);
    assert.equal(trend[cairoYesterday].submissions, 2);
    // Yesterday carries TWO negative rows: the analyzed-negative r3 and
    // the unanalyzed rating-1 r1 (negative by rating).
    assert.equal(trend[cairoYesterday].negative, 2);
  });

  test('recent negative feedback lists severity, summary, and the contact highlight', async () => {
    const view = await dashboard();
    const codes = view.recent_negative.map((r) => r.feedback_code);
    // Ordered most-recent-first (created_at is set explicitly per fixture:
    // r2 at now-3h, r1 at now-5h, r3 at now-6h).
    assert.deepEqual(codes, [seededCodes.r2, seededCodes.r1, seededCodes.r3]);
    const high = view.recent_negative[0];
    assert.equal(high.severity, 'high');
    assert.equal(high.issue_summary, 'التعامل غير لائق مع المراجع');
    assert.equal(high.contact_requested, true);
    assert.equal(high.overall_rating, 2);
    // The unanalyzed rating-1 row still qualifies as negative via its rating.
    const unanalyzed = view.recent_negative[1];
    assert.equal(unanalyzed.feedback_code, seededCodes.r1);
    assert.equal(unanalyzed.severity, null);
    assert.equal(unanalyzed.contact_requested, true);
  });

  test('the service filter narrows every metric', async () => {
    const view = await dashboard({ service: SEED.serviceA });
    assert.equal(view.overview.total_submissions, 3);
    assert.equal(view.overview.average_rating, 4);
    assert.equal(view.overview.analyzed, 3);
    assert.equal(view.overview.satisfaction_rate, 0.3333, 'rates round to four decimals');
    assert.equal(view.overview.contact_request_rate, 0);
    assert.equal(view.per_doctor[0].submissions, 3);
    assert.equal(view.per_service.length, 1);
    assert.equal(view.per_service[0].service_slug, SEED.serviceA);
  });

  test('the rating filter narrows to that rating', async () => {
    const view = await dashboard({ rating: 2 });
    assert.equal(view.overview.total_submissions, 1);
    assert.equal(view.overview.average_rating, 2);
    assert.equal(view.overview.contact_request_rate, 1);
  });

  test('the satisfaction-label filter narrows to analyzed rows with that label', async () => {
    const view = await dashboard({ label: 'positive' });
    assert.equal(view.overview.total_submissions, 1);
    assert.equal(view.overview.analyzed, 1);
    assert.equal(view.overview.satisfaction_rate, 1);
  });

  test('the doctor filter accepts the doctor and the date range narrows the window', async () => {
    const all = await dashboard({ doctor: SEED.doctor });
    assert.equal(all.overview.total_submissions, 5);

    const yesterdayOnly = await dashboard({ from: cairoYesterday, to: cairoYesterday });
    assert.equal(yesterdayOnly.overview.total_submissions, 2);
    assert.equal(yesterdayOnly.overview.average_rating, 2);
    assert.equal(yesterdayOnly.overview.contact_request_rate, 0.5);
  });

  test('inverted date ranges and off-vocabulary filters are refused', async () => {
    const inverted = await dashboard({ from: cairoToday, to: cairoYesterday });
    assert.equal(inverted.ok, false);
    assert.equal(inverted.code, 'invalid_date_range');

    const badRating = await dashboard({ rating: 7 });
    assert.equal(badRating.ok, false);
    assert.equal(badRating.code, 'invalid_rating');

    const badLabel = await dashboard({ label: 'meh' });
    assert.equal(badLabel.ok, false);
    assert.equal(badLabel.code, 'invalid_label');
  });
});

// Honest reporting: an unconfigured environment is an explicit failure,
// never a silent green run.
if (!tested) {
  test('integration stack availability (feedback dashboard #164)', async () => {
    assert.fail(
      `SUPABASE_TEST_URL/SERVICE_KEY/ANON_KEY must point at the isolated local stack `
      + `(loopback only); got URL='${STACK_URL || '(unset)'}'`,
    );
  });
}
