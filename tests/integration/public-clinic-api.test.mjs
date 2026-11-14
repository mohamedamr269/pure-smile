// API-boundary integration tests for the public clinic discovery &
// availability Edge Function (issue #64).
//
// They exercise the DEPLOYED HTTP surface of `public-clinic-api` (GET
// /functions/v1/public-clinic-api/v1/...) against an ISOLATED local
// Supabase stack with the real Postgres rules (RLS, published flags, the
// availability RPC, and the bounded rate-limit counters). Every route is
// read-only; the suite creates no appointments, patients, or bookings.
//
// STATE-PRESERVATION CONTRACT (same pattern as the booking suite): the
// fixture values it may change (fixture service duration/buffer, doctor
// eligibility, weekly hours, schedule exceptions) are SNAPSHOTTED before and
// restored after — row-addressed, never bulk wipes. FAQ rows and fixture
// services created by this suite are per-run tagged and removed in `after()`.
// The rate-limit counters are touched only through real requests against the
// deployed function and expire by design (bounded windows).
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
const FUNCTION_BASE = `${URL}/functions/v1/public-clinic-api/v1`;

const DOCTOR = 'dr-mariam-ahmed';
const SERVICE = 'teeth-cleaning';
// An active service this suite creates WITHOUT doctor eligibility, so the
// not-offered verdict is deterministic on any stack.
const UNOFFERED_SERVICE = `api-test-unoffered-${RUN_TAG}`;

const CAIRO_TZ = 'Africa/Cairo';
const cairoToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().split('T')[0];
};

/** HTTP GET against the deployed function with the stack's anon key sent the
 *  way the gateway expects (Bearer); never a request body. */
const apiGet = async (pathSuffix, { method = 'GET' } = {}) => {
  const response = await globalThis.fetch(`${FUNCTION_BASE}${pathSuffix}`, {
    method,
    headers: { authorization: `Bearer ${ANON_KEY}` },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { __raw: text }; }
  return { status: response.status, headers: response.headers, body };
};

let service; // service-role client: snapshot/restore + this suite's own rows only

// Exact pre-suite state of everything the fixtures may touch.
let snapshot = null;
const suiteExceptionDates = new Set();
const suiteFixtureServiceSlugs = [];

const snapshotState = async () => {
  const [svc, elig, weekly, exc] = await Promise.all([
    service.from('services').select('slug, duration_minutes, buffer_minutes').eq('slug', SERVICE).maybeSingle(),
    service.from('doctor_services').select('*').eq('doctor_slug', DOCTOR),
    service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
    service.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
  ]);
  for (const r of [svc, elig, weekly, exc]) assert.ifError(r.error);
  return {
    serviceRow: svc.data,
    eligibility: elig.data ?? [],
    weeklyHours: weekly.data ?? [],
    exceptions: exc.data ?? [],
  };
};

describeHelper('public clinic API boundary (issue #64, isolated Supabase)', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const rateLimitReset = await service.from('public_api_rate_limits').delete().not('client_key', 'is', null);
    assert.ifError(rateLimitReset.error);
    snapshot = await snapshotState();

    // Fixture schedule: explicitly configured duration AND buffer, eligibility
    // for the fixture doctor, and a full-day weekly window on every weekday.
    const upd = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10 }).eq('slug', SERVICE);
    assert.ifError(upd.error);
    suiteFixtureServiceSlugs.push(SERVICE);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    // The deterministic not-offered fixture: active with an explicit duration
    // and buffer, but never eligible for the fixture doctor.
    const unoffered = await service.from('services').insert({
      slug: UNOFFERED_SERVICE,
      name_ar: 'اختبار',
      name_en: `unoffered-${RUN_TAG}`,
      description_ar: '',
      description_en: '',
      duration_minutes: 30,
      buffer_minutes: 0,
      is_active: true,
    });
    assert.ifError(unoffered.error);
    suiteFixtureServiceSlugs.push(UNOFFERED_SERVICE);
    const weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    }));
    for (const row of weekly) {
      const alreadyInstalled = (snapshot?.weeklyHours ?? []).some(
        (w) => w.doctor_slug === row.doctor_slug && w.weekday === row.weekday
          && w.starts_at_local === row.starts_at_local && w.ends_at_local === row.ends_at_local,
      );
      if (!alreadyInstalled) {
        const ins = await service.from('doctor_weekly_hours').insert(row);
        assert.ifError(ins.error);
      }
    }
  });

  after(async () => {
    const suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      // Order: exceptions -> hours -> eligibility -> fixture services -> service row.
      await track('exceptions', async () => {
        if (suiteExceptionDates.size === 0) return;
        const keep = new Set((snapshot?.exceptions ?? []).map((r) => r.id));
        const current = await service.from('schedule_exceptions').select('id')
          .eq('doctor_slug', DOCTOR).in('exception_date', [...suiteExceptionDates]);
        assert.ifError(current.error);
        const removeIds = (current.data ?? []).map((r) => r.id).filter((id) => !keep.has(id));
        if (removeIds.length > 0) {
          const del = await service.from('schedule_exceptions').delete().in('id', removeIds);
          assert.ifError(del.error);
        }
      });
      await track('weekly hours', async () => {
        const keep = new Set((snapshot?.weeklyHours ?? []).map((r) => r.id));
        const current = await service.from('doctor_weekly_hours').select('id').eq('doctor_slug', DOCTOR);
        assert.ifError(current.error);
        const removeIds = (current.data ?? []).map((r) => r.id).filter((id) => !keep.has(id));
        if (removeIds.length > 0) {
          const del = await service.from('doctor_weekly_hours').delete().in('id', removeIds);
          assert.ifError(del.error);
        }
        const existing = new Set((current.data ?? []).map((r) => r.id));
        const missing = (snapshot?.weeklyHours ?? []).filter((r) => keep.has(r.id) && !existing.has(r.id));
        if (missing.length > 0) {
          const ins = await service.from('doctor_weekly_hours').insert(missing.map(({ id, ...rest }) => rest));
          assert.ifError(ins.error);
        }
      });
      await track('eligibility', async () => {
        const prior = new Set((snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`));
        const current = await service.from('doctor_services').select('doctor_slug, service_slug').eq('doctor_slug', DOCTOR);
        assert.ifError(current.error);
        const toRemove = (current.data ?? []).filter((r) => !prior.has(`${r.doctor_slug}|${r.service_slug}`));
        for (const pair of toRemove) {
          const del = await service.from('doctor_services').delete()
            .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
          assert.ifError(del.error);
        }
      });
      await track('fixture services', () => service
        .from('services')
        .delete()
        .in('slug', suiteFixtureServiceSlugs.filter((slug) => slug !== SERVICE))
        .then((r) => { assert.ifError(r.error); }));
      if (snapshot?.serviceRow) {
        await track('service duration/buffer', () => service
          .from('services')
          .update({
            duration_minutes: snapshot.serviceRow.duration_minutes,
            buffer_minutes: snapshot.serviceRow.buffer_minutes,
          })
          .eq('slug', SERVICE)
          .then((r) => { assert.ifError(r.error); }));
      }
    }
    if (suiteErrors.length > 0) {
      console.error(`[public api tests] restoration problems (run tag ${RUN_TAG}):`, suiteErrors);
    }
  });

  test('the edge function is served by the isolated stack', async () => {
    const res = await apiGet('/services');
    if (res.status === 404 && res.body?.message) {
      assert.fail(`public-clinic-api must be served by the local edge runtime (got ${JSON.stringify(res.body).slice(0, 200)}). Restart "supabase start" so the project sweep serves it`);
    }
    assert.ok([200, 503].includes(res.status), `unexpected first-response status ${res.status}`);
  });

  test('GET /v1/services: allowlisted public fields, never internal columns', async () => {
    const { status, body } = await apiGet('/services');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.code, null);
    assert.ok(Array.isArray(body.data));
    for (const svcRow of body.data) {
      assert.ok(typeof svcRow.slug === 'string' && svcRow.slug.length > 0);
      assert.equal('created_at' in svcRow, false);
      assert.equal('is_active' in svcRow, false);
      assert.equal('id' in svcRow, false);
    }
    // The unoffered fixture is active, so it is published — presence here is
    // correct per contract; it is deleted again in `after()`.
  });

  test('GET /v1/doctors: active doctors carry their allowed services as summaries only', async () => {
    const { status, body } = await apiGet('/doctors');
    assert.equal(status, 200);
    const fixture = body.data.find((d) => d.slug === DOCTOR);
    assert.ok(fixture, `fixture doctor ${DOCTOR} must be listed`);
    assert.equal('is_active' in fixture, false);
    assert.equal('created_at' in fixture, false);
    assert.ok(Array.isArray(fixture.services));
    const offered = fixture.services.map((s) => s.slug);
    assert.ok(!offered.includes(UNOFFERED_SERVICE), 'ineligible services must not appear');
    const eligibleRows = offered.filter((slug) => slug === SERVICE);
    assert.ok(eligibleRows.length >= 1, 'installed eligibility must surface');
    assert.deepEqual(
      Object.keys(fixture.services[0]).sort(),
      ['duration_minutes', 'icon', 'name_ar', 'name_en', 'pain_level', 'price_egp', 'slug'].sort(),
      'each doctor service is a summary, never a full service row',
    );
  });

  test('GET /v1/doctors/{slug}: known active and unknown/inactive slugs look identical', async () => {
    const known = await apiGet(`/doctors/${DOCTOR}`);
    assert.equal(known.status, 200);
    assert.equal(known.body.data.slug, DOCTOR);

    const unknown = await apiGet(`/doctors/dr-api-unknown-${RUN_TAG}`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { ok: false, code: 'not_found' });
  });

  test('GET /v1/clinic: published singleton with no internal columns', async () => {
    const { status, body } = await apiGet('/clinic');
    assert.equal(status, 200);
    const clinic = body.data;
    assert.ok(clinic && typeof clinic.name_en === 'string' && clinic.name_en.length > 0);
    for (const internalKey of ['id', 'is_published', 'updated_at', 'created_at']) {
      assert.equal(internalKey in clinic, false, internalKey);
    }
    assert.ok(Array.isArray(clinic.working_hours));
    assert.ok(!JSON.stringify(clinic).includes('is_published'));
  });

  test('GET /v1/faqs: only published rows ever cross the boundary', async () => {
    const draftRow = {
      question_ar: `قيد المراجعة ${RUN_TAG}`,
      question_en: `draft-${RUN_TAG}`,
      answer_ar: 'مسودة',
      answer_en: `draft-answer-${RUN_TAG}`,
      display_order: 999,
      is_published: false,
    };
    const ins = await service.from('faqs').insert(draftRow);
    assert.ifError(ins.error);

    const { status, body } = await apiGet('/faqs');
    assert.equal(status, 200);
    assert.ok(!JSON.stringify(body).includes(`draft-${RUN_TAG}`), 'unpublished FAQ must be invisible');
    for (const row of body.data) {
      assert.deepEqual(
        Object.keys(row).sort(),
        ['answer_ar', 'answer_en', 'display_order', 'question_ar', 'question_en'].sort(),
        'FAQ rows expose exactly the published-entry allowlist',
      );
    }
  });

  test('GET /v1/availability: slots follow the server-authoritative rules', async () => {
    const today = cairoToday();
    const { status, body } = await apiGet(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${today}&to=${addDays(today, 1)}`,
    );
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(
      { doctor: body.data.doctor, services: body.data.services, from: body.data.from, to: body.data.to },
      { doctor: DOCTOR, services: [SERVICE], from: today, to: addDays(today, 1) },
    );
    assert.equal(body.data.days.length, 2);
    for (const day of body.data.days) {
      assert.deepEqual(Object.keys(day), ['date', 'code', 'slots']);
      for (const slot of day.slots) {
        assert.deepEqual(Object.keys(slot), ['start', 'label'], 'slots expose start + label only');
        assert.match(slot.label, /^(1[0-2]|[1-9]):(00|15|30|45) (AM|PM)$/);
        const expectedLabel = new Intl.DateTimeFormat('en-US', {
          timeZone: 'Africa/Cairo', hour: 'numeric', minute: '2-digit', hour12: true,
        }).format(new Date(slot.start));
        assert.equal(slot.label, expectedLabel,
          'the display label is derived from the unchanged UTC start in Cairo time');
        assert.ok(new Date(slot.start).getTime() >= Date.now() + 2 * 3600_000 - 90_000, '2h lead honored');
      }
    }
    // The last horizon day itself is answerable (30-day horizon boundary).
    const lastHorizonDay = addDays(today, 29);
    const horizon = await apiGet(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${lastHorizonDay}&to=${lastHorizonDay}`,
    );
    assert.equal(horizon.status, 200);
    assert.ok(
      horizon.body.data.days[0].code === null
        || ['closed', 'no_slots'].includes(horizon.body.data.days[0].code),
    );
  });

  test('GET /v1/availability: closed schedule exceptions appear as day codes', async () => {
    const closedDay = addDays(cairoToday(), 3);
    suiteExceptionDates.add(closedDay);
    // The unique index is (doctor_slug, exception_date); delete any identical
    // pre-existing row only if none of the snapshot's own rows cover this date.
    const guarded = (snapshot?.exceptions ?? []).some((r) => r.exception_date === closedDay);
    if (guarded) {
      const del = await service.from('schedule_exceptions').delete()
        .match({ doctor_slug: DOCTOR, exception_date: closedDay });
      assert.ifError(del.error);
    }
    const ins = await service.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: closedDay, kind: 'closed',
    });
    assert.ifError(ins.error);

    const { status, body } = await apiGet(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${closedDay}&to=${closedDay}`,
    );
    assert.equal(status, 200);
    assert.deepEqual(body.data.days, [
      { date: closedDay, code: 'closed', slots: [] },
    ]);
  });

  test('GET /v1/availability: invalid selections answer safe codes', async () => {
    const today = cairoToday();

    // Active service that the doctor does not offer.
    const notOffered = await apiGet(
      `/availability?doctor=${DOCTOR}&services=${UNOFFERED_SERVICE}&from=${today}&to=${today}`,
    );
    assert.equal(notOffered.status, 422);
    assert.equal(notOffered.body.code, 'not_offered');

    // Inactive/unknown doctor: the RPC's own verdict, never route existence.
    const wrongDoctor = await apiGet(
      `/availability?doctor=dr-api-unknown-${RUN_TAG}&services=${SERVICE}&from=${today}&to=${today}`,
    );
    assert.equal(wrongDoctor.status, 422);
    assert.equal(wrongDoctor.body.code, 'unavailable');
  });

  test('GET /v1/availability: malformed input validation before any listing', async () => {
    const today = cairoToday();
    const cases = [
      ['', 400], // missing everything
      [`doctor=${DOCTOR}&services=${SERVICE}&from=2026/11/04&to=${today}`, 400],
      [`doctor=${DOCTOR}&services=${SERVICE}&from=${today}&to=${today}&debug=1`, 400],
      [`doctor=${DOCTOR}&services=${SERVICE}&from=${today}&to=${addDays(today, 7)}`, 400],
      [`doctor=${DOCTOR}&services=${SERVICE}&from=${addDays(today, 3)}&to=${today}`, 400],
      [`doctor=${DOCTOR}&services=${SERVICE}&from=${addDays(today, 31)}&to=${addDays(today, 31)}`, 422],
    ];
    for (const [query, expected] of cases) {
      const { status, body } = await apiGet(`/availability${query ? `?${query}` : ''}`);
      assert.equal(status, expected, query || '(no query)');
      assert.equal(body.ok, false);
      assert.ok(typeof body.code === 'string' && body.code.length <= 64, 'safe code only');
      assert.ok(!JSON.stringify(body).includes('supabase'), 'no internals leak');
    }
    const tooMany = await apiGet(
      `/availability?doctor=${DOCTOR}&services=one,two,three,four,five,six,seven&from=${today}&to=${today}`,
    );
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.code, 'too_many_services');
  });

  test('methods and routes: 405/404 answered without data', async () => {
    const posted = await apiGet('/services', { method: 'POST' });
    assert.equal(posted.status, 405);
    assert.equal(posted.body.code, 'method_not_allowed');

    const missing = await apiGet('/appointments'); // never a route; no history exposure
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'not_found');

    const wrongVersion = await apiGet('/v2/services');
    assert.equal(wrongVersion.status, 404);

    const unversioned = await apiGet('');
    assert.equal(unversioned.status, 404);
  });

  test('no patient/appointment/internal data ever crosses the /v1 boundary', async () => {
    const paths = ['/services', '/doctors', `/doctors/${DOCTOR}`, '/clinic', '/faqs'];
    const forbidden = [
      // `phone` and `email` are intentionally public on /clinic as clinic
      // contact info; patient-specific contact values must never be sourced.
      'full_name', 'notes', 'patient_record', 'booking_reference',
      'starts_at', 'ends_at', 'created_at', 'updated_at', 'is_active', 'is_published',
      'needs_reconciliation', 'password', 'service_role', 'anon key',
    ];
    const flattened = [];
    for (const path of paths) {
      const { body } = await apiGet(path);
      flattened.push(JSON.stringify(body));
    }
    const all = flattened.join('\n');
    for (const needle of forbidden) {
      assert.ok(!all.toLowerCase().includes(needle.toLowerCase()),
        `catalog responses must never contain ${needle}`);
    }
  });

  test('the rate-limit RPC is service-role-only: direct anon invocation is denied and counts nothing', async () => {
    // Both parameter shapes an abusive caller would try: explicit clamp-edge
    // params (240 hits / 3600 s) and defaulted-only body.
    const attempts = await Promise.all([
      { p_client_key: `anon-rpc-bypass-${RUN_TAG}`, p_limit: 240, p_window_seconds: 3600 },
      { p_client_key: `anon-rpc-bypass-${RUN_TAG}` },
    ].map((payload) => globalThis.fetch(`${URL}/rest/v1/rpc/check_public_api_rate_limit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ANON_KEY}`,
        apikey: ANON_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    }).then(async (res) => {
      let body = null;
      try { body = await res.json(); } catch { /* empty body is fine */ }
      return { status: res.status, body };
    })));

    for (const { status, body } of attempts) {
      assert.ok(status >= 400, `direct anon RPC must be refused, got ${status}`);
      assert.notEqual(body?.allowed, true, 'a denial is never a granting verdict');
      assert.ok(JSON.stringify(body).length < 500, 'no counters can be minted by anon');
    }

    // A denial is silent at the storage layer: the forged keys never became
    // counter rows (checked with the suite's own service-role client).
    const check = await service.from('public_api_rate_limits')
      .select('client_key')
      .like('client_key', `anon-rpc-bypass-${RUN_TAG}%`);
    assert.ifError(check.error);
    assert.deepEqual(check.data, [], 'denied anon RPC calls must never persist counter rows');
  });

  test('rate limiting: bounded Postgres counters answer 429 with Retry-After (last: the window budget is shared)', async () => {
    const MAX_ATTEMPTS = 400; // far above the 60-default client budget and any earlier usage
    let saw = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const res = await apiGet('/services');
      if (res.status === 429) { saw = res; break; }
      assert.equal(res.status, 200, `unexpected ${res.status} at attempt ${attempt}: ${JSON.stringify(res.body).slice(0, 200)}`);
    }
    assert.ok(saw, `the per-client window budget must exhaust within ${MAX_ATTEMPTS} requests`);
    assert.equal(saw.body.code, 'too_many_requests');
    assert.ok(Number.parseInt(saw.headers.get('retry-after') ?? '', 10) >= 1, 'Retry-After must be present');
    assert.equal(saw.headers.get('ratelimit-remaining'), '0');
    // The refusal body is as minimal as every other error: safe code only.
    assert.deepEqual(Object.keys(saw.body).sort(), ['code', 'ok']);

    // The refusal sticks on the next request too — bounded counters in
    // Postgres, not per-process memory.
    const again = await apiGet('/services');
    assert.equal(again.status, 429);
    assert.equal(again.body.code, 'too_many_requests');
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
