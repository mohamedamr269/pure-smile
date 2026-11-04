// API-boundary integration tests for the administrator clinic-settings
// Edge Function (issue #68).
//
// They exercise the DEPLOYED HTTP surface of `admin-clinic-api` (GET/PATCH
// /functions/v1/admin-clinic-api/v1/admin/clinic-settings) against an
// ISOLATED local Supabase stack with real Postgres: the SECURITY DEFINER
// role re-verification, the strict field allowlist, the append-only
// clinic_settings_audit trail, and the public discovery seam that the
// published settings feed.
//
// The boundary requires TWO credentials, exactly like production:
//   1. Supabase access tokens (provisioned here for an active administrator,
//      a receptionist, a patient, and an INACTIVE administrator).
//   2. The dedicated administrator-audience credential from issue #63,
//      configured as the `ADMIN_API_AUDIENCE` Edge Function secret on the
//      stack under test and supplied here via SUPABASE_TEST_ADMIN_API_AUDIENCE.
//
// STATE-PRESERVATION CONTRACT (same pattern as the other suites): the
// singleton `clinic_info` row is SNAPSHOTTED before and restored after;
// audit rows created by this run are deleted in `after()`; the users this
// suite provisions are removed entirely. Nothing else is touched.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL                 - e.g. http://127.0.0.1:54321
//   SUPABASE_TEST_SERVICE_KEY         - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY            - that stack's anon key
//   SUPABASE_TEST_ADMIN_API_AUDIENCE  - the stack's ADMIN_API_AUDIENCE secret
//
// If not configured, every test is SKIPPED plus one explicit unavailability
// failure at the end, mirroring the other suites' honest-reporting contract.
// The Supabase API URL must be loopback; a hosted project is never driven.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const ADMIN_AUDIENCE = process.env.SUPABASE_TEST_ADMIN_API_AUDIENCE;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-pass-68';

const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
// Guard: this suite only drives the ISOLATED local stack, never a hosted one.
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY && ADMIN_AUDIENCE) && loopback;

const describeHelper = tested ? describe : describe.skip;

const RUN_TAG = crypto.randomBytes(6).toString('hex');
const FUNCTION_BASE = `${URL}/functions/v1/admin-clinic-api/v1/admin/clinic-settings`;
const PUBLIC_CLINIC = `${URL}/functions/v1/public-clinic-api/v1/clinic`;

// Exactly the fields the settings read/update responses may contain
// (the handler allowlist; everything else must never leak).
const SETTINGS_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'working_hours', 'map_embed_url',
  'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
  'is_published', 'updated_at',
];

const GENERIC_PATCH = {
  // Chosen to differ from any pre-existing settings so the change list is
  // non-empty on every stack; is_published=true lets the public seam assert.
  tagline: `Admin API test ${RUN_TAG}`,
  tagline_en: `Admin API test ${RUN_TAG}`,
  whatsapp: `+2012${RUN_TAG.slice(0, 6)}`,
  working_hours: [
    { day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' },
  ],
  is_published: true,
};

/** HTTP call against the deployed admin function with the exact credential
 *  header set production callers must present (or deliberately not). */
const apiCall = async (pathSuffix = '', {
  method = 'GET',
  body,
  token = undefined, // defaults to the active administrator token
  audience = ADMIN_AUDIENCE,
} = {}) => {
  const headers = {
    apikey: ANON_KEY,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(audience !== null ? { 'x-admin-audience': audience } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const response = await globalThis.fetch(`${FUNCTION_BASE}${pathSuffix}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { __raw: text }; }
  return { status: response.status, headers: response.headers, body: parsed };
};

/** GET against the deployed public discovery seam (anonymous, Bearer anon). */
const publicClinicGet = async () => {
  const response = await globalThis.fetch(PUBLIC_CLINIC, {
    headers: { authorization: `Bearer ${ANON_KEY}` },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { __raw: text }; }
  return { status: response.status, body };
};

let service; // service-role client: snapshot/restore + cleanup only

// Provisioned users / handed tokens.
let adminToken;
let receptionistToken;
let patientToken;
let inactiveAdminToken;
const createdUserIds = [];
const adminUserIds = []; // active admins whose audit rows this run may create

// Exact pre-suite state of the singleton settings row.
let settingsSnapshot = null;
const suiteStartedAt = new Date().toISOString();

const snapshotSettings = async () => {
  const row = await service.from('clinic_info').select('*').eq('id', 1).maybeSingle();
  assert.ifError(row.error);
  return row.data;
};

const restoreSettings = async () => {
  if (!settingsSnapshot || !service) return;
  const restored = await service.from('clinic_info').update({
    name: settingsSnapshot.name,
    name_en: settingsSnapshot.name_en,
    tagline: settingsSnapshot.tagline,
    tagline_en: settingsSnapshot.tagline_en,
    phone: settingsSnapshot.phone,
    whatsapp: settingsSnapshot.whatsapp,
    email: settingsSnapshot.email,
    address: settingsSnapshot.address,
    address_en: settingsSnapshot.address_en,
    working_hours: settingsSnapshot.working_hours,
    map_embed_url: settingsSnapshot.map_embed_url,
    facebook_url: settingsSnapshot.facebook_url,
    instagram_url: settingsSnapshot.instagram_url,
    twitter_url: settingsSnapshot.twitter_url,
    youtube_url: settingsSnapshot.youtube_url,
    is_published: settingsSnapshot.is_published,
    updated_at: settingsSnapshot.updated_at,
  }).eq('id', 1);
  assert.ifError(restored.error);
};

const cleanupAudit = async () => {
  const removed = await service.from('clinic_settings_audit').delete()
    .gt('created_at', suiteStartedAt);
  assert.ifError(removed.error);
};

const provisionStaff = async ({ role, isActive }) => {
  const email = `${role}-${isActive ? 'active' : 'inactive'}-${RUN_TAG}@clinic-test.local`;
  const { data: user, error } = await service.auth.admin.createUser({
    email,
    password: STAFF_PASSWORD,
    email_confirm: true,
  });
  assert.ifError(error);
  createdUserIds.push(user.user.id);

  const { error: staffErr } = await service.from('staff_members').insert({
    user_id: user.user.id,
    display_name: `Test ${role}`,
    role,
    is_active: isActive,
  });
  assert.ifError(staffErr);

  const client = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
  const { data: session } = await client.auth.signInWithPassword({
    email,
    password: STAFF_PASSWORD,
  });
  return { userId: user.user.id, token: session.session.access_token };
};

describeHelper('administrator clinic settings API (issue #68) on isolated Supabase', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    settingsSnapshot = await snapshotSettings();

    const admin = await provisionStaff({ role: 'administrator', isActive: true });
    adminToken = admin.token;
    adminUserIds.push(admin.userId);

    const receptionist = await provisionStaff({ role: 'receptionist', isActive: true });
    receptionistToken = receptionist.token;

    const inactiveAdmin = await provisionStaff({ role: 'administrator', isActive: false });
    inactiveAdminToken = inactiveAdmin.token;

    // Plain patient: a real user account with NO staff row.
    const patientEmail = `patient-${RUN_TAG}@clinic-test.local`;
    const { data: pUser, error: pErr } = await service.auth.admin.createUser({
      email: patientEmail,
      password: STAFF_PASSWORD,
      email_confirm: true,
    });
    assert.ifError(pErr);
    createdUserIds.push(pUser.user.id);
    const patientClient = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const { data: pSession } = await patientClient.auth.signInWithPassword({
      email: patientEmail,
      password: STAFF_PASSWORD,
    });
    patientToken = pSession.session.access_token;
  });

  after(async () => {
    if (!service) return;
    for (const uid of createdUserIds) {
      await service.from('staff_members').delete().eq('user_id', uid);
      await service.auth.admin.deleteUser(uid);
    }
    await cleanupAudit();
    await restoreSettings();
  });

  test('function has the audience secret configured on the stack under test', async () => {
    const res = await apiCall();
    assert.notEqual(
      res.status, 503,
      `expected a credential verdict, got ${JSON.stringify(res.body)} — the stack `
      + 'must set ADMIN_API_AUDIENCE (`supabase secrets set ADMIN_API_AUDIENCE=...`) '
      + 'and match SUPABASE_TEST_ADMIN_API_AUDIENCE',
    );
  });

  test('administrator can read exactly the allowlisted settings fields', async () => {
    const res = await apiCall();
    assert.equal(res.status, 200);
    const settings = res.body.data.settings;
    assert.ok(settings && typeof settings === 'object');
    assert.deepEqual(Object.keys(settings).sort(), [...SETTINGS_FIELDS].sort());
    // Nothing credential-shaped ever crosses the boundary.
    assert.ok(!JSON.stringify(res.body).match(/token|secret|audience/i));
  });

  test('missing audience header is refused with 401 invalid_admin_audience', async () => {
    const res = await apiCall({ audience: null });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'invalid_admin_audience');
  });

  test('wrong audience value is refused with 401 invalid_admin_audience', async () => {
    const res = await apiCall({ audience: `wrong-${RUN_TAG}` });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'invalid_admin_audience');
  });

  test('missing bearer token is refused even with the correct audience', async () => {
    const res = await apiCall({ token: null });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'unauthorized');
  });

  test('patient token with the audience is forbidden by the RPC verdict', async () => {
    const res = await apiCall({ token: patientToken });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'forbidden');
  });

  test('receptionist token with the audience is forbidden by the RPC verdict', async () => {
    const res = await apiCall({ token: receptionistToken });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'forbidden');
  });

  test('inactive administrator is forbidden on GET, PATCH, and direct RPC', async () => {
    const read = await apiCall({ token: inactiveAdminToken });
    assert.equal(read.status, 403);
    assert.equal(read.body.error.code, 'forbidden');

    const write = await apiCall({ token: inactiveAdminToken, method: 'PATCH', body: GENERIC_PATCH });
    assert.equal(write.status, 403);
    assert.equal(write.body.error.code, 'forbidden');

    // Defense in depth: the SECURITY DEFINER RPC itself denies the inactive
    // staff identity when called directly through PostgREST.
    const client = createClient(URL, ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { authorization: `Bearer ${inactiveAdminToken}` } },
    });
    const { data, error } = await client.rpc('admin_get_clinic_settings');
    if (error) {
      assert.ok(error.code === '42501' || error.code === 'P0001' || error.message.includes('forbidden'));
    } else {
      assert.equal(data?.ok, false);
      assert.equal(data?.code, 'forbidden');
    }
  });

  test('administrator PATCH applies the allowlisted fields with before/after changes', async () => {
    const res = await apiCall({ method: 'PATCH', body: GENERIC_PATCH });
    assert.equal(res.status, 200);

    const { settings, changes } = res.body.data;
    assert.ok(settings && typeof settings === 'object');
    assert.ok(Object.keys(settings).every((k) => SETTINGS_FIELDS.includes(k)));
    assert.equal(settings.tagline, GENERIC_PATCH.tagline);
    assert.equal(settings.whatsapp, GENERIC_PATCH.whatsapp);
    assert.equal(settings.is_published, true);
    assert.ok(Array.isArray(changes) && changes.length > 0);
    for (const change of changes) {
      assert.ok(Object.hasOwn(change, 'field') && Object.hasOwn(change, 'before') && Object.hasOwn(change, 'after'));
      assert.ok(Object.keys(GENERIC_PATCH).includes(change.field));
      assert.notEqual(JSON.stringify(change.before), JSON.stringify(change.after));
    }

    // Audit: the acting administrator and the change list are recorded.
    const audit = await service.from('clinic_settings_audit').select('*')
      .in('actor_user_id', adminUserIds).order('created_at', { ascending: false }).limit(1);
    assert.ifError(audit.error);
    const row = audit.data?.[0];
    assert.ok(row, 'expected an audit row for the acting administrator');
    assert.equal(row.action, 'update');
    assert.ok((row.changes ?? []).some((c) => c.field === 'tagline'));

    // The published settings reach the anonymous public seam.
    const pub = await publicClinicGet();
    assert.equal(pub.status, 200);
    assert.equal(pub.body.data.tagline, GENERIC_PATCH.tagline);
  });

  test('PATCH with unchanged values returns 200 with no changes and no new audit row', async () => {
    const before = await service.from('clinic_settings_audit').select('id')
      .in('actor_user_id', adminUserIds);
    assert.ifError(before.error);

    const res = await apiCall({ method: 'PATCH', body: GENERIC_PATCH });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.changes, []);

    const after = await service.from('clinic_settings_audit').select('id')
      .in('actor_user_id', adminUserIds);
    assert.ifError(after.error);
    assert.equal(after.data.length, before.data.length);
  });

  test('invalid patches: unknown field and empty update are 400', async () => {
    const unknown = await apiCall({
      method: 'PATCH',
      body: { ...GENERIC_PATCH, injected_column: 'x' },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error.code, 'unknown_field');

    const empty = await apiCall({ method: 'PATCH', body: {} });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error.code, 'empty_update');
  });

  test('invalid patches: non-object JSON body is 400 invalid_body', async () => {
    const response = await globalThis.fetch(FUNCTION_BASE, {
      method: 'PATCH',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${adminToken}`,
        'x-admin-audience': ADMIN_AUDIENCE,
        'content-type': 'application/json',
      },
      body: '"just a string"',
    });
    const parsed = await response.json().catch(() => null);
    assert.equal(response.status, 400);
    assert.equal(parsed?.error?.code, 'invalid_body');
  });

  test('invalid patches: field-level verdicts are 422 with a specific code', async () => {
    const cases = [
      [{ name: '   ' }, 'invalid_name'],
      [{ phone: '12' }, 'invalid_phone'],
      [{ email: 'definitely-not-an-email' }, 'invalid_email'],
      [{ working_hours: [{ day: 'السبت', dayEn: 'Saturday', time: '9-5' }] }, 'invalid_working_hours'],
      [{ facebook_url: 'ftp://not-a-web-url' }, 'invalid_url'],
      [{ map_embed_url: 'maps dot google dot com' }, 'invalid_url'],
      [{ is_published: 'yes' }, 'invalid_is_published'],
    ];
    for (const [patch, expectedCode] of cases) {
      const res = await apiCall({ method: 'PATCH', body: patch });
      assert.equal(res.status, 422, `expected 422 for ${JSON.stringify(patch)}, got ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, expectedCode);
    }
  });

  test('wrong verb is 405 and unknown route is 404, both after the credential gates', async () => {
    const put = await apiCall({ method: 'PUT', body: GENERIC_PATCH });
    assert.equal(put.status, 405);
    assert.equal(put.body.error.code, 'method_not_allowed');

    const unknown = await apiCall('/nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'not_found');
  });

  test('direct RPC: receptionist and patient are denied the administrator RPCs', async () => {
    for (const [label, token] of [['receptionist', receptionistToken], ['patient', patientToken]]) {
      const client = createClient(URL, ANON_KEY, {
        auth: { persistSession: false },
        global: { headers: { authorization: `Bearer ${token}` } },
      });
      const { data, error } = await client.rpc('admin_get_clinic_settings');
      if (error) {
        assert.ok(error.code === '42501' || error.code === 'P0001' || error.message.includes('forbidden'), label);
      } else {
        assert.equal(data?.ok, false, label);
        assert.equal(data?.code, 'forbidden', label);
      }
    }
  });
});

if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass)', () => {
    const allSet = [URL, SERVICE_KEY, ANON_KEY, ADMIN_AUDIENCE]
      .every((value) => Boolean(value));
    const reason = !allSet
      ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY '
        + '/ SUPABASE_TEST_ADMIN_API_AUDIENCE are not set'
      : `SUPABASE_TEST_URL '${URL}' is not loopback; a hosted project must never be driven`;
    throw new Error(`Integration environment unavailable: ${reason}.`);
  });
}
