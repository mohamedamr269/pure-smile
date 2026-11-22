// Admin clinic settings API boundary unit tests (issue #68):
// All backend RPC effects are injected; the caller JWT is forwarded with the
// anon key, never a service-role credential. Validates the dedicated
// administrator-audience credential gate, the independent server-side
// administrator-role verdict, strict settings field validation with before/
// after change reporting, and role denials.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import('../../supabase/functions/admin-clinic-api/handler.js');
const ENV = {
  SUPABASE_URL: 'https://test.supabase.co',
  SUPABASE_ANON_KEY: 'anon-test-key',
  ADMIN_API_AUDIENCE: 'admin-audience-credential-68',
};
const JWT = `eyJ${'a'.repeat(70)}.eyJ${'b'.repeat(70)}.${'c'.repeat(40)}`;
const BASE = 'https://edge.invalid/admin-clinic-api/v1/admin/clinic-settings';
const EXCEPTION = 'https://edge.invalid/admin-clinic-api/v1/admin/schedule/dr-admin/exceptions/2026-11-21';
const AUDIENCE_HEADERS = { authorization: `Bearer ${JWT}`, 'x-admin-audience': ENV.ADMIN_API_AUDIENCE };

const settingsRow = {
  name: 'عيادات بيور سمايل لطب الأسنان',
  name_en: 'Pure Smile Dental Clinics',
  tagline: 'ابتسامتك تبدأ من هنا',
  tagline_en: 'Your smile starts here',
  phone: '+20 10 18418390',
  whatsapp: '201018418390',
  email: 'hello@clinicconnect.eg',
  address: 'شارع التسعين، التجمع الخامس، القاهرة الجديدة، مصر',
  address_en: '90th Street, Fifth Settlement, New Cairo, Egypt',
  working_hours: [{ day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' }],
  map_embed_url: 'https://maps.google.com/maps?q=New%20Cairo',
  facebook_url: 'https://www.facebook.com/PureSmileTestv01',
  instagram_url: null,
  twitter_url: null,
  youtube_url: null,
  payment_method_name: null,
  payment_method_account: null,
  payment_instructions_ar: null,
  payment_instructions_en: null,
  is_published: true,
  updated_at: '2026-11-04T09:00:00Z',
  // Internal columns must never cross the boundary.
  created_at: '2026-10-20T09:00:00Z',
  internal_secret: 'must never cross boundary',
};

function setup(respond, env = ENV) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const payload = await respond(calls.at(-1));
    if (payload.networkFailure) throw new Error('ECONNREFUSED');
    return new Response(JSON.stringify(payload.body), { status: payload.status ?? 200 });
  };
  return { handler: makeHandler({ env, fetchImpl }), calls };
}

test('fails closed when the administrator audience credential is not configured', async () => {
  const { handler } = setup(
    () => assert.fail('must not call backend without project config'),
    { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_ANON_KEY: ENV.SUPABASE_ANON_KEY },
  );
  for (const request of [
    new Request(BASE),
    new Request(BASE, { headers: AUDIENCE_HEADERS }),
  ]) {
    const response = await handler(request);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: 'backend_not_configured' } });
  }
});

test('requires a bearer token before any administrator operation', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend without token'));
  const response = await handler(new Request(BASE, {
    headers: { 'x-admin-audience': ENV.ADMIN_API_AUDIENCE },
  }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { code: 'unauthorized' } });
  assert.equal(calls.length, 0);
});

test('denies requests without the dedicated administrator audience credential', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend without audience credential'));
  for (const headers of [
    { authorization: `Bearer ${JWT}` }, // missing header
    { ...AUDIENCE_HEADERS, 'x-admin-audience': 'wrong-credential' }, // wrong value
  ]) {
    const response = await handler(new Request(BASE, { headers }));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: { code: 'invalid_admin_audience' } });
  }
  assert.equal(calls.length, 0);
});

test('patient and receptionist tokens are denied by the server-side role verdict', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  for (const label of ['patient', 'receptionist']) {
    const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
    assert.equal(response.status, 403, label);
    assert.deepEqual(await response.json(), { error: { code: 'forbidden' } });
  }
  // The staff JWT is forwarded with the anon key only; no service-role secret.
  assert.equal(calls[0].headers.authorization, `Bearer ${JWT}`);
  assert.equal(calls[0].headers.apikey, ENV.SUPABASE_ANON_KEY);
  assert.equal(Object.hasOwn(calls[0].headers, 'service-role-key'), false);
  assert.equal(Object.hasOwn(calls[0].headers, 'service_role_key'), false);
});

test('inactive staff is denied by the same server-side role verdict', async () => {
  const { handler } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 403);
});

test('inactive staff suppression happens even when the audience credential matches', async () => {
  // The audience credential is checked in the handler, but the role verdict
  // must remain the denying authority (defense in depth vs credential theft).
  const { handler } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'forbidden');
});

test('administrator can read the allowlisted settings', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, settings: settingsRow } }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.endsWith('/rpc/admin_get_clinic_settings'), true);
  assert.equal(calls[1].url.endsWith('/rpc/admin_get_clinic_payment_settings'), true);
  assert.deepEqual(calls[0].body, {});
  const result = await response.json();
  const settings = result.data.settings;
  assert.equal(settings.name_en, 'Pure Smile Dental Clinics');
  assert.equal(settings.is_published, true);
  assert.equal(settings.payment_method_name, null);
  assert.equal(settings.payment_method_account, null);
  assert.equal(settings.payment_instructions_ar, null);
  assert.equal(settings.payment_instructions_en, null);
  assert.equal(Object.hasOwn(settings, 'created_at'), false);
  assert.equal(Object.hasOwn(settings, 'internal_secret'), false);
});

test('settings read fails closed when the database returns no allowlisted row', async () => {
  const { handler } = setup(() => ({ body: { ok: true, settings: { internal_secret: 'junk' } } }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 503);
});

test('administrator update forwards strictly validated fields and reports before/after', async () => {
  const { handler, calls } = setup(() => ({
    body: {
      ok: true,
      settings: { ...settingsRow, tagline_en: 'New tagline (68)' },
      changes: [
        { field: 'tagline_en', before: 'Your smile starts here', after: 'New tagline (68)' },
      ],
    },
  }));
  const response = await handler(new Request(BASE, {
    method: 'PATCH',
    headers: { ...AUDIENCE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      tagline_en: '  New tagline (68)  ',
      facebook_url: ' https://www.facebook.com/PureSmileTestv01 ',
      map_embed_url: null,
      payment_method_name: ' InstaPay ',
      payment_method_account: ' clinic@example ',
      payment_instructions_ar: ' ادفع العربون ثم أرسل صورة التحويل ',
      payment_instructions_en: ' Pay the deposit and send the transfer receipt ',
      is_published: false,
    }),
  }));
  assert.equal(response.status, 200);
  assert.equal(calls[0].url.endsWith('/rpc/admin_update_clinic_settings_with_payment'), true);
  assert.deepEqual(calls[0].body, {
    p_patch: {
      tagline_en: 'New tagline (68)',
      facebook_url: 'https://www.facebook.com/PureSmileTestv01',
      map_embed_url: null,
      payment_method_name: 'InstaPay',
      payment_method_account: 'clinic@example',
      payment_instructions_ar: 'ادفع العربون ثم أرسل صورة التحويل',
      payment_instructions_en: 'Pay the deposit and send the transfer receipt',
      is_published: false,
    },
  });
  const result = await response.json();
  assert.equal(result.data.settings.tagline_en, 'New tagline (68)');
  assert.deepEqual(result.data.changes, [
    { field: 'tagline_en', before: 'Your smile starts here', after: 'New tagline (68)' },
  ]);
});

test('update rejects unknown fields, empty patches, and out-of-bounds values', async () => {
  const { handler, calls } = setup((call) => ({
    body: call.url.endsWith('/rpc/admin_update_clinic_settings_with_payment')
      ? { ok: true, settings: { ...settingsRow }, changes: [] }
      : assert.fail('must not call backend for invalid input'),
  }));
  const cases = [
    ['{ "tagline_en": "x", "secret_flag": true }', 'unknown_field', 400],
    ['{}', 'empty_update', 400],
    ['{ "name": "" }', 'invalid_name', 422],
    ['{ "name_en": "' + 'x'.repeat(201) + '" }', 'invalid_name', 422],
    ['{ "tagline": "' + 'x'.repeat(501) + '" }', 'invalid_tagline', 422],
    ['{ "phone": "123" }', 'invalid_phone', 422],
    ['{ "email": "not-an-email" }', 'invalid_email', 422],
    ['{ "working_hours": [{ "day": "Sun", "dayEn": "Sun", "time": "9-5", "timeEn": "9-5", "extra": 1 }] }', 'invalid_working_hours', 422],
    ['{ "working_hours": [{ "day": "Sun", "dayEn": "Sun" }] }', 'invalid_working_hours', 422],
    ['{ "map_embed_url": "javascript:alert(1)" }', 'invalid_url', 422],
    ['{ "is_published": "yes" }', 'invalid_is_published', 422],
    ['{ "payment_method_name": "' + 'x'.repeat(101) + '" }', 'invalid_payment_method_name', 422],
    ['{ "payment_method_account": "' + 'x'.repeat(201) + '" }', 'invalid_payment_method_account', 422],
    ['{ "payment_instructions_ar": "' + 'x'.repeat(1001) + '" }', 'invalid_payment_instructions', 422],
    ['{ "payment_instructions_en": 12 }', 'invalid_payment_instructions', 422],
    ['{ "payment_method_name": 12 }', 'invalid_payment_method_name', 422],
    ['{ "payment_method_account": { "x": 1 } }', 'invalid_payment_method_account', 422],
  ];
  for (const [body, code, status] of cases) {
    const response = await handler(new Request(BASE, {
      method: 'PATCH',
      headers: { ...AUDIENCE_HEADERS, 'content-type': 'application/json' },
      body,
    }));
    assert.equal(response.status, status, code);
    assert.deepEqual(await response.json(), { error: { code } });
  }
  assert.equal(calls.length, 0);
});

test('change records are narrowed to allowlisted fields only', async () => {
  const { handler } = setup(() => ({
    body: {
      ok: true,
      settings: settingsRow,
      changes: [
        { field: 'tagline_en', before: 'a', after: 'b' },
        { field: 'internal_secret', before: 'x', after: 'y' },
        { junk: true },
      ],
    },
  }));
  const response = await handler(new Request(BASE, {
    method: 'PATCH',
    headers: { ...AUDIENCE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ tagline_en: 'b' }),
  }));
  const result = await response.json();
  assert.deepEqual(result.data.changes, [{ field: 'tagline_en', before: 'a', after: 'b' }]);
});

test('unknown verdict codes fail closed as backend_unavailable', async () => {
  const { handler } = setup(() => ({ body: { ok: false, code: 'unexpected' } }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'backend_unavailable' } });
});

test('network failure to the database answers 503, never a guessed result', async () => {
  const { handler } = setup(() => ({ networkFailure: true }));
  const response = await handler(new Request(BASE, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'backend_unavailable' } });
});

test('wrong method, unknown route, and bad bodies are refused', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend'));
  const headers = { ...AUDIENCE_HEADERS, 'content-type': 'application/json' };

  assert.equal((await handler(new Request(BASE, { method: 'POST', headers, body: '{}' }))).status, 405);
  assert.equal((await handler(new Request('https://edge.invalid/admin-clinic-api/v1/admin/other'))).status, 404);
  assert.equal((await handler(new Request(BASE, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'text/plain' },
  }))).status, 415);
  assert.equal((await handler(new Request(BASE, {
    method: 'PATCH',
    headers,
    body: '{not json',
  }))).status, 400);
  assert.equal((await handler(new Request(BASE, {
    method: 'PATCH',
    headers,
    body: '["not", "object"]',
  }))).status, 400);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Doctor, service, eligibility & schedule routes (issue #69): the same two
// credential gates cover every new route, and every mutation is forwarded to
// its SECURITY DEFINER RPC with strictly normalized fields.
// ---------------------------------------------------------------------------

const URL_FOR = (suffix) => BASE.replace('clinic-settings', suffix);
const DOCTORS = URL_FOR('doctors');
const SERVICES = URL_FOR('services');
const DOCTOR_SERVICES = URL_FOR('doctor-services');
const WEEKLY = URL_FOR('schedule/dr-admin/weekly-hours');
const EXCEPTIONS = URL_FOR('schedule/dr-admin/exceptions');
const JSON_HEADERS = { ...AUDIENCE_HEADERS, 'content-type': 'application/json' };

test('#69: every new admin route requires the bearer token first, then the audience', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend without credentials'));
  for (const url of [DOCTORS, SERVICES, DOCTOR_SERVICES, WEEKLY, EXCEPTIONS]) {
    const missingToken = await handler(new Request(url, { headers: { 'x-admin-audience': ENV.ADMIN_API_AUDIENCE } }));
    assert.equal(missingToken.status, 401, url);
    assert.equal((await missingToken.json()).error.code, 'unauthorized');

    const wrongAudience = await handler(new Request(url, {
      headers: { authorization: `Bearer ${JWT}`, 'x-admin-audience': 'wrong' },
    }));
    assert.equal(wrongAudience.status, 401, url);
    assert.equal((await wrongAudience.json()).error.code, 'invalid_admin_audience');
  }
  assert.equal(calls.length, 0);
});

test('#69: unknown admin routes are 404 before the credential gates', async () => {
  const { handler, calls } = setup(() => assert.fail('must not reach backend'));
  assert.equal((await handler(new Request('https://edge.invalid/admin-clinic-api/v1/admin/nope'))).status, 404);
  // Known resources with malformed sub-paths answer 404 after the credential
  // gates (same doctrine as the #68 settings route).
  assert.equal((await handler(new Request('https://edge.invalid/admin-clinic-api/v1/admin/schedule/dr-x/nope', {
    headers: AUDIENCE_HEADERS,
  }))).status, 404);
  assert.equal((await handler(new Request('https://edge.invalid/admin-clinic-api/v1/admin/doctors/one/two/three', {
    headers: AUDIENCE_HEADERS,
  }))).status, 404);
  assert.equal(calls.length, 0);
});

test('#69: doctor list answers the allowlisted projection only', async () => {
  const { handler, calls } = setup(() => ({
    body: {
      ok: true,
      doctors: [{
        slug: 'dr-x', name_ar: 'د', name_en: 'D', specialty_ar: 'ت', specialty_en: 'S',
        bio_ar: '', bio_en: '', years_experience: 3, image_url: null, is_active: true,
        created_at: 'must-not-cross', role: 'administrator',
      }],
    },
  }));
  const response = await handler(new Request(DOCTORS, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 200);
  assert.equal(calls[0].url.endsWith('/rpc/admin_list_doctors'), true);
  assert.deepEqual(calls[0].body, {});
  const { data } = await response.json();
  assert.deepEqual(data.map((d) => ({ slug: d.slug, is_active: d.is_active, keys: Object.keys(d).sort() })), [
    {
      slug: 'dr-x',
      is_active: true,
      keys: ['bio_ar', 'bio_en', 'image_url', 'is_active', 'name_ar', 'name_en',
        'specialty_ar', 'specialty_en', 'slug', 'years_experience'].sort(),
    },
  ]);
});

test('#69: doctor create forwards the normalized patch and answers 201', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, doctor: { slug: 'dr-new', name_ar: 'د', is_active: true }, changes: [] },
  }));
  const response = await handler(new Request(DOCTORS, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      slug: 'dr-new',
      name_ar: '  د. جديد  ',
      name_en: 'Dr. New',
      specialty_ar: 'تجميل',
      specialty_en: 'Cosmetic',
    }),
  }));
  assert.equal(response.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/admin_create_doctor'), true);
  assert.deepEqual(calls[0].body, {
    p_patch: {
      slug: 'dr-new',
      name_ar: 'د. جديد',
      name_en: 'Dr. New',
      specialty_ar: 'تجميل',
      specialty_en: 'Cosmetic',
    },
  });
});

test('#69: doctor create rejects unknown fields and malformed values before the backend', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend for invalid input'));
  const cases = [
    [JSON.stringify({ slug: 'dr-x', name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd', extra: 1 }), 'unknown_field', 400],
    [JSON.stringify({ name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd' }), 'invalid_slug', 422],
    [JSON.stringify({ slug: 'Bad Slug', name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd' }), 'invalid_slug', 422],
    [JSON.stringify({ slug: 'dr-x', name_en: 'b', specialty_ar: 'c', specialty_en: 'd' }), 'invalid_name_ar', 422],
    [JSON.stringify({ slug: 'dr-x', name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd', years_experience: -1 }), 'invalid_years_experience', 422],
    [JSON.stringify({ slug: 'dr-x', name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd', image_url: 'javascript:alert(1)' }), 'invalid_image_url', 422],
    [JSON.stringify({ slug: 'dr-x', name_ar: 'a', name_en: 'b', specialty_ar: 'c', specialty_en: 'd', is_active: 'yes' }), 'invalid_is_active', 422],
    [JSON.stringify({}), 'empty_update', 400],
  ];
  for (const [body, code, status] of cases) {
    const response = await handler(new Request(DOCTORS, {
      method: 'POST', headers: JSON_HEADERS, body,
    }));
    assert.equal(response.status, status, code);
    assert.deepEqual(await response.json(), { error: { code } });
  }
  assert.equal(calls.length, 0);
});

test('#69: doctor patch refuses a slug field and forwards path slug + patch', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, doctor: { slug: 'dr-admin', name_ar: 'د', is_active: true }, changes: [] },
  }));
  const slug = await handler(new Request(`${DOCTORS}/dr-admin`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ slug: 'dr-other', bio_en: 'x' }),
  }));
  assert.equal(slug.status, 400);
  assert.deepEqual(await slug.json(), { error: { code: 'unknown_field' } });
  assert.equal(calls.length, 0);

  const good = await handler(new Request(`${DOCTORS}/dr-admin`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ bio_en: '  x  ', years_experience: null }),
  }));
  assert.equal(good.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.endsWith('/rpc/admin_update_doctor'), true);
  assert.deepEqual(calls[0].body, { p_doctor: 'dr-admin', p_patch: { bio_en: 'x', years_experience: null } });
});

test('#69: verdict codes map to exact statuses (forbidden/not_found/duplicate/invalid_*)', async () => {
  const cases = [
    ['forbidden', 403],
    ['not_found', 404],
    ['duplicate', 409],
    ['invalid_slug', 422],
  ];
  for (const [code, status] of cases) {
    const { handler } = setup(() => ({ body: { ok: false, code } }));
    const response = await handler(new Request(`${DOCTORS}/dr-admin`, {
      method: 'PATCH', headers: JSON_HEADERS,
      body: JSON.stringify({ bio_en: 'x' }),
    }));
    assert.equal(response.status, status, code);
    assert.deepEqual(await response.json(), { error: { code } });
  }
});

// An overlapping same-doctor/weekday window is refused by the admin RPC as a
// dedicated verdict (the availability generator emits one row per window, so
// overlap would duplicate slot starts); the handler must map it to 409 —
// never the 503 fail-closed fallback of an unknown code.
test('#69: overlapping_window verdict maps to 409, unknown codes stay fail-closed 503', async () => {
  const { handler } = setup(() => ({
    body: { ok: false, code: 'overlapping_window' },
  }));
  const response = await handler(new Request(WEEKLY, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ weekday: 1, starts_at_local: '10:00', ends_at_local: '12:00' }),
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: { code: 'overlapping_window' } });

  const fallback = setup(() => ({ body: { ok: false, code: 'some_new_db_code' } })).handler;
  const fallbackResponse = await fallback(new Request(WEEKLY, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ weekday: 1, starts_at_local: '10:00', ends_at_local: '12:00' }),
  }));
  assert.equal(fallbackResponse.status, 503);
  assert.deepEqual(await fallbackResponse.json(), { error: { code: 'backend_unavailable' } });
});

test('#69: service create and schedule validators keep duration/buffer/window rules', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend for invalid input'));
  const cases = [
    [SERVICES, 'POST', JSON.stringify({ slug: 's', name_ar: 'a', name_en: 'b', duration_minutes: 0 }), 'invalid_duration', 422],
    [SERVICES, 'POST', JSON.stringify({ slug: 's', name_ar: 'a', name_en: 'b', buffer_minutes: -5 }), 'invalid_buffer', 422],
    [SERVICES, 'POST', JSON.stringify({ slug: 's', name_ar: 'a', name_en: 'b', pain_level: 'extreme' }), 'invalid_pain_level', 422],
    [SERVICES, 'POST', JSON.stringify({ slug: 's', name_ar: 'a', name_en: 'b', icon: '' }), 'invalid_icon', 422],
    [WEEKLY, 'POST', JSON.stringify({ weekday: 7, starts_at_local: '09:00', ends_at_local: '10:00' }), 'invalid_weekday', 422],
    [WEEKLY, 'POST', JSON.stringify({ weekday: 1, starts_at_local: '9:00', ends_at_local: '10:00' }), 'invalid_time', 422],
    [WEEKLY, 'POST', JSON.stringify({ weekday: 1, starts_at_local: '10:00', ends_at_local: '10:00' }), 'invalid_window', 422],
    [EXCEPTIONS + '/2026-02-30', 'PUT', JSON.stringify({ kind: 'closed' }), 'invalid_date', 422],
    [EXCEPTIONS + '/2026-06-01', 'PUT', JSON.stringify({ kind: 'noon' }), 'invalid_kind', 422],
    [EXCEPTIONS + '/2026-06-01', 'PUT', JSON.stringify({ kind: 'closed', starts_at_local: '09:00' }), 'invalid_window', 422],
    [EXCEPTIONS + '/2026-06-01', 'PUT', JSON.stringify({ kind: 'hours', ends_at_local: '12:00' }), 'invalid_time', 422],
  ];
  for (const [url, method, body, code, status] of cases) {
    const response = await handler(new Request(url, { method, headers: JSON_HEADERS, body }));
    const parsed = await response.json();
    assert.equal(response.status, status, `${code} -> ${JSON.stringify(parsed)}`);
    assert.deepEqual(parsed, { error: { code } });
  }
  assert.equal(calls.length, 0);
});

test('#69: valid service/eligibility/schedule writes forward exactly the supported fields', async () => {
  const { handler, calls } = setup(() => ({
    body: {
      ok: true,
      service: { slug: 's-new', name_ar: 'أ', is_active: true, deposit_percentage: null },
      doctor: 'dr-admin',
      eligibility: [],
      weekly_hours: [],
      exception: { id: crypto.randomUUID(), exception_date: '2026-06-01', kind: 'closed' },
      preview_id: crypto.randomUUID(),
      expires_at: '2026-06-01T10:15:00Z',
      affected: [],
      affected_count: 0,
    },
  }));

  const service = await handler(new Request(SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ slug: 's-new', name_ar: 'أ', name_en: 'Service', duration_minutes: 45, buffer_minutes: 0 }),
  }));
  assert.equal(service.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/admin_create_service_with_deposit'), true);
  assert.deepEqual(calls[0].body, {
    p_patch: { slug: 's-new', name_ar: 'أ', name_en: 'Service', duration_minutes: 45, buffer_minutes: 0 },
  });

  await handler(new Request(DOCTOR_SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ doctor: 'dr-admin', service: 's-new' }),
  }));
  assert.equal(calls[1].url.endsWith('/rpc/admin_add_doctor_service'), true);
  assert.deepEqual(calls[1].body, { p_doctor: 'dr-admin', p_service: 's-new' });

  await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-new`, { method: 'DELETE', headers: AUDIENCE_HEADERS }));
  assert.equal(calls[2].url.endsWith('/rpc/admin_delete_doctor_service'), true);
  assert.deepEqual(calls[2].body, { p_doctor: 'dr-admin', p_service: 's-new' });

  await handler(new Request(WEEKLY, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ weekday: 0, starts_at_local: '09:00', ends_at_local: '17:00' }),
  }));
  assert.equal(calls[3].url.endsWith('/rpc/admin_add_weekly_hours'), true);
  assert.deepEqual(calls[3].body, {
    p_doctor: 'dr-admin',
    p_patch: { weekday: 0, starts_at_local: '09:00', ends_at_local: '17:00' },
  });

  await handler(new Request(EXCEPTIONS + '/2026-06-01', {
    method: 'PUT', headers: JSON_HEADERS,
    body: JSON.stringify({ kind: 'closed', reason_en: 'Leave' }),
  }));
  assert.equal(calls[4].url.endsWith('/rpc/admin_prepare_schedule_exception'), true);
  assert.deepEqual(calls[4].body, {
    p_doctor: 'dr-admin', p_date: '2026-06-01',
    p_patch: { kind: 'closed', reason_en: 'Leave' },
  });

  const previewId = crypto.randomUUID();
  await handler(new Request(EXCEPTIONS + '/2026-06-01/confirm', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ preview_id: previewId }),
  }));
  assert.equal(calls[5].url.endsWith('/rpc/admin_confirm_schedule_exception'), true);
  assert.deepEqual(calls[5].body, {
    p_doctor: 'dr-admin', p_date: '2026-06-01', p_preview_id: previewId,
  });

  await handler(new Request(EXCEPTIONS + '/2026-06-01', { method: 'DELETE', headers: AUDIENCE_HEADERS }));
  assert.equal(calls[6].url.endsWith('/rpc/admin_delete_schedule_exception'), true);
  assert.deepEqual(calls[6].body, { p_doctor: 'dr-admin', p_date: '2026-06-01' });
});

test('#69: eligibility list requires a doctor query; unknown query fields are refused', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, eligibility: [] },
  }));
  const none = await handler(new Request(DOCTOR_SERVICES, { headers: AUDIENCE_HEADERS }));
  assert.equal(none.status, 400);
  assert.deepEqual(await none.json(), { error: { code: 'invalid_input' } });

  const extra = await handler(new Request(`${DOCTOR_SERVICES}?doctor=dr-x&admin=1`, { headers: AUDIENCE_HEADERS }));
  assert.equal(extra.status, 400);
  assert.deepEqual(await extra.json(), { error: { code: 'unknown_query_parameter' } });

  const okHandler = await handler(new Request(`${DOCTOR_SERVICES}?doctor=dr-admin`, { headers: AUDIENCE_HEADERS }));
  assert.equal(okHandler.status, 200);
  assert.equal(calls[0].url.endsWith('/rpc/admin_list_doctor_services'), true);
  assert.deepEqual(calls[0].body, { p_doctor: 'dr-admin' });
});

test('#69: weekly-hours delete needs a uuid-shaped id; wrong verbs are 405', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true } }));
  assert.equal((await handler(new Request(`${WEEKLY}/not-a-uuid`, {
    method: 'DELETE', headers: AUDIENCE_HEADERS,
  }))).status, 422);

  for (const [url, method, hasBody] of [
    [DOCTORS, 'PUT'],
    [DOCTORS, 'DELETE'],
    [`${SERVICES}/s-x`, 'DELETE'],
    [WEEKLY, 'PUT'],
    [EXCEPTIONS, 'PUT'],
  ]) {
    const response = await handler(new Request(url, {
      method,
      headers: hasBody === undefined ? AUDIENCE_HEADERS : JSON_HEADERS,
      body: hasBody === undefined ? undefined : JSON.stringify({ kind: 'closed' }),
    }));
    assert.equal(response.status, 405, `${method} ${url}`);
  }
  assert.equal(calls.length, 0);
});

test('#69: malformed list snapshots fail closed', async () => {
  const { handler } = setup(() => ({ body: { ok: true, doctors: 'junk' } }));
  const response = await handler(new Request(DOCTORS, { headers: AUDIENCE_HEADERS }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'backend_unavailable' } });
});

test('#210: schedule exception PUT prepares a scoped preview without applying it', async () => {
  const affected = [{
    id: '9f719ea3-78c8-4cbc-badd-8c23d361f3dc', booking_reference: 'ABCD2345',
    status: 'confirmed', full_name: 'Example Patient', starts_at: '2026-11-21T09:00:00Z',
    ends_at: '2026-11-21T10:00:00Z', services: [{ service: 'cleaning', duration_minutes: 45, buffer_minutes: 15 }],
  }];
  const { handler, calls } = setup(() => ({ body: {
    ok: true, preview_id: '4f2d7f46-bb8b-4b4e-9a91-f42cf3be727a',
    expires_at: '2026-11-21T09:15:00Z', affected,
  } }));
  const response = await handler(new Request(EXCEPTION, {
    method: 'PUT', headers: JSON_HEADERS,
    body: JSON.stringify({ kind: 'hours', starts_at_local: '10:00', ends_at_local: '14:00' }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0].body, {
    p_doctor: 'dr-admin', p_date: '2026-11-21',
    p_patch: { kind: 'hours', starts_at_local: '10:00', ends_at_local: '14:00' },
  });
  const body = await response.json();
  assert.equal(body.data.affected[0].booking_reference, 'ABCD2345');
  assert.equal(body.data.preview.id, '4f2d7f46-bb8b-4b4e-9a91-f42cf3be727a');
  assert.equal(Object.hasOwn(body.data.affected[0], 'phone'), false);
});

test('#210: confirmation maps stale snapshots to 409 and requires a preview id only', async () => {
  const { handler, calls } = setup(() => ({ body: {
    ok: false, code: 'stale_preview', preview_id: '8a32356c-273a-4ec2-a887-479c4c5cf231',
    expires_at: '2026-11-21T09:15:00Z', affected: [],
  } }));
  const request = (body) => new Request(`${EXCEPTION}/confirm`, {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body),
  });
  const refused = await handler(request({ preview_id: '4f2d7f46-bb8b-4b4e-9a91-f42cf3be727a', status: 'confirmed' }));
  assert.equal(refused.status, 400, 'unknown confirmation fields are refused before the RPC');
  assert.equal(calls.length, 0);

  const stale = await handler(request({ preview_id: '4f2d7f46-bb8b-4b4e-9a91-f42cf3be727a' }));
  assert.equal(stale.status, 409);
  assert.deepEqual(calls[0].body, {
    p_doctor: 'dr-admin', p_date: '2026-11-21', p_preview_id: '4f2d7f46-bb8b-4b4e-9a91-f42cf3be727a',
  });
  assert.equal((await stale.json()).data.preview.id, '8a32356c-273a-4ec2-a887-479c4c5cf231');
});

// --- issue #85: doctor-specific service pricing -----------------------------

test('#85: service create/update accept price_egp and refuse bad shapes', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, service: { slug: 's-pricey', name_ar: 'أ', is_active: true, price_egp: 350, deposit_percentage: null }, changes: [] },
  }));

  const created = await handler(new Request(SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ slug: 's-pricey', name_ar: 'أ', name_en: 'S', price_egp: 350 }),
  }));
  assert.equal(created.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/admin_create_service_with_deposit'), true);
  assert.deepEqual(calls[0].body, {
    p_patch: { slug: 's-pricey', name_ar: 'أ', name_en: 'S', price_egp: 350 },
  });

  const patched = await handler(new Request(`${SERVICES}/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ price_egp: null }),
  }));
  assert.equal(patched.status, 200);
  assert.equal(calls[1].url.endsWith('/rpc/admin_update_service_with_deposit'), true);
  assert.deepEqual(calls[1].body, { p_service: 's-pricey', p_patch: { price_egp: null } });

  for (const bad of [-1, '350', {}]) {
    const refused = await handler(new Request(`${SERVICES}/s-pricey`, {
      method: 'PATCH', headers: JSON_HEADERS,
      body: JSON.stringify({ price_egp: bad }),
    }));
    assert.equal(refused.status, 422, `bad price ${bad}`);
    assert.deepEqual(await refused.json(), { error: { code: 'invalid_price' } });
  }
  assert.equal(calls.length, 2, 'nothing invalid may reach the backend');
});

test('#218: service deposit percentage accepts 0..100, explicit null, and rejects invalid values', async () => {
  const { handler, calls } = setup((call) => ({
    body: {
      ok: true,
      service: { slug: 's-pricey', name_ar: 'أ', is_active: true, price_egp: 350, deposit_percentage: call.body.p_patch.deposit_percentage },
      changes: [],
    },
  }));

  for (const deposit_percentage of [0, 50, 100, 12.5, 1.15, null]) {
    const response = await handler(new Request(`${SERVICES}/s-pricey`, {
      method: 'PATCH', headers: JSON_HEADERS,
      body: JSON.stringify({ deposit_percentage }),
    }));
    assert.equal(response.status, 200);
    assert.equal(calls.at(-1).url.endsWith('/rpc/admin_update_service_with_deposit'), true);
    assert.deepEqual(calls.at(-1).body, {
      p_service: 's-pricey', p_patch: { deposit_percentage },
    });
    assert.equal((await response.json()).data.service.deposit_percentage, deposit_percentage);
  }

  for (const deposit_percentage of [-0.01, 100.01, 12.345, '50', {}, true]) {
    const response = await handler(new Request(`${SERVICES}/s-pricey`, {
      method: 'PATCH', headers: JSON_HEADERS,
      body: JSON.stringify({ deposit_percentage }),
    }));
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: { code: 'invalid_deposit_percentage' } });
  }
  assert.equal(calls.length, 6, 'invalid values never reach the database');
});

test('#85: eligibility create accepts an optional price override; listing surfaces price metadata', async () => {
  const { handler, calls } = setup((call) => ({
    body: call.url.includes('admin_list_doctor_services')
      ? { ok: true, eligibility: [] }
      : { ok: true },
  }));

  const withPrice = await handler(new Request(DOCTOR_SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ doctor: 'dr-admin', service: 's-pricey', price_egp: 450 }),
  }));
  assert.equal(withPrice.status, 201);
  assert.deepEqual(calls[0].body, { p_doctor: 'dr-admin', p_service: 's-pricey', p_price_egp: 450 });

  const plain = await handler(new Request(DOCTOR_SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ doctor: 'dr-admin', service: 's-other' }),
  }));
  assert.equal(plain.status, 201);
  assert.deepEqual(calls[1].body, { p_doctor: 'dr-admin', p_service: 's-other' });

  const badPrice = await handler(new Request(DOCTOR_SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ doctor: 'dr-admin', service: 's-other', price_egp: -2 }),
  }));
  assert.equal(badPrice.status, 422);
  assert.deepEqual(await badPrice.json(), { error: { code: 'invalid_price' } });

  const unknownField = await handler(new Request(DOCTOR_SERVICES, {
    method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ doctor: 'dr-admin', service: 's-other', duration_minutes: 30 }),
  }));
  assert.equal(unknownField.status, 400);
  assert.deepEqual(await unknownField.json(), { error: { code: 'invalid_body' } });

  const listed = await handler(new Request(`${DOCTOR_SERVICES}?doctor=dr-admin`, { headers: AUDIENCE_HEADERS }));
  assert.equal(listed.status, 200);
  assert.equal(calls.length, 3, 'refusals stay at the boundary');
});

test('#85: PATCH /doctor-services/{doctor}/{service} sets or clears one override', async () => {
  const row = {
    service_slug: 's-pricey', service_name_ar: 'أسنان', service_name_en: 'Teeth',
    service_is_active: true, service_price_egp: 300, override_price_egp: 450,
    price_egp: 450, price_source: 'override',
  };
  const { handler, calls } = setup(() => ({
    body: { ok: true, row, changes: [{ field: 'override_price_egp', before: null, after: 450 }] },
  }));

  const patched = await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ price_egp: 450 }),
  }));
  assert.equal(patched.status, 200);
  assert.deepEqual(calls[0].body, {
    p_doctor: 'dr-admin', p_service: 's-pricey', p_patch: { price_egp: 450 },
  });
  const parsed = await patched.json();
  assert.equal(parsed.data.row.price_egp, 450);
  assert.deepEqual(parsed.data.changes, [{ field: 'override_price_egp', before: null, after: 450 }]);

  // Clearing (inherit) and refusal paths.
  await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ price_egp: null }),
  }));
  assert.deepEqual(calls[1].body.p_patch, { price_egp: null });

  const empty = await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({}),
  }));
  assert.equal(empty.status, 400);
  assert.deepEqual(await empty.json(), { error: { code: 'unknown_field' } });

  const bad = await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ price_egp: 'x' }),
  }));
  assert.equal(bad.status, 422);
  assert.deepEqual(await bad.json(), { error: { code: 'invalid_price' } });

  const extra = await handler(new Request(`${DOCTOR_SERVICES}/dr-admin/s-pricey`, {
    method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ price_egp: 1, duration_minutes: 30 }),
  }));
  assert.equal(extra.status, 400);
  assert.deepEqual(await extra.json(), { error: { code: 'unknown_field' } });
  assert.equal(calls.length, 2, 'nothing invalid may reach the backend');
});
