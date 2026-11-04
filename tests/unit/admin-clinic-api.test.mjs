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
const AUDIENCE_HEADERS = { authorization: `Bearer ${JWT}`, 'x-admin-audience': ENV.ADMIN_API_AUDIENCE };

const settingsRow = {
  name: 'عيادات بيور سمايل لطب الأسنان',
  name_en: 'Pure Smile Dental Clinics',
  tagline: 'ابتسامتك تبدأ من هنا',
  tagline_en: 'Your smile starts here',
  phone: '01558629998',
  whatsapp: '201558629998',
  email: 'hello@clinicconnect.eg',
  address: 'شارع التسعين، التجمع الخامس، القاهرة الجديدة، مصر',
  address_en: '90th Street, Fifth Settlement, New Cairo, Egypt',
  working_hours: [{ day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' }],
  map_embed_url: 'https://maps.google.com/maps?q=New%20Cairo',
  facebook_url: 'https://www.facebook.com/PureSmileTestv01',
  instagram_url: null,
  twitter_url: null,
  youtube_url: null,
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
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.endsWith('/rpc/admin_get_clinic_settings'), true);
  assert.deepEqual(calls[0].body, {});
  const result = await response.json();
  const settings = result.data.settings;
  assert.equal(settings.name_en, 'Pure Smile Dental Clinics');
  assert.equal(settings.is_published, true);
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
      is_published: false,
    }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0].body, {
    p_patch: {
      tagline_en: 'New tagline (68)',
      facebook_url: 'https://www.facebook.com/PureSmileTestv01',
      map_embed_url: null,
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
  const { handler, calls } = setup(() => assert.fail('must not call backend for invalid input'));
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
