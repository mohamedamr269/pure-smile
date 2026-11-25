// Unit tests for the public-clinic-api Edge Function boundary (issue #64).
//
// Node 22 with injected fakes: no Deno, no edge runtime, no network, no
// Supabase project. The fake fetch routes on URL substrings exactly like the
// notification-delivery suite; the clock is injected so the Africa/Cairo
// 30-day availability horizon is proven, not assumed.
//
// Coverage:
//   * method/version/route validation with safe machine codes
//   * strict availability query validation (field names, slugs, array
//     length, date format/order/span, horizon)
//   * server-side rate-limit contract (Postgres counters; 429 + Retry-After)
//   * allowlisted response shapes — internal columns (ids, timestamps,
//     publication flags) and patient-adjacent fields never cross the seam
//   * safe failure responses — no raw database/provider errors leaked

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler, isValidIsoDate, cairoTodayOf, addDays, diffDays } = await import(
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

// Fixed clock: horizon assertions pin to this instant's Africa/Cairo date
// (2026-11-03; Cairo is UTC+2 after DST ends in late October).
const NOW = Date.parse('2026-11-03T14:00:00Z');
const TODAY = '2026-11-03';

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

/** Granting verdict for one `check_public_api_rate_limit` RPC call. */
const granted = (remaining = 59) =>
  ({ allowed: true, limit: 60, remaining, retry_after_seconds: null });

/** Accepts both rate-limit counters so the data routes stand out. */
const rateLimitRoutes = (verdict = granted()) => [
  ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: verdict })],
];

const callHandler = (fetchImpl, pathSuffix, { method = 'GET', headers = {} } = {}) => {
  const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
  return async () => {
    const res = await handler(new Request(`${BASE}${pathSuffix}`, { method, headers }));
    const body = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, body };
  };
};

describe('public clinic API boundary (Node 22, mocked HTTP)', () => {
  test('pure date helpers: format validity, Cairo dating, range math', () => {
    assert.equal(isValidIsoDate('2026-11-03'), true);
    assert.equal(isValidIsoDate('2028-02-29'), true); // leap year
    assert.equal(isValidIsoDate('2026-02-29'), false);
    assert.equal(isValidIsoDate('2026-13-01'), false);
    assert.equal(isValidIsoDate('2026-11-31'), false);
    assert.equal(isValidIsoDate('2026/11/03'), false);
    assert.equal(isValidIsoDate('2026-11-3'), false);
    assert.equal(isValidIsoDate('length-abuse-0000-00-00'), false);
    assert.equal(cairoTodayOf(NOW), '2026-11-03');
    assert.equal(cairoTodayOf(Date.parse('2026-11-03T22:30:00Z')), '2026-11-04');
    assert.equal(diffDays('2026-11-03', '2026-11-09'), 6);
    assert.equal(addDays('2026-11-30', 1), '2026-12-01');
  });

  test('methods: OPTIONS answered with CORS; read routes refuse non-GET before any call', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const preflight = await handler(new Request(`${BASE}/v1/services`, { method: 'OPTIONS' }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');

    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
      const res = await handler(new Request(`${BASE}/v1/services`, { method }));
      assert.equal(res.status, 405, `${method} must be 405`);
      assert.equal((await res.json()).code, 'method_not_allowed');
    }
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('versioning/routing: unknown version, unknown route, or empty route -> 404', async () => {
    const fetchImpl = mockFetch([]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    for (const path of [
      '/v2/services',          // only v1 exists
      '/services',             // unversioned is never routed
      '/v1/',                  // version without a route
      '/v1/appointments',      // appointment history is out of scope, and unknown
      '/v1/doctors/a/b/c',     // unmodeled depth
      '/v1/availability/extra',
      '/v1/services/extra',
      '/v1/clinic/extra',
    ]) {
      const res = await handler(new Request(`${BASE}${path}`));
      assert.equal(res.status, 404, `${path}`);
      assert.equal((await res.json()).code, 'not_found');
    }
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('unconfigured backend answers a safe 503 before any call', async () => {
    const fetchImpl = mockFetch([]);
    for (const strippedEnv of [
      { SUPABASE_URL: ENV.SUPABASE_URL },                                  // no anon key
      { ...ENV, SUPABASE_ANON_KEY: undefined },                            // no anon key (explicit)
      { ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined },                    // no limiter credential
    ]) {
      const handler = makeHandler({ env: strippedEnv, fetchImpl, nowMs: () => NOW });
      const res = await handler(new Request(`${BASE}/v1/services`));
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'backend_not_configured');
      assert.equal(fetchImpl.calls.length, 0);
    }
  });

  test('rate limiting: both Postgres counters are consulted per request with distinct hashed keys', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(5)),
      ['/rest/v1/services?', () => ({ status: 200, body: [] })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(new Request(`${BASE}/v1/services`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('ratelimit-limit'), '60');
    assert.equal(res.headers.get('ratelimit-remaining'), '5'); // granted(5)

    const rateCalls = fetchImpl.calls.filter((c) => c.url.includes('/rpc/check_public_api_rate_limit'));
    assert.equal(rateCalls.length, 2);
    const keys = rateCalls.map((c) => c.body.p_client_key);
    assert.equal(new Set(keys).size, 2, 'per-client bucket and global bucket must differ');
    const clientCall = rateCalls.find((c) => c.body.p_limit === 60);
    const globalCall = rateCalls.find((c) => c.body.p_limit === 600);
    assert.ok(clientCall && globalCall, 'per-client limit 60 and global limit 600 in effect');
    assert.ok(
      rateCalls.every((c) => c.body.p_window_seconds === 60 && /^[0-9a-f]{64}$/.test(c.body.p_client_key)),
      'bounded window and hashed keys on every counter call',
    );
    assert.ok(
      rateCalls.every((c) => c.headers.Authorization === `Bearer ${SERVICE_KEY}`
        && c.headers.apikey === SERVICE_KEY),
      'the limiter counters are consulted with the service-role credential',
    );
  });

  test('credential separation: limiter RPC uses the service role; every public read stays anon (key never leaks in a response)', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(5)),
      ['/rest/v1/services?', (_n, _url, init) => ({
        status: 200,
        body: [{
          slug: 'teeth-cleaning', name_en: 'Teeth Cleaning', name_ar: 'تنظيف الأسنان',
          description_ar: '', description_en: '', duration_minutes: 30, buffer_minutes: 10,
          pain_level: 'painless', icon: 'x', image_url: null,
        }],
      })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    const res = await handler(new Request(`${BASE}/v1/services`));
    assert.equal(res.status, 200);

    // The public availability RPC travels under the anon key (RLS stays
    // the access authority); only the limiter counters travel under service.
    const serviceBody = await res.json();
    const anonReads = fetchImpl.calls.filter((c) => c.url.includes('/rest/v1/services?'));
    assert.equal(anonReads.length, 1);
    assert.ok(
      anonReads.every((c) => c.headers.Authorization === `Bearer ${ANON_KEY}`
        && c.headers.apikey === ANON_KEY),
      'catalog reads must stay anon-key reads',
    );

    // The service key never appears in any outbound URL or any response body.
    assert.ok(fetchImpl.calls.every((c) => !c.url.includes(SERVICE_KEY)));
    assert.ok(!JSON.stringify(serviceBody).includes(SERVICE_KEY), 'service key never crosses a response');
  });

  test('rate limiting: refusal answers 429 with Retry-After and zero remaining', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({
        status: 200,
        body: { allowed: false, limit: 60, remaining: 0, retry_after_seconds: 41 },
      })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    // The fake has no data routes: a data call would have thrown, so reaching
    // 429 here also proves refusals happen before any catalog read.
    const res = await handler(new Request(`${BASE}/v1/doctors`));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '41');
    assert.equal(res.headers.get('ratelimit-remaining'), '0');
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'too_many_requests');
    assert.ok(fetchImpl.calls.every((c) => c.url.includes('/rpc/check_public_api_rate_limit')));
  });

  test('rate limiting: the boundary keys on a SHA-256 of the gateway-forwarded source, never raw client headers', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(30)),
      ['/rest/v1/services?', () => ({ status: 200, body: [] })],
    ]);
    const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
    await handler(new Request(`${BASE}/v1/services`, { headers: { 'x-forwarded-for': '203.0.113.9' } }));
    const rateCalls = fetchImpl.calls.filter((c) => c.url.includes('check_public_api_rate_limit'));
    const keys = rateCalls.map((c) => c.body.p_client_key);
    assert.ok(keys.every((key) => /^[0-9a-f]{64}$/.test(key)), 'keys must be SHA-256 hex digests');
    assert.ok(!JSON.stringify(rateCalls.map((c) => c.body)).includes('203.0.113.9'));
  });

  test('services: allowlisted public fields only — internal columns and unknown keys never leak', async () => {
    const messyRow = {
      slug: 'teeth-cleaning',
      name_ar: 'تنظيف الأسنان',
      name_en: 'Teeth Cleaning',
      description_ar: 'تنظيف لطيف.',
      description_en: 'A gentle cleaning.',
      duration_minutes: 45,
      buffer_minutes: 10,
      pain_level: 'painless',
      icon: 'Sparkles',
      image_url: 'https://images.example/t.jpeg',
      price_egp: 300,
      deposit_percentage: 25,
      // Internal columns a future schema change might ship with the row.
      is_active: true,
      created_at: '2026-01-01T00:00:00Z',
      internal_note: 'internal only',
    };
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(9)),
      ['/rest/v1/services?', () => ({ status: 200, body: [messyRow] })],
    ]);
    const call = callHandler(fetchImpl, '/v1/services');
    const { status, body } = await call();
    assert.equal(status, 200);
    assert.deepEqual(body, {
      ok: true,
      code: null,
      data: [{
        slug: 'teeth-cleaning',
        name_ar: 'تنظيف الأسنان',
        name_en: 'Teeth Cleaning',
        description_ar: 'تنظيف لطيف.',
        description_en: 'A gentle cleaning.',
        duration_minutes: 45,
        buffer_minutes: 10,
        pain_level: 'painless',
        icon: 'Sparkles',
        image_url: 'https://images.example/t.jpeg',
        price_egp: 300,
        deposit_percentage: 25,
      }],
    });
  });

  test('doctors: eligibility join produces allowlisted per-doctor service summaries', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(3)),
      ['/rest/v1/doctors?', () => ({
        status: 200,
        body: [
          {
            slug: 'dr-mariam-ahmed',
            name_ar: 'د. مريم أحمد',
            name_en: 'Dr. Mariam Ahmed',
            specialty_ar: 'تجميل وعلاج الأسنان',
            specialty_en: 'Cosmetic & Restorative Dentistry',
            bio_ar: '',
            bio_en: '',
            years_experience: 12,
            image_url: null,
            is_active: true,
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      })],
      ['/rest/v1/doctor_services?', () => ({
        status: 200,
        body: [
          // The per-doctor price override rides on the eligibility pair (#85).
          { doctor_slug: 'dr-mariam-ahmed', service_slug: 'retired-service', price_egp: null },
          { doctor_slug: 'dr-mariam-ahmed', service_slug: 'teeth-cleaning', price_egp: 199 },
        ],
      })],
      ['/rest/v1/services?', () => ({
        status: 200,
        body: [
          // Extra keys ride along in the DB row; only the summary shape may cross.
          { slug: 'teeth-cleaning', name_ar: 'تنظيف الأسنان', name_en: 'Teeth Cleaning', icon: 'Sparkles', duration_minutes: 45, pain_level: 'painless', description_en: 'FULL ROW', buffer_minutes: 10, price_egp: 200, deposit_percentage: 30 },
        ],
      })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/doctors')();
    assert.equal(status, 200);
    const doctor = body.data[0];
    assert.ok(!('is_active' in doctor) && !('created_at' in doctor));
    assert.deepEqual(doctor.services, [
      {
        slug: 'teeth-cleaning',
        name_ar: 'تنظيف الأسنان',
        name_en: 'Teeth Cleaning',
        icon: 'Sparkles',
        duration_minutes: 45,
        pain_level: 'painless',
        // Effective price: the doctor override wins over the base (issue #85).
        price_egp: 199,
        deposit_percentage: 30,
      },
    ]);
    assert.ok(!JSON.stringify(body).includes('FULL ROW'), 'full service rows must not ride along inside doctors');
  });

  test('doctors: effective price falls back to the base price and unset stays null (issue #85)', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(3)),
      ['/rest/v1/doctors?', () => ({
        status: 200,
        body: [{ slug: 'dr-a', name_ar: 'أ', name_en: 'A', specialty_ar: null, specialty_en: null, bio_ar: null, bio_en: null, years_experience: null, image_url: null }],
      })],
      ['/rest/v1/doctor_services?', () => ({
        status: 200,
        body: [
          { doctor_slug: 'dr-a', service_slug: 'free-service', price_egp: null },
          { doctor_slug: 'dr-a', service_slug: 'priced-service', price_egp: null },
        ],
      })],
      ['/rest/v1/services?', () => ({
        status: 200,
        body: [
          { slug: 'free-service', name_ar: 'م', name_en: 'Free', icon: null, duration_minutes: 30, pain_level: 'painless', price_egp: 0, deposit_percentage: 0 },
          { slug: 'priced-service', name_ar: 'س', name_en: 'Priced', icon: null, duration_minutes: 30, pain_level: 'painless', price_egp: null, deposit_percentage: null },
        ],
      })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/doctors/dr-a')();
    assert.equal(status, 200);
    const bySlug = Object.fromEntries(body.data.services.map((s) => [s.slug, s]));
    // 0 stays 0 (free) and unset stays null — never conflated (issue #85).
    assert.equal(bySlug['free-service'].price_egp, 0);
    assert.equal(bySlug['priced-service'].price_egp, null);
    assert.equal(bySlug['free-service'].deposit_percentage, 0);
    assert.equal(bySlug['priced-service'].deposit_percentage, null);
  });

  test('doctor detail: unknown slug is exactly not_found (existence never distinguished)', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(1)),
      ['/rest/v1/doctors?', () => ({ status: 200, body: [] })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/doctors/dr-missing')();
    assert.equal(status, 404);
    assert.deepEqual(body, { ok: false, code: 'not_found' });
    assert.ok(fetchImpl.calls.some((c) => c.url.includes('slug=eq.dr-missing')));
  });

  test('clinic: singleton row narrowed — ids/flags stripped, socials nested, hours filtered', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(7)),
      ['/rest/v1/clinic_info?', () => ({
        status: 200,
        body: [
          {
            id: 1,
            name: 'عيادات بيور سمايل لطب الأسنان',
            name_en: 'Pure Smile Dental Clinics',
            tagline: 'ابتسامتك تبدأ من هنا',
            tagline_en: 'Your smile starts here',
            phone: '+20 10 18418390',
            whatsapp: '201018418390',
            email: 'hello@clinicconnect.eg',
            address: 'شارع التسعين',
            address_en: '90th Street',
            map_embed_url: 'https://maps.example/embed',
            payment_method_name: 'InstaPay',
            payment_method_account: 'clinic@example',
            payment_instructions_ar: 'ادفع العربون إلى الحساب المذكور.',
            payment_instructions_en: 'Pay the deposit to the listed account.',
            payment_private_secret: 'must never leak',
            facebook_url: 'https://facebook.example',
            instagram_url: '',
            twitter_url: null,
            is_published: true,
            updated_at: '2026-01-01T00:00:00Z',
            created_at: '2026-01-01T00:00:00Z',
            working_hours: [
              { day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' },
              { leaking: 'column' },
              'not-an-object',
            ],
          },
        ],
      })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/clinic')();
    assert.equal(status, 200);
    const clinic = body.data;
    assert.ok(
      !('id' in clinic) && !('is_published' in clinic) && !('updated_at' in clinic) && !('created_at' in clinic),
    );
    assert.equal(clinic.payment_method_name, 'InstaPay');
    assert.equal(clinic.payment_method_account, 'clinic@example');
    assert.equal(clinic.payment_instructions_ar, 'ادفع العربون إلى الحساب المذكور.');
    assert.equal(clinic.payment_instructions_en, 'Pay the deposit to the listed account.');
    assert.ok(!('payment_private_secret' in clinic));
    assert.equal(clinic.phone, '+20 10 18418390');
    assert.deepEqual(clinic.socials, { facebook_url: 'https://facebook.example' });
    assert.deepEqual(clinic.working_hours, [
      { day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' },
    ]);
    assert.ok(!JSON.stringify(clinic).includes('leaking'));
  });

  test('clinic: unpublished row is a transient-safe 503, never an echo', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(2)),
      ['/rest/v1/clinic_info?', () => ({ status: 200, body: [] })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/clinic')();
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');
  });

  test('faqs: only the published-entry allowlist; ids/timestamps/flags stripped', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(4)),
      ['/rest/v1/faqs?', () => ({
        status: 200,
        body: [
          {
            id: '4f9f9d1e-0000-4a7b-8c9d-0e1f2a3b4c5d',
            question_ar: 'س',
            question_en: 'Q?',
            answer_ar: 'ج',
            answer_en: 'A.',
            display_order: 2,
            is_published: true,
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/faqs')();
    assert.equal(status, 200);
    assert.deepEqual(body, {
      ok: true,
      code: null,
      data: [
        { question_ar: 'س', question_en: 'Q?', answer_ar: 'ج', answer_en: 'A.', display_order: 2 },
      ],
    });
  });

  test('data-layer failures become one safe 503 without echoing the diagnostic', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(6)),
      ['/rest/v1/services?', () => ({
        status: 500,
        body: { error: true, message: 'raw psql diagnostic', details: 'stack trace' },
      })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/services')();
    assert.equal(status, 503);
    assert.deepEqual(body, { ok: false, code: 'unavailable' });
  });

  test('rate-limit RPC failure is fail-closed: safe 503, no data served', async () => {
    const fetchImpl = mockFetch([
      ['/rpc/check_public_api_rate_limit', () => ({ status: 404, body: {} })],
    ]);
    const { status, body } = await callHandler(fetchImpl, '/v1/services')();
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');
    assert.equal(
      fetchImpl.calls.filter((c) => c.url.includes('/rest/v1/') && !c.url.includes('/rpc/')).length,
      0,
      'no catalog read while the limiter is unreachable',
    );
  });

  // --- availability --------------------------------------------------------

  const availabilityParams = (opts = {}) => {
    const params = new URLSearchParams({
      doctor: 'dr-mariam-ahmed',
      services: 'teeth-cleaning',
      from: TODAY,
      to: TODAY,
    });
    for (const [key, value] of Object.entries(opts)) {
      if (value === undefined) params.delete(key);
      else if (value === null) params.append(key, '');
      else params.set(key, value);
    }
    return `/v1/availability?${params}`;
  };

  test('availability: labels are Cairo-local 12-hour display values while UTC starts remain verbatim', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(50)),
      ['/rpc/available_slots', (_n, _url, init) => ({
        status: 200,
        body: {
          ok: true,
          code: null,
          slots: [
            { start: '2026-11-04T10:15:00Z', label: '12:15', sneaky_internal: 'strip me' },
            { start: '2026-11-04T10:30:00Z', label: '12:30' },
            { start: '2026-11-04T11:30:00Z', label: '13:30' },
            { start: '2026-11-04T00:00:00Z', label: '02:00' },
            { start: '2026-11-04T22:00:00Z', label: '00:00' },
          ],
        },
      })],
    ]);
    const { status, body } = await callHandler(
      fetchImpl,
      availabilityParams({ from: addDays(TODAY, 1), to: addDays(TODAY, 1) }),
    )();
    assert.equal(status, 200);
    assert.equal(body.data.from, '2026-11-04');
    assert.equal(body.data.days.length, 1);
    assert.deepEqual(body.data.days[0], {
      date: '2026-11-04',
      code: null,
      slots: [
        { start: '2026-11-04T10:15:00Z', label: '12:15 PM' },
        { start: '2026-11-04T10:30:00Z', label: '12:30 PM' },
        { start: '2026-11-04T11:30:00Z', label: '1:30 PM' },
        { start: '2026-11-04T00:00:00Z', label: '2:00 AM' },
        { start: '2026-11-04T22:00:00Z', label: '12:00 AM' },
      ],
    });
    assert.ok(!JSON.stringify(body).includes('sneaky_internal'));

    const slotsCalls = fetchImpl.calls.filter((c) => c.url.includes('/rpc/available_slots'));
    assert.deepEqual(
      slotsCalls[0].body,
      { p_doctor: 'dr-mariam-ahmed', p_services: ['teeth-cleaning'], p_day: '2026-11-04' },
    );
    assert.ok(
      slotsCalls.every((c) => c.headers.Authorization === `Bearer ${ANON_KEY}` && c.headers.apikey === ANON_KEY),
      'the availability RPC stays an anon-key call under RLS',
    );
  });

  test('availability: day-level verdicts (closed, no_slots) ride along per day', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(20)),
      ['/rpc/available_slots', (_n, _url, init) => {
        const day = JSON.parse(String(init.body)).p_day;
        return {
          status: 200,
          body: day === TODAY
            ? { ok: false, code: 'closed', slots: [] }
            : { ok: false, code: 'no_slots', slots: [] },
        };
      }],
    ]);
    const { status, body } = await callHandler(fetchImpl, availabilityParams({ to: addDays(TODAY, 1) }))();
    assert.equal(status, 200);
    assert.deepEqual(body.data.days.map((d) => d.code), ['closed', 'no_slots']);
    assert.deepEqual(body.data.days.map((d) => d.slots), [[], []]);
  });

  test('availability: request-level validation codes answer 422 exactly once', async () => {
    for (const code of ['not_offered', 'no_duration', 'duplicate_service', 'unavailable', 'not_published']) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(20)),
        ['/rpc/available_slots', () => ({ status: 200, body: { ok: false, code, slots: [] } })],
      ]);
      const { status, body } = await callHandler(fetchImpl, availabilityParams())();
      assert.equal(status, 422, code);
      assert.equal(body.code, code);
    }
  });

  test('availability: unknown upstream verdict is treated as a backend failure', async () => {
    const fetchImpl = mockFetch([
      ...rateLimitRoutes(granted(2)),
      ['/rpc/available_slots', () => ({ status: 200, body: { ok: false, code: 'totally_new_code', slots: [] } })],
    ]);
    const { status, body } = await callHandler(fetchImpl, availabilityParams())();
    assert.equal(status, 503);
    assert.equal(body.code, 'unavailable');
  });

  test('availability: malformed slot entries are a server failure, never passed through', async () => {
    for (const badSlot of [
      { start: 12_345, label: '12:15' },
      { start: '2026-11-03T10:15:00Z' },
      'string-slot',
    ]) {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(2)),
        ['/rpc/available_slots', () => ({ status: 200, body: { ok: true, code: null, slots: [badSlot] } })],
      ]);
      const { status, body } = await callHandler(fetchImpl, availabilityParams())();
      assert.equal(status, 503, JSON.stringify(badSlot));
      assert.equal(body.code, 'unavailable');
    }
  });

  describe('availability input validation (no RPC may run for invalid input)', () => {
    /** The rate limits pass while a data fetch would explode, so a response
     * here proves validation answered before the availability RPCs. */
    const expectInputFailure = async (requestPath, expected) => {
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(100)),
      ]);
      const { status, body } = await callHandler(fetchImpl, requestPath)();
      assert.equal(status, expected.status, requestPath);
      assert.deepEqual(body, { ok: false, code: expected.code }, requestPath);
      assert.ok(
        fetchImpl.calls.every((c) => c.url.includes('/rpc/check_public_api_rate_limit')),
        `${requestPath} must never reach a data route`,
      );
    };

    test('unknown query fields are rejected, never ignored', async () => {
      await expectInputFailure(availabilityParams({ debug: '1' }), { status: 400, code: 'unknown_query_parameter' });
    });

    test('missing and blank required fields are invalid_input', async () => {
      for (const key of ['doctor', 'services', 'from', 'to']) {
        const withoutKey = new URLSearchParams({ doctor: 'dr-x', services: 'teeth-cleaning', from: TODAY, to: TODAY });
        withoutKey.delete(key);
        await expectInputFailure(`/v1/availability?${withoutKey}`, { status: 400, code: 'invalid_input' });
        const blankKey = new URLSearchParams({ doctor: 'dr-x', services: 'teeth-cleaning', from: TODAY, to: TODAY });
        blankKey.set(key, '');
        await expectInputFailure(`/v1/availability?${blankKey}`, { status: 400, code: 'invalid_input' });
      }
    });

    test('slug-shaped fields validate strictly', async () => {
      await expectInputFailure(availabilityParams({ doctor: 'DR-MARIAM-AHMED' }), { status: 400, code: 'invalid_input' }); // uppercase
      await expectInputFailure(availabilityParams({ doctor: '../../../etc/passwd' }), { status: 400, code: 'invalid_input' });
      await expectInputFailure(availabilityParams({ doctor: 'a'.repeat(130) }), { status: 400, code: 'invalid_input' });
      await expectInputFailure(availabilityParams({ doctor: '-leading-dash' }), { status: 400, code: 'invalid_input' });
      await expectInputFailure(availabilityParams({ services: 'teeth-cleaning,TEETH WHITENING' }), { status: 400, code: 'invalid_input' });
      await expectInputFailure(availabilityParams({ services: 'teeth-cleaning,,root-canal' }), { status: 400, code: 'invalid_input' });
    });

    test('array length: more than 6 services is too_many_services before any RPC', async () => {
      await expectInputFailure(
        availabilityParams({ services: 'teeth-cleaning,teeth-whitening,dental-implants,orthodontics,root-canal,cosmetic-dentistry,seven-something' }),
        { status: 400, code: 'too_many_services' },
      );
      // Exactly 6 slug-valid services pass validation and reach the data
      // stage (the only installed routes are the rate-limit counters, so the
      // data stage fails closed with the safe 503) — proving the bound is
      // inclusive at 6 before any availability RPC runs.
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(2)),
      ]);
      const { status, body } = await callHandler(
        fetchImpl,
        availabilityParams({ services: 'teeth-cleaning,teeth-whitening,dental-implants,orthodontics,root-canal,cosmetic-dentistry' }),
      )();
      assert.equal(status, 503);
      assert.equal(body.code, 'unavailable');
    });

    test('date format and calendar validity', async () => {
      await expectInputFailure(availabilityParams({ from: '2026/11/03' }), { status: 400, code: 'invalid_date_format' });
      await expectInputFailure(availabilityParams({ to: '2026-2-3' }), { status: 400, code: 'invalid_date_format' });
      await expectInputFailure(availabilityParams({ from: '2026-02-30' }), { status: 400, code: 'invalid_date_format' });
      await expectInputFailure(availabilityParams({ from: `'--sql-injection` }), { status: 400, code: 'invalid_date_format' });
    });

    test('range order and span', async () => {
      await expectInputFailure(
        availabilityParams({ from: addDays(TODAY, 2), to: TODAY }),
        { status: 400, code: 'invalid_date_range' },
      );
      await expectInputFailure(
        availabilityParams({ from: TODAY, to: addDays(TODAY, 7) }),
        { status: 400, code: 'invalid_date_range' }, // eight dates
      );
      // Exactly seven dates (span 6) passes validation and reaches the RPC stage.
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(2)),
        ['/rpc/available_slots', () => { throw new Error('validation must pass here; data stage proved by integration tests'); }],
      ]);
      const { status } = await callHandler(fetchImpl, availabilityParams({ to: addDays(TODAY, 6) }))();
      assert.notEqual(status, 400);
      assert.notEqual(status, 404);
    });

    test('Africa/Cairo horizon: below today or past 30 days is 422 out_of_range', async () => {
      await expectInputFailure(
        availabilityParams({ from: addDays(TODAY, -1), to: addDays(TODAY, -1) }),
        { status: 422, code: 'out_of_range' },
      );
      await expectInputFailure(
        availabilityParams({ from: addDays(TODAY, 31), to: addDays(TODAY, 31) }),
        { status: 422, code: 'out_of_range' },
      );
      // The last horizon day itself must pass validation and reach the data
      // stage (only rate-limit routes are installed, so the safe fail-closed
      // 503 proves no validation code fired).
      const fetchImpl = mockFetch([
        ...rateLimitRoutes(granted(2)),
      ]);
      const { status, body } = await callHandler(fetchImpl, availabilityParams({ from: addDays(TODAY, 29), to: addDays(TODAY, 29) }))();
      assert.equal(status, 503);
      assert.equal(body.code, 'unavailable');
    });
  });

  describe('verification code request (issue #123, spec #122)', () => {
    const REQUEST_PATH = '/v1/appointments/verification/request';
    const REFERENCE = 'MRWSWKF2';

    const TEST_APPOINTMENT_ID = '6b0f9c1e-a1b2-4c3d-8e4f-5a6b7c8d9e0f';

    const verificationRoutes = (
      rpcBody = { ok: true, code: '482913', appointment_id: TEST_APPOINTMENT_ID },
    ) => [
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: granted() })],
      ['/rpc/appointment_verification_request', () => ({ status: 200, body: rpcBody })],
      ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
    ];

    const postVerification = (fetchImpl, defaultBody = { booking_reference: REFERENCE }) => {
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      return async (body = defaultBody) => {
        const res = await handler(new Request(`${BASE}${REQUEST_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
          body: JSON.stringify(body),
        }));
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
      };
    };

    test('a confirmed booking dispatches the code through the webhook function and answers the indistinguishable envelope', async () => {
      const fetchImpl = mockFetch(verificationRoutes());
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 200);
      assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });

      // The verification logic runs under the SERVICE role: the raw code must
      // never be obtainable by a caller holding only the anon key.
      const rpcCall = fetchImpl.calls.find((c) => c.url.includes('/rpc/appointment_verification_request'));
      assert.ok(rpcCall, 'the verification RPC must be consulted');
      assert.equal(rpcCall.body.p_booking_reference, REFERENCE);
      assert.equal(rpcCall.headers.Authorization, `Bearer ${SERVICE_KEY}`);

      // The code leaves only toward the webhook function (fire-and-forget
      // dispatch), never in the patient-facing response.
      const webhookCall = fetchImpl.calls.find((c) => c.url.includes('/functions/v1/appointment-webhook'));
      assert.ok(webhookCall, 'the code delivery must be dispatched');
      assert.equal(webhookCall.body.delivery, 'verification');
      assert.equal(webhookCall.body.code, '482913');
    });

    test('a lower-case booking reference is normalized before the server-side existence check', async () => {
      const fetchImpl = mockFetch(verificationRoutes());
      const { status, body } = await postVerification(fetchImpl)({ booking_reference: 'mrwSwkf2' });
      assert.equal(status, 200);
      assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });
      const rpcCall = fetchImpl.calls.find((c) => c.url.includes('/rpc/appointment_verification_request'));
      assert.equal(rpcCall.body.p_booking_reference, REFERENCE,
        'case normalization happens before the RPC; the RPC remains the authority on existence and status');
    });

    test('an unknown reference answers the byte-identical envelope and dispatches nothing', async () => {
      const fetchImpl = mockFetch(verificationRoutes({ ok: false, code: 'not_found' }));
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 200);
      assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')),
        'a not-found reference must not dispatch any delivery');
    });

    test('request-shape validation: unknown fields, malformed references, wrong method, non-JSON bodies', async () => {
      const fetchImpl = mockFetch(verificationRoutes());
      const run = postVerification(fetchImpl);

      let r = await run({ booking_reference: REFERENCE, phone: '+201000000000' });
      assert.equal(r.status, 400, 'unknown fields are client errors, never ignored');
      assert.equal(r.body.code, 'unknown_field');

      for (const bad of ['', 'MRWSWKF', 'MRWSWKF22', '0RWSWKF2']) {
        r = await run({ booking_reference: bad });
        assert.equal(r.status, 400, `reference ${JSON.stringify(bad)} must fail validation before any RPC`);
      }
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/rpc/appointment_verification_request')),
        'invalid shapes must never reach the data layer');

      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const get = await handler(new Request(`${BASE}${REQUEST_PATH}`, { method: 'GET' }));
      assert.equal(get.status, 405);
    });

    test('verification endpoints run their own tighter IP budget with a scope-salted key (20/minute)', async () => {
      const fetchImpl = mockFetch(verificationRoutes());
      const { status } = await postVerification(fetchImpl)();
      assert.equal(status, 200);

      const rateCalls = fetchImpl.calls.filter((c) => c.url.includes('/rpc/check_public_api_rate_limit'));
      assert.equal(rateCalls.length, 2);
      const clientCall = rateCalls.find((c) => c.body.p_limit === 20);
      const globalCall = rateCalls.find((c) => c.body.p_limit === 600);
      assert.ok(clientCall, 'the per-client verification budget must be 20/minute');
      assert.ok(globalCall, 'the global bucket stays in effect');
      assert.ok(
        rateCalls.every((c) => c.body.p_window_seconds === 60 && /^[0-9a-f]{64}$/.test(c.body.p_client_key)),
        'same bounded window and hashed keys',
      );

      // The scope salt must isolate the verification buckets from the main
      // API buckets: the same client IP yields different keys.
      const mainApiFetch = mockFetch([
        ...rateLimitRoutes(granted(5)),
        ['/rest/v1/services?', () => ({ status: 200, body: [] })],
      ]);
      const mainHandler = makeHandler({ env: ENV, fetchImpl: mainApiFetch, nowMs: () => NOW });
      await mainHandler(new Request(`${BASE}/v1/services`, { headers: { 'x-forwarded-for': '203.0.113.9' } }));
      const mainKeys = mainApiFetch.calls
        .filter((c) => c.url.includes('/rpc/check_public_api_rate_limit'))
        .map((c) => c.body.p_client_key);
      assert.equal(new Set([...mainKeys, ...rateCalls.map((c) => c.body.p_client_key)]).size, 4,
        'verification buckets must not share keys with the main API buckets');
    });

    test('verification budget refusal answers 429 before the reference is read', async () => {
      const fetchImpl = mockFetch([
        ['/rpc/check_public_api_rate_limit', () => ({
          status: 200,
          body: { allowed: false, limit: 20, remaining: 0, retry_after_seconds: 17 },
        })],
      ]);
      const { status, body } = await postVerification(fetchImpl)();
      assert.equal(status, 429);
      assert.equal(body.code, 'too_many_requests');
      assert.equal(body.ok, false);
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/rpc/appointment_verification_request')),
        'a refused request must never reach the verification RPC');
    });
  });

  describe('verification code confirm (issue #124, spec #122)', () => {
    const CONFIRM_PATH = '/v1/appointments/verification/confirm';
    const REFERENCE = 'MRWSWKF2';
    const SESSION_TOKEN = 'L5Km2V8QpXx7bN3cR9dT4Ww6Yz1Aa5Ee0Ii8Oo2Uu7y';
    const CODE = '482913';

    const confirmRoutes = (
      rpcBody = { ok: true, session_token: SESSION_TOKEN, expires_in_seconds: 900 },
    ) => [
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: granted() })],
      ['/rpc/appointment_verification_confirm', () => ({ status: 200, body: rpcBody })],
    ];

    const postConfirm = (fetchImpl, defaultBody = { booking_reference: REFERENCE, code: CODE }) => {
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      return async (body = defaultBody) => {
        const res = await handler(new Request(`${BASE}${CONFIRM_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
          body: JSON.stringify(body),
        }));
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
      };
    };

    test('a correct code exchanges for the session envelope through the service-role RPC', async () => {
      const fetchImpl = mockFetch(confirmRoutes());
      const { status, body } = await postConfirm(fetchImpl)();
      assert.equal(status, 200);
      assert.deepEqual(body, { session_token: SESSION_TOKEN, expires_in_seconds: 900 });

      const rpcCall = fetchImpl.calls.find((c) => c.url.includes('/rpc/appointment_verification_confirm'));
      assert.ok(rpcCall, 'the confirm RPC must be consulted');
      assert.equal(rpcCall.body.p_booking_reference, REFERENCE);
      assert.equal(rpcCall.body.p_code, CODE);
      assert.equal(rpcCall.headers.Authorization, `Bearer ${SERVICE_KEY}`);
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/functions/v1/appointment-webhook')),
        'confirm dispatches no webhook');
    });

    test('a lower-case booking reference is normalized before verification confirm', async () => {
      const fetchImpl = mockFetch(confirmRoutes());
      const { status, body } = await postConfirm(fetchImpl)({ booking_reference: 'mrwSwkf2', code: CODE });
      assert.equal(status, 200);
      assert.deepEqual(body, { session_token: SESSION_TOKEN, expires_in_seconds: 900 });
      const rpcCall = fetchImpl.calls.find((c) => c.url.includes('/rpc/appointment_verification_confirm'));
      assert.equal(rpcCall.body.p_booking_reference, REFERENCE);
    });

    test('a failed exchange answers the owner envelope with attempts_left, never the raw verdicts', async () => {
      for (const rpcBody of [
        { ok: false, code: 'invalid_or_expired_code', attempts_left: 2 },
        { ok: false, code: 'invalid_or_expired_code', attempts_left: 0 },
      ]) {
        const fetchImpl = mockFetch(confirmRoutes(rpcBody));
        const { status, body } = await postConfirm(fetchImpl)();
        assert.equal(status, 401);
        assert.deepEqual(body, { error: 'invalid_or_expired_code', attempts_left: rpcBody.attempts_left });
        assert.equal('session_token' in body, false);
      }
    });

    test('a malformed confirm RPC verdict is a fail-closed 503, never an envelope', async () => {
      for (const rpcBody of [
        { ok: false, code: 'something_unexpected', attempts_left: 2 },
        { ok: true, expires_in_seconds: 900 },
        { ok: true, session_token: 'too-short' },
      ]) {
        const fetchImpl = mockFetch(confirmRoutes(rpcBody));
        const { status, body } = await postConfirm(fetchImpl)();
        assert.equal(status, 503, JSON.stringify(rpcBody));
        assert.equal(body.code, 'unavailable');
      }
    });

    test('request-shape validation: unknown fields, malformed code or reference, wrong method', async () => {
      const fetchImpl = mockFetch(confirmRoutes());
      const run = postConfirm(fetchImpl);

      let r = await run({ booking_reference: REFERENCE, code: CODE, token: 'x'.repeat(64) });
      assert.equal(r.status, 400, 'unknown fields are client errors, never ignored');
      assert.equal(r.body.code, 'unknown_field');

      for (const bad of ['48291', '4829131', '48291x', '', '4 2913']) {
        r = await run({ booking_reference: REFERENCE, code: bad });
        assert.equal(r.status, 400, `code ${JSON.stringify(bad)} must fail validation before any RPC`);
      }
      r = await run({ booking_reference: 'MRWSWKF0', code: CODE });
      assert.equal(r.status, 400);
      assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/rpc/appointment_verification_confirm')),
        'invalid shapes must never reach the data layer');

      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      const get = await handler(new Request(`${BASE}${CONFIRM_PATH}`, { method: 'GET' }));
      assert.equal(get.status, 405);
    });
  });

  describe('dual self-service credentials (issue #125, spec #122)', () => {
    const SESSION = 'L5Km2V8QpXx7bN3cR9dT4Ww6Yz1Aa5Ee0Ii8Oo2Uu7y';
    const LINK = 'x'.repeat(43);

    /** One self-service route call: POST with a JSON body, rate limit granted. */
    const postSelfService = (fetchImpl, path, body) => {
      const handler = makeHandler({ env: ENV, fetchImpl, nowMs: () => NOW });
      return async (override) => {
        const res = await handler(new Request(`${BASE}/v1/appointments/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
          body: JSON.stringify(override ?? body),
        }));
        return { status: res.status, body: await res.json().catch(() => null) };
      };
    };

    /** Routes for one self-service action: the granting limiter plus the
     *  action's RPC answering the RPC's ok verdict. */
    const selfServiceRoutes = (rpcName, rpcBody = { ok: true, code: null, appointment: {} }) => [
      ['/rpc/check_public_api_rate_limit', () => ({ status: 200, body: granted() })],
      [`/rpc/${rpcName}`, () => ({ status: 200, body: rpcBody })],
      ['/functions/v1/appointment-webhook', () => ({ status: 200, body: { sent: true } })],
    ];

    test('lookup accepts session_token alone and calls the same RPC with the session credential', async () => {
      const fetchImpl = mockFetch(selfServiceRoutes('self_service_get'));
      const run = postSelfService(fetchImpl, 'lookup', { session_token: SESSION });
      const { status, body } = await run();
      assert.equal(status, 200);
      assert.deepEqual(body, { ok: true, code: null, data: { appointment: {} } });

      const rpc = fetchImpl.calls.find((c) => c.url.includes('/rpc/self_service_get'));
      assert.equal(rpc.body.p_token, null, 'no link credential is inferred');
      assert.equal(rpc.body.p_session_token, SESSION);
    });

    test('cancel accepts session_token alone; the change webhook carries the session credential', async () => {
      const fetchImpl = mockFetch(selfServiceRoutes('self_service_cancel'));
      const run = postSelfService(fetchImpl, 'cancel', { session_token: SESSION });
      const { status, body } = await run();
      assert.equal(status, 200);
      assert.deepEqual(body, { ok: true, code: null, data: { cancelled: true } });

      const rpc = fetchImpl.calls.find((c) => c.url.includes('/rpc/self_service_cancel'));
      assert.equal(rpc.body.p_token, null);
      assert.equal(rpc.body.p_session_token, SESSION);

      const webhook = fetchImpl.calls.find((c) => c.url.includes('/functions/v1/appointment-webhook'));
      assert.ok(webhook, 'the change event must be offered for delivery');
      assert.equal(webhook.body.delivery, 'changes');
      assert.equal(webhook.body.token, SESSION,
        'the queued event records the session credential hash, so delivery must filter by it');
    });

    test('reschedule accepts session_token alone and keeps its start parameter', async () => {
      const fetchImpl = mockFetch(selfServiceRoutes('self_service_reschedule'));
      const run = postSelfService(fetchImpl, 'reschedule', { session_token: SESSION, start: '2026-11-20T09:00:00Z' });
      const { status, body } = await run();
      assert.equal(status, 200);
      assert.deepEqual(body, { ok: true, code: null, data: { rescheduled: true } });

      const rpc = fetchImpl.calls.find((c) => c.url.includes('/rpc/self_service_reschedule'));
      assert.equal(rpc.body.p_token, null);
      assert.equal(rpc.body.p_session_token, SESSION);
      assert.equal(rpc.body.p_start, '2026-11-20T09:00:00Z');
    });

    test('sending both credentials is a client error before any RPC', async () => {
      for (const [path, rpcName, extra] of [
        ['lookup', 'self_service_get', {}],
        ['cancel', 'self_service_cancel', {}],
        ['reschedule', 'self_service_reschedule', { start: '2026-11-20T09:00:00Z' }],
      ]) {
        const fetchImpl = mockFetch(selfServiceRoutes(rpcName));
        const run = postSelfService(fetchImpl, path, { token: LINK, session_token: SESSION, ...extra });
        const { status, body } = await run();
        assert.equal(status, 400, `${path}: both credentials must be rejected`);
        assert.equal(body.code, 'invalid_input');
        assert.ok(!fetchImpl.calls.some((c) => c.url.includes(`/rpc/${rpcName}`)),
          `${path}: an ambiguous request never reaches the data layer`);
      }
    });

    test('sending neither credential, or a malformed session token, is a client error before any RPC', async () => {
      for (const [path, rpcName, extra] of [
        ['lookup', 'self_service_get', {}],
        ['cancel', 'self_service_cancel', {}],
        ['reschedule', 'self_service_reschedule', { start: '2026-11-20T09:00:00Z' }],
      ]) {
        for (const body of [{ ...extra }, { session_token: 'short', ...extra }]) {
          const fetchImpl = mockFetch(selfServiceRoutes(rpcName));
          const run = postSelfService(fetchImpl, path, body);
          const { status } = await run();
          assert.equal(status, 400, `${path}: ${JSON.stringify(body)} must be rejected`);
          assert.ok(!fetchImpl.calls.some((c) => c.url.includes(`/rpc/${rpcName}`)),
            `${path}: an unauthenticated request never reaches the data layer`);
        }
      }
    });

    test('the link-token path is byte-for-byte unchanged: p_session_token is null', async () => {
      const fetchImpl = mockFetch(selfServiceRoutes('self_service_get'));
      const run = postSelfService(fetchImpl, 'lookup', { token: LINK });
      const { status } = await run();
      assert.equal(status, 200);

      const rpc = fetchImpl.calls.find((c) => c.url.includes('/rpc/self_service_get'));
      assert.equal(rpc.body.p_token, LINK);
      assert.equal(rpc.body.p_session_token, null);
    });
  });
});
