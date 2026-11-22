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
// If not configured, this test file fails at load time. It never reports the
// integration coverage as skipped or passed. The Supabase API URL must be
// loopback; a hosted project is never driven.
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

if (!tested) {
  const allSet = [URL, SERVICE_KEY, ANON_KEY, ADMIN_AUDIENCE]
    .every((value) => Boolean(value));
  const reason = !allSet
    ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY '
      + '/ SUPABASE_TEST_ADMIN_API_AUDIENCE are not set'
    : `SUPABASE_TEST_URL '${URL}' is not loopback; a hosted project must never be driven`;
  throw new Error(`Integration environment unavailable: ${reason}.`);
}

const RUN_TAG = crypto.randomBytes(6).toString('hex');
// Keep generated contacts numeric: the booking API validates phone numbers,
// while RUN_TAG itself is hexadecimal and may contain a-f.
const PHONE_TAG = [...RUN_TAG]
  .map((character) => String(Number.parseInt(character, 16) % 10))
  .join('');
const FUNCTION_BASE = `${URL}/functions/v1/admin-clinic-api/v1/admin/clinic-settings`;
const ADMIN_API_BASE = `${URL}/functions/v1/admin-clinic-api/v1/admin`;
const PUBLIC_CLINIC = `${URL}/functions/v1/public-clinic-api/v1/clinic`;
const PUBLIC_DOCTORS = `${URL}/functions/v1/public-clinic-api/v1/doctors`;
const PUBLIC_SERVICES = `${URL}/functions/v1/public-clinic-api/v1/services`;
const PUBLIC_AVAILABILITY = `${URL}/functions/v1/public-clinic-api/v1/availability`;

// Exactly the fields the settings read/update responses may contain
// (the handler allowlist; everything else must never leak).
const SETTINGS_FIELDS = [
  'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
  'address', 'address_en', 'working_hours', 'map_embed_url',
  'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
  'payment_method_name', 'payment_method_account', 'payment_instructions_ar', 'payment_instructions_en',
  'is_published', 'updated_at',
];

const GENERIC_PATCH = {
  // Chosen to differ from any pre-existing settings so the change list is
  // non-empty on every stack; is_published=true lets the public seam assert.
  tagline: `Admin API test ${RUN_TAG}`,
  tagline_en: `Admin API test ${RUN_TAG}`,
  whatsapp: `+2012${PHONE_TAG.slice(0, 6)}`,
  working_hours: [
    { day: 'السبت – الخميس', dayEn: 'Saturday – Thursday', time: '10:00 ص – 10:00 م', timeEn: '10:00 AM – 10:00 PM' },
  ],
  is_published: true,
  payment_method_name: `Test payment ${RUN_TAG}`,
  payment_method_account: `TEST-${RUN_TAG}`,
  payment_instructions_ar: `تعليمات اختبار ${RUN_TAG}`,
  payment_instructions_en: `Test instructions ${RUN_TAG}`,
};

/** HTTP call against the deployed admin function with the exact credential
 *  header set production callers must present (or deliberately not). */
const apiCall = async (pathSuffix = '', options = {}) => {
  // Existing settings tests pass options as the first argument; accept that
  // shorthand while keeping path-specific calls available for compatibility.
  if (typeof pathSuffix === 'object' && pathSuffix !== null) {
    options = pathSuffix;
    pathSuffix = '';
  }
  const {
    method = 'GET',
    body,
    token = undefined, // defaults to the active administrator token
    audience = ADMIN_AUDIENCE,
  } = options;
  const effectiveToken = token === undefined ? adminToken : token;
  const headers = {
    apikey: ANON_KEY,
    ...(effectiveToken ? { authorization: `Bearer ${effectiveToken}` } : {}),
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

/** GET against any public discovery/availability route (anonymous, Bearer anon). */
const publicApiGet = async (fullUrl) => {
  const response = await globalThis.fetch(fullUrl, {
    headers: { authorization: `Bearer ${ANON_KEY}` },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { __raw: text }; }
  return { status: response.status, body };
};

/** HTTP call against the deployed admin function's #69 routes with the exact
 *  credential header set production callers must present (or deliberately not). */
const adminCall = async (pathSuffix, {
  method = 'GET',
  body,
  token, // undefined: defaults to the active administrator token; null: omitted
  audience = ADMIN_AUDIENCE,
} = {}) => {
  const effectiveToken = token === undefined ? adminToken : token;
  const headers = {
    apikey: ANON_KEY,
    ...(effectiveToken ? { authorization: `Bearer ${effectiveToken}` } : {}),
    ...(audience !== null ? { 'x-admin-audience': audience } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const response = await globalThis.fetch(`${ADMIN_API_BASE}${pathSuffix}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { __raw: text }; }
  return { status: response.status, headers: response.headers, body: parsed };
};

/** Cairo (Africa/Cairo) calendar date `offsetDays` days from today. */
const cairoDate = (offsetDays) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const today = formatter.format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

/** The #69 integration fixtures are created through the API itself and wholly
 *  removed in after() (schedule rows cascade from the doctor). */
let testDoctorSlug = null;
let testServiceSlug = null;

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
let rateLimitSnapshot = null;
// Demo-catalog fixture state for booking #70 (a fresh stack publishes zero
// eligibility pairs and no effective price, and `book_appointment` refuses
// unpriced selections): snapshotted like the settings row, restored in after().
let demoCatalogSnapshot = null;
const DEMO_DOCTOR = 'dr-mariam-ahmed';
const DEMO_SERVICE = 'teeth-cleaning';
const DEMO_PRICE_EGP = 50;
const suiteStartedAt = new Date().toISOString();

const snapshotAndResetRateLimits = async () => {
  const rows = await service.from('public_api_rate_limits').select('*');
  assert.ifError(rows.error);
  rateLimitSnapshot = rows.data ?? [];
  const cleared = await service.from('public_api_rate_limits').delete().not('client_key', 'is', null);
  assert.ifError(cleared.error);
};

const restoreRateLimits = async () => {
  if (rateLimitSnapshot === null) return;
  const cleared = await service.from('public_api_rate_limits').delete().not('client_key', 'is', null);
  assert.ifError(cleared.error);
  if (rateLimitSnapshot.length > 0) {
    const restored = await service.from('public_api_rate_limits').insert(rateLimitSnapshot);
    assert.ifError(restored.error);
  }
};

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
    payment_method_name: settingsSnapshot.payment_method_name,
    payment_method_account: settingsSnapshot.payment_method_account,
    payment_instructions_ar: settingsSnapshot.payment_instructions_ar,
    payment_instructions_en: settingsSnapshot.payment_instructions_en,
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

const cleanupAdminAudit = async () => {
  const removed = await service.from('clinic_admin_audit').delete()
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

describe('agent API role composition (issues #65, #66, #67, #68, #69) on isolated Supabase', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    await snapshotAndResetRateLimits();
    settingsSnapshot = await snapshotSettings();

    // Demo-catalog fixture: explicit duration/buffer/effective price on the
    // demo pair, eligibility for the demo doctor, and a full-day weekly
    // window on every weekday (each restore-aware, see after()).
    const [svcRow, eligRows, weeklyRows] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp, deposit_percentage')
        .eq('slug', DEMO_SERVICE).maybeSingle(),
      service.from('doctor_services').select('*').eq('doctor_slug', DEMO_DOCTOR),
      service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DEMO_DOCTOR),
    ]);
    assert.ifError(svcRow.error);
    assert.ifError(eligRows.error);
    assert.ifError(weeklyRows.error);
    demoCatalogSnapshot = {
      serviceRow: svcRow.data,
      eligibility: eligRows.data ?? [],
      weeklyHours: weeklyRows.data ?? [],
    };
    const demoService = await service.from('services')
      .update({ duration_minutes: 30, buffer_minutes: 10, price_egp: DEMO_PRICE_EGP, deposit_percentage: null })
      .eq('slug', DEMO_SERVICE);
    assert.ifError(demoService.error);
    const demoElig = await service.from('doctor_services').upsert(
      { doctor_slug: DEMO_DOCTOR, service_slug: DEMO_SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(demoElig.error);
    const weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      doctor_slug: DEMO_DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    }));
    for (const row of weekly) {
      const alreadyInstalled = demoCatalogSnapshot.weeklyHours.some(
        (w) => w.weekday === row.weekday
          && w.starts_at_local === row.starts_at_local && w.ends_at_local === row.ends_at_local,
      );
      if (!alreadyInstalled) {
        const ins = await service.from('doctor_weekly_hours').insert(row);
        assert.ifError(ins.error);
      }
    }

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
    await cleanupAudit();
    await cleanupAdminAudit();
    for (const uid of createdUserIds) {
      await service.from('staff_members').delete().eq('user_id', uid);
      await service.auth.admin.deleteUser(uid);
    }
    // #69 fixtures: schedule rows cascade from the doctor row.
    if (testDoctorSlug !== null) {
      const removedDoctor = await service.from('doctors').delete().eq('slug', testDoctorSlug);
      assert.ifError(removedDoctor.error);
    }
    if (testServiceSlug !== null) {
      const removedService = await service.from('services').delete().eq('slug', testServiceSlug);
      assert.ifError(removedService.error);
    }
    if (demoCatalogSnapshot) {
      // Weekly hours: rows whose composite window the suite added are removed.
      const keepWeekly = new Set(demoCatalogSnapshot.weeklyHours
        .map((r) => `${r.weekday}|${r.starts_at_local}|${r.ends_at_local}`));
      const currentHours = await service.from('doctor_weekly_hours')
        .select('id, weekday, starts_at_local, ends_at_local').eq('doctor_slug', DEMO_DOCTOR);
      assert.ifError(currentHours.error);
      const addedHours = (currentHours.data ?? [])
        .filter((r) => !keepWeekly.has(`${r.weekday}|${r.starts_at_local}|${r.ends_at_local}`));
      if (addedHours.length > 0) {
        const removedHours = await service.from('doctor_weekly_hours').delete()
          .in('id', addedHours.map((r) => r.id));
        assert.ifError(removedHours.error);
      }
      // Eligibility: pairs the suite added are removed; retained pre-existing
      // pairs keep their exact prior price override.
      const priorPairs = new Set(demoCatalogSnapshot.eligibility
        .map((r) => `${r.doctor_slug}|${r.service_slug}`));
      const currentPairs = await service.from('doctor_services')
        .select('doctor_slug, service_slug').eq('doctor_slug', DEMO_DOCTOR);
      assert.ifError(currentPairs.error);
      for (const pair of currentPairs.data ?? []) {
        if (priorPairs.has(`${pair.doctor_slug}|${pair.service_slug}`)) continue;
        const removedPair = await service.from('doctor_services').delete()
          .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
        assert.ifError(removedPair.error);
      }
      for (const priorPair of demoCatalogSnapshot.eligibility) {
        if (priorPair.price_egp === null || priorPair.price_egp === undefined) continue;
        const upd = await service.from('doctor_services').update({ price_egp: priorPair.price_egp })
          .match({ doctor_slug: priorPair.doctor_slug, service_slug: priorPair.service_slug });
        assert.ifError(upd.error);
      }
      // Service configuration: exact prior values (even null).
      if (demoCatalogSnapshot.serviceRow) {
        const restored = await service.from('services').update({
          duration_minutes: demoCatalogSnapshot.serviceRow.duration_minutes,
          buffer_minutes: demoCatalogSnapshot.serviceRow.buffer_minutes,
          price_egp: demoCatalogSnapshot.serviceRow.price_egp,
          deposit_percentage: demoCatalogSnapshot.serviceRow.deposit_percentage,
        }).eq('slug', DEMO_SERVICE);
        assert.ifError(restored.error);
      }
    }
    await restoreSettings();
    await restoreRateLimits();
  });

  test('#70: one HTTP workflow composes patient, receptionist, and administrator tools with role isolation', async (t) => {
    const patientPhone = `+20109${PHONE_TAG.slice(0, 7)}`;
    const patientEmail = `agent-${RUN_TAG}@clinic-test.local`;
    let patientRecordId = null;
    let appointmentId = null;
    let staffAppointmentId = null;
    let staffPatientRecordId = null;
    let trackedBookingReference = null;
    let agentDoctorSlug = null;
    let agentServiceSlug = null;

    t.after(async () => {
      if (appointmentId === null && trackedBookingReference !== null) {
        const orphan = await service.from('appointments').select('id')
          .eq('booking_reference', trackedBookingReference).maybeSingle();
        assert.ifError(orphan.error);
        if (orphan.data) {
          await service.from('appointment_services').delete().eq('appointment_id', orphan.data.id);
          await service.from('appointment_access_tokens').delete().eq('appointment_id', orphan.data.id);
          const removed = await service.from('appointments').delete().eq('id', orphan.data.id);
          assert.ifError(removed.error);
        }
      }
      if (appointmentId !== null) {
        await service.from('appointment_services').delete().eq('appointment_id', appointmentId);
        await service.from('appointment_access_tokens').delete().eq('appointment_id', appointmentId);
        const removed = await service.from('appointments').delete().eq('id', appointmentId);
        assert.ifError(removed.error);
      }
      if (staffAppointmentId !== null) {
        await service.from('appointment_services').delete().eq('appointment_id', staffAppointmentId);
        await service.from('appointment_access_tokens').delete().eq('appointment_id', staffAppointmentId);
        const removed = await service.from('appointments').delete().eq('id', staffAppointmentId);
        assert.ifError(removed.error);
      }
      if (staffPatientRecordId !== null && staffPatientRecordId !== patientRecordId) {
        const removed = await service.from('patient_records').delete().eq('id', staffPatientRecordId);
        assert.ifError(removed.error);
      }
      if (patientRecordId !== null) {
        const removed = await service.from('patient_records').delete().eq('id', patientRecordId);
        assert.ifError(removed.error);
      } else {
        const orphanPatient = await service.from('patient_records').select('id')
          .eq('email', patientEmail).maybeSingle();
        assert.ifError(orphanPatient.error);
        if (orphanPatient.data) {
          const removed = await service.from('patient_records').delete().eq('id', orphanPatient.data.id);
          assert.ifError(removed.error);
        }
      }
      if (agentDoctorSlug !== null) {
        const removed = await service.from('doctors').delete().eq('slug', agentDoctorSlug);
        assert.ifError(removed.error);
      }
      if (agentServiceSlug !== null) {
        const removed = await service.from('services').delete().eq('slug', agentServiceSlug);
        assert.ifError(removed.error);
      }
    });

    // The public patient flow uses only HTTP discovery/availability/booking.
    const services = await globalThis.fetch(`${URL}/functions/v1/public-clinic-api/v1/services`, {
      headers: { authorization: `Bearer ${ANON_KEY}` },
    });
    assert.equal(services.status, 200);
    assert.ok(services.headers.get('x-ratelimit-limit') || services.headers.get('ratelimit-limit'));
    assert.ok(!JSON.stringify(await services.clone().json()).match(/service.?role|secret|admin.?audience/i));

    const doctors = await globalThis.fetch(`${URL}/functions/v1/public-clinic-api/v1/doctors`, {
      headers: { authorization: `Bearer ${ANON_KEY}` },
    });
    assert.equal(doctors.status, 200);
    assert.ok(doctors.headers.get('x-ratelimit-limit') || doctors.headers.get('ratelimit-limit'));

    const from = cairoDate(1);
    const to = cairoDate(3);
    const availability = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=${from}&to=${to}`,
      { headers: { authorization: `Bearer ${ANON_KEY}` } },
    );
    assert.equal(availability.status, 200);
    assert.ok(availability.headers.get('x-ratelimit-limit') || availability.headers.get('ratelimit-limit'));
    const dayWithSlot = (await availability.json()).data.days.find((day) =>
      (day.slots ?? []).some((slot) => Date.parse(slot.start) > Date.now() + 3 * 60 * 60 * 1000));
    assert.ok(dayWithSlot, 'public availability must include a future server-approved slot');
    const slot = dayWithSlot.slots.find((candidate) => Date.parse(candidate.start) > Date.now() + 3 * 60 * 60 * 1000);

    const publicPatient = {
      full_name: `Agent Patient ${RUN_TAG}`,
      phone: patientPhone,
      email: patientEmail,
    };
    const bookingPayload = {
      doctor: 'dr-mariam-ahmed',
      services: ['teeth-cleaning'],
      start: slot.start,
      ...publicPatient,
    };
    const bookingKey = `agent-${RUN_TAG}`;
    const booking = await globalThis.fetch(`${URL}/functions/v1/public-clinic-api/v1/appointments/booking`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ANON_KEY}`,
        'content-type': 'application/json',
        'idempotency-key': bookingKey,
      },
      body: JSON.stringify(bookingPayload),
    });
    assert.equal(booking.status, 200);
    const booked = await booking.json();
    trackedBookingReference = booked.data.booking_reference;
    assert.equal(booked.ok, true);
    assert.match(trackedBookingReference, /^[A-Z2-9]{8}$/);
    assert.equal('id' in booked.data, false, 'public booking must not return the internal appointment UUID');
    assert.equal(JSON.stringify(booked).includes(ANON_KEY), false, 'API response never echoes the anon key');
    assert.equal(JSON.stringify(booked).includes(SERVICE_KEY), false, 'API response never leaks service-role credentials');

    const sameSlotConflict = await globalThis.fetch(`${URL}/functions/v1/public-clinic-api/v1/appointments/booking`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ANON_KEY}`,
        'content-type': 'application/json',
        'idempotency-key': `agent-conflict-${RUN_TAG}`,
      },
      body: JSON.stringify({
        ...bookingPayload,
        full_name: `Other Agent Patient ${RUN_TAG}`,
        phone: `+20107${PHONE_TAG.slice(0, 7)}`,
        email: `other-agent-${RUN_TAG}@clinic-test.local`,
      }),
    });
    assert.equal(sameSlotConflict.status, 409, 'a second logical booking for the occupied slot returns documented conflict');
    const sameSlotBody = await sameSlotConflict.json();
    assert.equal(sameSlotBody.code, 'conflict');
    assert.equal(JSON.stringify(sameSlotBody).includes(SERVICE_KEY), false);

    const normalizedPhone = await service.rpc('normalize_phone', { p_phone: patientPhone });
    assert.ifError(normalizedPhone.error);
    const linkedProfile = await service.from('patient_records').select('id')
      .eq('full_name', publicPatient.full_name).eq('phone', normalizedPhone.data).single();
    assert.ifError(linkedProfile.error);
    patientRecordId = linkedProfile.data.id;
    const appointmentRow = await service.from('appointments').select('id, patient_record_id, booking_reference')
      .eq('booking_reference', trackedBookingReference).single();
    assert.ifError(appointmentRow.error);
    appointmentId = appointmentRow.data.id;
    assert.equal(appointmentRow.data.patient_record_id, patientRecordId);

    // Request retry must be idempotent; concurrent copies must converge on one result.
    const retry = async () => globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/booking`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ANON_KEY}`,
          'content-type': 'application/json',
          'idempotency-key': bookingKey,
        },
        body: JSON.stringify(bookingPayload),
      },
    );
    const replay = await retry();
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.data.booking_reference, trackedBookingReference);
    assert.equal(replayBody.data.replayed, true);
    const concurrent = await Promise.all([retry(), retry()]);
    for (const response of concurrent) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.booking_reference, trackedBookingReference);
    }
    const oneAppointment = await service.from('appointments').select('id', { count: 'exact', head: true })
      .eq('id', appointmentId);
    assert.ifError(oneAppointment.error);
    assert.equal(oneAppointment.count, 1);

    // A booking reference is never an access credential. A valid-shaped but
    // fabricated secure token also cannot discover the referenced booking.
    const lookupByReference = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/lookup`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: trackedBookingReference }),
      },
    );
    assert.equal(lookupByReference.status, 400);
    const lookupByUuid = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/lookup`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: appointmentId }),
      },
    );
    assert.equal(lookupByUuid.status, 404);

    // The receptionist can locate the reusable record, create an appointment
    // for it through the staff HTTP API, and search the resulting Booking ID.
    const patientSearch = await globalThis.fetch(
      `${URL}/functions/v1/staff-patient-api/v1/staff/patients?query=${encodeURIComponent(patientPhone.slice(-6))}`,
      {
        headers: {
          apikey: ANON_KEY,
          authorization: `Bearer ${receptionistToken}`,
        },
      },
    );
    assert.equal(patientSearch.status, 200);
    const patientSearchBody = await patientSearch.json();
    const selected = patientSearchBody.data.items.find((patient) => patient.id === patientRecordId);
    assert.ok(selected, 'staff search should return the public booking-created patient record');
    assert.deepEqual(Object.keys(selected).sort(), [
      'created_at', 'date_of_birth', 'email', 'full_name', 'gender', 'id',
      'patient_code', 'phone', 'updated_at',
    ].sort());
    assert.equal(JSON.stringify(patientSearchBody).includes(SERVICE_KEY), false);
    assert.equal(JSON.stringify(patientSearchBody).includes(ADMIN_AUDIENCE), false);

    const staffRoster = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments?all_dates=true&query=${encodeURIComponent(trackedBookingReference)}`,
      {
        headers: {
          apikey: ANON_KEY,
          authorization: `Bearer ${receptionistToken}`,
        },
      },
    );
    assert.equal(staffRoster.status, 200);
    const rosterBody = await staffRoster.json();
    assert.ok(rosterBody.data.items.some((item) => item.id === appointmentId
      || item.booking_reference === trackedBookingReference));
    assert.equal(JSON.stringify(rosterBody).includes(SERVICE_KEY), false);
    assert.equal(JSON.stringify(rosterBody).includes(ADMIN_AUDIENCE), false);

    const patientStaffDenied = await globalThis.fetch(
      `${URL}/functions/v1/staff-patient-api/v1/staff/patients?query=${encodeURIComponent(patientPhone.slice(-6))}`,
      { headers: { apikey: ANON_KEY, authorization: `Bearer ${patientToken}` } },
    );
    assert.equal(patientStaffDenied.status, 403);
    const patientAdminDenied = await adminCall('/doctors', { token: patientToken });
    assert.equal(patientAdminDenied.status, 403);

    const newPatient = await globalThis.fetch(`${URL}/functions/v1/staff-patient-api/v1/staff/patients`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${receptionistToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ full_name: `Receptionist Agent ${RUN_TAG}`, phone: `+20108${PHONE_TAG.slice(0, 7)}` }),
    });
    assert.equal(newPatient.status, 201);
    const createdProfile = (await newPatient.json()).data.patient;
    staffPatientRecordId = createdProfile.id;
    assert.equal(JSON.stringify(createdProfile).includes(SERVICE_KEY), false);

    const staffDate = cairoDate(2);
    const staffAvailabilityResponse = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=${staffDate}&to=${staffDate}`,
      { headers: { authorization: `Bearer ${ANON_KEY}` } },
    );
    assert.equal(staffAvailabilityResponse.status, 200);
    const staffAvailability = await staffAvailabilityResponse.json();
    const staffSlot = staffAvailability.data.days.flatMap((day) => day.slots ?? [])
      .find((candidate) => Date.parse(candidate.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(staffSlot, 'availability must offer a distinct future slot for receptionist-created booking');

    const staffBookingResponse = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments`,
      {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          authorization: `Bearer ${receptionistToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          patient_id: staffPatientRecordId,
          doctor: 'dr-mariam-ahmed',
          services: ['teeth-cleaning'],
          start: staffSlot.start,
        }),
      },
    );
    assert.equal(staffBookingResponse.status, 201);
    const staffBooking = (await staffBookingResponse.json()).data.appointment;
    staffAppointmentId = staffBooking.id;
    assert.match(staffBooking.booking_reference, /^[A-Z2-9]{8}$/);

    const samePatientConflict = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments`,
      {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          authorization: `Bearer ${receptionistToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          patient_id: patientRecordId,
          doctor: 'dr-mariam-ahmed',
          services: ['teeth-cleaning'],
          start: slot.start,
        }),
      },
    );
    assert.equal(samePatientConflict.status, 409, 'a patient cannot hold overlapping bookings through a second API surface');
    assert.equal((await samePatientConflict.json()).error.code, 'conflict');

    // Exercise the valid patient self-service lifecycle over HTTP. The raw
    // token is a fixture secret; only its digest is persisted, matching the
    // confirmation flow's storage contract.
    const patientAccessToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(patientAccessToken).digest('hex');
    const insertedToken = await service.from('appointment_access_tokens').insert({
      token_hash: tokenHash,
      appointment_id: appointmentId,
    });
    assert.ifError(insertedToken.error);

    const selfServiceLookup = async () => globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/lookup`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: patientAccessToken }),
      },
    );
    const validLookup = await selfServiceLookup();
    assert.equal(validLookup.status, 200);
    const validLookupBody = await validLookup.json();
    assert.equal(validLookupBody.data.appointment.booking_reference, trackedBookingReference);
    assert.equal(JSON.stringify(validLookupBody).includes(patientAccessToken), false);
    assert.equal(JSON.stringify(validLookupBody).includes(patientPhone), false);

    const patientRescheduleDay = cairoDate(5);
    const patientRescheduleAvailability = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=${patientRescheduleDay}&to=${patientRescheduleDay}`,
      { headers: { authorization: `Bearer ${ANON_KEY}` } },
    );
    assert.equal(patientRescheduleAvailability.status, 200);
    const patientRescheduleSlot = (await patientRescheduleAvailability.json()).data.days
      .flatMap((day) => day.slots ?? [])
      .find((candidate) => candidate.start !== slot.start
        && Date.parse(candidate.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(patientRescheduleSlot, 'patient self-service must have another valid future slot');

    const patientReschedule = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/reschedule`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: patientAccessToken, start: patientRescheduleSlot.start }),
      },
    );
    assert.equal(patientReschedule.status, 200, JSON.stringify(await patientReschedule.clone().json()));
    const afterReschedule = await selfServiceLookup();
    assert.equal(afterReschedule.status, 200);
    assert.equal((await afterReschedule.json()).data.appointment.starts_at, patientRescheduleSlot.start);

    const patientCancel = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/appointments/cancel`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: patientAccessToken }),
      },
    );
    assert.equal(patientCancel.status, 200);
    assert.equal((await patientCancel.json()).data.cancelled, true);
    assert.equal((await selfServiceLookup()).status, 404, 'cancellation invalidates the patient self-service token');

    // Admin schedule management is part of the same agent workflow: provision
    // an isolated doctor/service, publish weekly hours, and verify that the
    // patient availability API consumes the resulting schedule.
    agentDoctorSlug = `dr-70-${RUN_TAG}`;
    agentServiceSlug = `svc-70-${RUN_TAG}`;
    const createdAgentDoctor = await adminCall('/doctors', {
      method: 'POST',
      body: {
        slug: agentDoctorSlug,
        name_ar: `طبيب وكيل ${RUN_TAG}`,
        name_en: `Agent Doctor ${RUN_TAG}`,
        specialty_ar: 'اختبار',
        specialty_en: 'Integration Testing',
      },
    });
    assert.equal(createdAgentDoctor.status, 201, JSON.stringify(createdAgentDoctor.body));
    const createdAgentService = await adminCall('/services', {
      method: 'POST',
      body: {
        slug: agentServiceSlug,
        name_ar: 'خدمة وكيل',
        name_en: 'Agent Service',
        duration_minutes: 30,
        buffer_minutes: 0,
      },
    });
    assert.equal(createdAgentService.status, 201, JSON.stringify(createdAgentService.body));
    const linkedAgentService = await adminCall('/doctor-services', {
      method: 'POST',
      body: { doctor: agentDoctorSlug, service: agentServiceSlug },
    });
    assert.equal(linkedAgentService.status, 201, JSON.stringify(linkedAgentService.body));

    const scheduleDay = cairoDate(10);
    const scheduleWeekday = new Date(`${scheduleDay}T12:00:00Z`).getUTCDay();
    const weeklyHours = await adminCall(`/schedule/${agentDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday: scheduleWeekday, starts_at_local: '09:00', ends_at_local: '17:00' },
    });
    assert.equal(weeklyHours.status, 201, JSON.stringify(weeklyHours.body));
    const scheduleAvailabilityUrl = `${URL}/functions/v1/public-clinic-api/v1/availability`
      + `?doctor=${agentDoctorSlug}&services=${agentServiceSlug}&from=${scheduleDay}&to=${scheduleDay}`;
    const scheduleAvailability = await publicApiGet(scheduleAvailabilityUrl);
    assert.equal(scheduleAvailability.status, 200);
    assert.equal(scheduleAvailability.body.data.days[0].code, null);
    assert.ok(scheduleAvailability.body.data.days[0].slots.length > 0,
      'administrator-published weekly hours must be reflected in patient availability');

    const scheduleExceptionPath = `/schedule/${agentDoctorSlug}/exceptions/${scheduleDay}`;
    const scheduleException = await adminCall(scheduleExceptionPath, {
      method: 'PUT',
      body: { kind: 'closed', reason_en: 'Agent integration closure' },
    });
    assert.equal(scheduleException.status, 200, JSON.stringify(scheduleException.body));
    const scheduleExceptionConfirmed = await adminCall(`${scheduleExceptionPath}/confirm`, {
      method: 'POST', body: { preview_id: scheduleException.body.data.preview.id },
    });
    assert.equal(scheduleExceptionConfirmed.status, 200, JSON.stringify(scheduleExceptionConfirmed.body));
    const closedScheduleAvailability = await publicApiGet(scheduleAvailabilityUrl);
    assert.equal(closedScheduleAvailability.body.data.days[0].code, 'closed');
    assert.equal(closedScheduleAvailability.body.data.days[0].slots.length, 0);

    const staffBookingSearch = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments?all_dates=true&query=${staffBooking.booking_reference.slice(1, 5)}`,
      { headers: { apikey: ANON_KEY, authorization: `Bearer ${receptionistToken}` } },
    );
    assert.equal(staffBookingSearch.status, 200);
    const staffBookingSearchBody = await staffBookingSearch.json();
    assert.ok(staffBookingSearchBody.data.items.some((item) => item.id === staffAppointmentId
      || item.booking_reference === staffBooking.booking_reference));
    assert.equal(JSON.stringify(staffBookingSearchBody).includes(SERVICE_KEY), false);
    assert.equal(JSON.stringify(staffBookingSearchBody).includes(ADMIN_AUDIENCE), false);

    const rescheduleDay = cairoDate(5);
    const rescheduleAvailability = await globalThis.fetch(
      `${URL}/functions/v1/public-clinic-api/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=${rescheduleDay}&to=${rescheduleDay}`,
      { headers: { authorization: `Bearer ${ANON_KEY}` } },
    );
    assert.equal(rescheduleAvailability.status, 200);
    const rescheduleSlot = (await rescheduleAvailability.json()).data.days
      .flatMap((day) => day.slots ?? [])
      .find((candidate) => Date.parse(candidate.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(rescheduleSlot, 'availability must have a second slot for staff rescheduling');
    const staffReschedule = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments/${staffAppointmentId}/reschedule`,
      {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          authorization: `Bearer ${receptionistToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ start: rescheduleSlot.start }),
      },
    );
    assert.equal(staffReschedule.status, 200, JSON.stringify(await staffReschedule.clone().json()));
    const staffCancel = await globalThis.fetch(
      `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments/${staffAppointmentId}/cancel`,
      {
        method: 'POST',
        headers: { apikey: ANON_KEY, authorization: `Bearer ${receptionistToken}` },
      },
    );
    assert.equal(staffCancel.status, 200);

    // Admin can make an audited clinic-setting change; this shared settings
    // row is snapshotted in before() and restored in after().
    const adminRead = await apiCall();
    assert.equal(adminRead.status, 200);
    assert.ok(!JSON.stringify(adminRead.body).match(/service.?role|admin.?audience/i));
    const changedTagline = `Agent workflow ${RUN_TAG}`;
    const adminWrite = await apiCall({ method: 'PATCH', body: { tagline: changedTagline } });
    assert.equal(adminWrite.status, 200);
    assert.equal(adminWrite.body.data.settings.tagline, changedTagline);
    const adminAudit = await service.from('clinic_settings_audit').select('actor_user_id,changes')
      .eq('actor_user_id', adminUserIds[0])
      .gte('created_at', suiteStartedAt)
      .order('created_at', { ascending: false }).limit(1).single();
    assert.ifError(adminAudit.error);
    assert.ok(adminAudit.data.changes.some((change) => change.field === 'tagline'
      && change.after === changedTagline));

    const receptionistAdminRead = await adminCall('/doctors', { token: receptionistToken });
    assert.equal(receptionistAdminRead.status, 403);
    const receptionistAdminWrite = await adminCall('/doctors', {
      method: 'POST',
      token: receptionistToken,
      body: {
        slug: `unauthorized-${RUN_TAG}`,
        name_ar: 'غير مصرح',
        name_en: 'Unauthorized',
        specialty_ar: 'اختبار',
        specialty_en: 'Test',
      },
    });
    assert.equal(receptionistAdminWrite.status, 403);
    assert.equal(receptionistAdminWrite.body.error.code, 'forbidden');
    assert.ok(!JSON.stringify(receptionistAdminWrite.body).match(/service.?role|admin.?audience|token/i));

    const unauthorizedAdminChange = await apiCall({
      method: 'PATCH', token: receptionistToken, body: { tagline: `Denied ${RUN_TAG}` },
    });
    assert.equal(unauthorizedAdminChange.status, 403);
    const unchangedSettings = await apiCall();
    assert.equal(unchangedSettings.body.data.settings.tagline, changedTagline);

    const administratorStaffSearch = await globalThis.fetch(
      `${URL}/functions/v1/staff-patient-api/v1/staff/patients?query=${encodeURIComponent(patientPhone.slice(-6))}`,
      { headers: { apikey: ANON_KEY, authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(administratorStaffSearch.status, 200,
      'an administrator can also perform receptionist patient workflows');

    // The database still owns durable workflow state, while the HTTP API
    // keeps credentials out of response bodies.
    assert.ok(trackedBookingReference);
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
    assert.equal(pub.body.data.payment_method_name, GENERIC_PATCH.payment_method_name);
    assert.equal(pub.body.data.payment_method_account, GENERIC_PATCH.payment_method_account);
    assert.equal(pub.body.data.payment_instructions_ar, GENERIC_PATCH.payment_instructions_ar);
    assert.equal(pub.body.data.payment_instructions_en, GENERIC_PATCH.payment_instructions_en);
    assert.ok(!JSON.stringify(pub.body).match(/secret|audience|token/i));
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

  // ---------------------------------------------------------------------------
  // Doctor, service, eligibility & schedule administration (issue #69):
  // everything below is driven EXCLUSIVELY through the deployed HTTP boundary,
  // and schedule effects are verified through the anonymous public discovery
  // API (the same available_slots computation patient booking uses).
  // ---------------------------------------------------------------------------

  const DOCTOR_ROW_FIELDS = [
    'bio_ar', 'bio_en', 'image_url', 'is_active', 'name_ar', 'name_en',
    'slug', 'specialty_ar', 'specialty_en', 'years_experience',
  ];
  // Eligibility rows expose the pricing fields added by issue #85: the
  // catalog price, the per-doctor override, the effective price, and which
  // of the two sources supplies it.
  const ELIGIBILITY_ROW_FIELDS = [
    'override_price_egp', 'price_egp', 'price_source',
    'service_is_active', 'service_name_ar', 'service_name_en',
    'service_price_egp', 'service_slug',
  ];
  const WEEKLY_ROW_FIELDS = ['ends_at_local', 'id', 'starts_at_local', 'weekday'];
  const EXCEPTION_ROW_FIELDS = [
    'ends_at_local', 'exception_date', 'id', 'kind', 'reason_ar', 'reason_en',
    'starts_at_local',
  ];
  const VALID_UUID = '00000000-0000-4000-8000-000000000000';

  test('#69: administrator provisions a doctor, a service, and eligibility over the API', async () => {
    testDoctorSlug = `dr-69-${RUN_TAG}`;
    testServiceSlug = `svc-69-${RUN_TAG}`;

    const createdDoctor = await adminCall('/doctors', {
      method: 'POST',
      body: {
        slug: testDoctorSlug,
        name_ar: `دكتور اختبار ${RUN_TAG}`,
        name_en: `Test Doctor ${RUN_TAG}`,
        specialty_ar: 'اختبار',
        specialty_en: 'Integration Testing',
      },
    });
    assert.equal(createdDoctor.status, 201, JSON.stringify(createdDoctor.body));
    assert.equal(createdDoctor.body.data.doctor.slug, testDoctorSlug);
    assert.equal(createdDoctor.body.data.doctor.is_active, true);
    assert.ok(
      Object.keys(createdDoctor.body.data.doctor).sort().join() === DOCTOR_ROW_FIELDS.join(),
      'doctor responses stay strictly allowlisted',
    );
    // The audit trail records the acting administrator with the full value set.
    const changes = createdDoctor.body.data.changes;
    assert.ok(changes.some((c) => c.field === 'name_en' && c.before === null
      && c.after === `Test Doctor ${RUN_TAG}`));

    const createdService = await adminCall('/services', {
      method: 'POST',
      body: {
        slug: testServiceSlug,
        name_ar: 'خدمة اختبار',
        name_en: 'Test Service',
        description_en: 'Created by the admin API integration suite.',
        duration_minutes: 30,
        buffer_minutes: 0,
        price_egp: 120,
        deposit_percentage: 15.5,
      },
    });
    assert.equal(createdService.status, 201, JSON.stringify(createdService.body));
    assert.equal(createdService.body.data.service.duration_minutes, 30);
    assert.equal(createdService.body.data.service.buffer_minutes, 0);
    assert.equal(createdService.body.data.service.deposit_percentage, 15.5);
    assert.equal(createdService.body.data.service.price_egp, 120);

    const adminServices = await adminCall('/services');
    assert.equal(adminServices.status, 200, JSON.stringify(adminServices.body));
    const adminService = adminServices.body.data.find((row) => row.slug === testServiceSlug);
    assert.equal(adminService?.deposit_percentage, 15.5, 'administrator service listing surfaces the configured rate');

    const eligibility = await adminCall('/doctor-services', {
      method: 'POST',
      body: { doctor: testDoctorSlug, service: testServiceSlug },
    });
    assert.equal(eligibility.status, 201, JSON.stringify(eligibility.body));

    const publicServicesResponse = await publicApiGet(PUBLIC_SERVICES);
    assert.equal(publicServicesResponse.status, 200);
    const publicService = publicServicesResponse.body.data.find((row) => row.slug === testServiceSlug);
    assert.ok(publicService, 'active service appears in public catalog');
    assert.equal(publicService.deposit_percentage, 15.5);
    assert.deepEqual(Object.keys(publicService).sort(), [
      'slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
      'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
      'price_egp', 'deposit_percentage',
    ].sort());

    const publicDoctorsResponse = await publicApiGet(PUBLIC_DOCTORS);
    assert.equal(publicDoctorsResponse.status, 200);
    const publicDoctor = publicDoctorsResponse.body.data.find((row) => row.slug === testDoctorSlug);
    assert.ok(publicDoctor?.services.some((row) => row.slug === testServiceSlug && row.deposit_percentage === 15.5));

    const duplicate = await adminCall('/doctor-services', {
      method: 'POST',
      body: { doctor: testDoctorSlug, service: testServiceSlug },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.code, 'duplicate');

    const listed = await adminCall(`/doctor-services?doctor=${testDoctorSlug}`);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.data.eligibility.some((row) => row.service_slug === testServiceSlug));
    assert.ok(listed.body.data.eligibility.every(
      (row) => Object.keys(row).sort().join() === ELIGIBILITY_ROW_FIELDS.slice().sort().join(),
    ));

    const doctors = await adminCall('/doctors');
    assert.equal(doctors.status, 200);
    const row = doctors.body.data.find((d) => d.slug === testDoctorSlug);
    assert.ok(row, 'the created doctor appears in the administrator list');

    const updated = await adminCall(`/doctors/${testDoctorSlug}`, {
      method: 'PATCH',
      body: { bio_en: `Updated bio ${RUN_TAG}`, years_experience: 7 },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const bioChange = updated.body.data.changes.find((c) => c.field === 'bio_en');
    assert.ok(bioChange);
    assert.equal(bioChange.after, `Updated bio ${RUN_TAG}`);
    assert.notEqual(bioChange.before, bioChange.after);

    const serviceUpdated = await adminCall(`/services/${testServiceSlug}`, {
      method: 'PATCH',
      body: { duration_minutes: 45, buffer_minutes: 0, deposit_percentage: 0 },
    });
    assert.equal(serviceUpdated.status, 200, JSON.stringify(serviceUpdated.body));
    assert.equal(serviceUpdated.body.data.service.deposit_percentage, 0);
    assert.equal(serviceUpdated.body.data.service.price_egp, 120, 'updating deposit configuration preserves the service base price');

    const clearedDeposit = await adminCall(`/services/${testServiceSlug}`, {
      method: 'PATCH', body: { deposit_percentage: null },
    });
    assert.equal(clearedDeposit.status, 200, JSON.stringify(clearedDeposit.body));
    assert.equal(clearedDeposit.body.data.service.deposit_percentage, null, 'null clears the configured rate back to unset');

    const invalidDeposit = await adminCall(`/services/${testServiceSlug}`, {
      method: 'PATCH', body: { deposit_percentage: 100.01 },
    });
    assert.equal(invalidDeposit.status, 422);
    assert.equal(invalidDeposit.body.error.code, 'invalid_deposit_percentage');

    // The append-only audit recorded the acting administrator for these moves.
    const audit = await service.from('clinic_admin_audit').select('*')
      .in('actor_user_id', adminUserIds)
      .order('created_at', { ascending: false })
      .limit(1);
    assert.ifError(audit.error);
    const auditRow = audit.data?.[0];
    assert.ok(auditRow, 'expected an audit row for the acting administrator');
    assert.equal(auditRow.entity_id, testServiceSlug);
  });

  test('#210: schedule impact preview detects full multi-service overlap, rejects stale confirmation, then marks the reviewed booking', async () => {
    const day = cairoDate(18);
    const cairoStart = (date, time) => {
      const [year, month, dateNumber] = date.split('-').map(Number);
      const [hour, minute] = time.split(':').map(Number);
      const localAsUtc = Date.UTC(year, month - 1, dateNumber, hour, minute);
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(localAsUtc));
      const get = (name) => Number(parts.find((part) => part.type === name)?.value);
      const renderedAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
      return new Date(localAsUtc - (renderedAsUtc - localAsUtc)).toISOString();
    };
    const createAppointment = async ({ time, services, duration, buffer }) => {
      const start = cairoStart(day, time);
      const inserted = await service.from('appointments').insert({
        full_name: 'Impact Test ' + RUN_TAG,
        phone: '+2010' + PHONE_TAG.slice(0, 8),
        service: services[0].service,
        doctor: testDoctorSlug,
        appointment_date: day,
        appointment_time: time,
        starts_at: start,
        ends_at: new Date(new Date(start).getTime() + (duration + buffer) * 60_000).toISOString(),
        duration_minutes: duration,
        buffer_minutes: buffer,
        status: 'confirmed',
      }).select('id, booking_reference').single();
      assert.ifError(inserted.error);
      const itemized = await service.from('appointment_services').insert(
        services.map((item, position) => ({
          appointment_id: inserted.data.id,
          service: item.service,
          position,
          duration_minutes: item.duration_minutes,
          buffer_minutes: item.buffer_minutes,
        })),
      );
      assert.ifError(itemized.error);
      return inserted.data;
    };

    let affectedAppointment;
    let boundaryAppointment;
    let exceptionSnapshot = null;
    const previewIds = [];
    try {
      const previousException = await service.from('schedule_exceptions').select('*')
        .eq('doctor_slug', testDoctorSlug).eq('exception_date', day).maybeSingle();
      assert.ifError(previousException.error);
      exceptionSnapshot = previousException.data;
      affectedAppointment = await createAppointment({
        time: '11:15',
        duration: 50,
        buffer: 10,
        services: [
          { service: testServiceSlug, duration_minutes: 25, buffer_minutes: 5 },
          { service: DEMO_SERVICE, duration_minutes: 25, buffer_minutes: 5 },
        ],
      });
      boundaryAppointment = await createAppointment({
        time: '13:20',
        duration: 30,
        buffer: 10,
        services: [{ service: testServiceSlug, duration_minutes: 30, buffer_minutes: 10 }],
      });

      const path = '/schedule/' + testDoctorSlug + '/exceptions/' + day;
      const preview = await adminCall(path, {
        method: 'PUT',
        body: { kind: 'hours', starts_at_local: '12:00', ends_at_local: '14:00', reason_en: 'Urgent leave' },
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      previewIds.push(preview.body.data.preview.id);
      assert.equal(preview.body.data.affected.length, 1, 'only the full visit interval crossing the adjusted-hours boundary is affected');
      const affected = preview.body.data.affected[0];
      assert.equal(affected.id, affectedAppointment.id);
      assert.equal(affected.full_name, 'Impact Test ' + RUN_TAG);
      assert.deepEqual(affected.services.map((item) => [item.duration_minutes, item.buffer_minutes]), [[25, 5], [25, 5]]);
      assert.equal(Object.hasOwn(affected, 'phone'), false, 'preview does not expose the patient phone');
      assert.equal(Object.hasOwn(affected, 'email'), false, 'preview does not expose the patient email');

      // A booking that was exactly on the half-open boundary becomes
      // affected after the review; confirming the old preview must be stale.
      const moved = await service.from('appointments').update({
        starts_at: cairoStart(day, '13:30'),
        ends_at: new Date(new Date(cairoStart(day, '13:30')).getTime() + 40 * 60_000).toISOString(),
        appointment_time: '01:30 PM',
      }).eq('id', boundaryAppointment.id);
      assert.ifError(moved.error);
      const stale = await adminCall(path + '/confirm', {
        method: 'POST',
        body: { preview_id: preview.body.data.preview.id },
      });
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      previewIds.push(stale.body.data.preview.id);
      assert.equal(stale.body.error.code, 'stale_preview');
      assert.equal(stale.body.data.affected.length, 2);
      const unsaved = await service.from('schedule_exceptions').select('id')
        .eq('doctor_slug', testDoctorSlug).eq('exception_date', day).maybeSingle();
      assert.ifError(unsaved.error);
      assert.equal(unsaved.data, null, 'stale preview performs no schedule write');

      const receptionistPreview = await adminCall(path, {
        method: 'PUT',
        token: receptionistToken,
        body: { kind: 'closed' },
      });
      assert.equal(receptionistPreview.status, 403, 'receptionists cannot prepare administrator previews');

      const confirmed = await adminCall(path + '/confirm', {
        method: 'POST',
        body: { preview_id: stale.body.data.preview.id },
      });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.data.affected_count, 2);

      const updated = await service.from('appointments').select('status')
        .eq('id', affectedAppointment.id).single();
      assert.ifError(updated.error);
      assert.equal(updated.data.status, 'reschedule_required');
      const boundaryUpdated = await service.from('appointments').select('status')
        .eq('id', boundaryAppointment.id).single();
      assert.ifError(boundaryUpdated.error);
      assert.equal(boundaryUpdated.data.status, 'reschedule_required', 'a boundary visit becomes affected when its interval changes beyond the window');

      const statusAudit = await service.from('clinic_admin_audit').select('actor_user_id, action, entity_type, entity_id')
        .eq('action', 'schedule_exception.disrupt_appointments')
        .eq('entity_id', affectedAppointment.id)
        .single();
      assert.ifError(statusAudit.error);
      assert.equal(statusAudit.data.actor_user_id, adminUserIds[0]);
      assert.equal(statusAudit.data.entity_type, 'appointment');

      const reminder = await service.from('appointment_notifications').select('id, status')
        .eq('appointment_id', affectedAppointment.id).eq('type', 'reminder').single();
      assert.ifError(reminder.error);
      assert.equal(reminder.data.status, 'pending', 'tracking is preserved while the claim boundary suppresses inactive states');
      const feedback = await service.from('appointment_notifications').select('id, status')
        .eq('appointment_id', affectedAppointment.id).eq('type', 'feedback_request').single();
      assert.ifError(feedback.error);
      assert.equal(feedback.data.status, 'pending', 'feedback stays pending until a visit is completed');
    } finally {
      if (previewIds.length > 0) {
        await service.from('admin_schedule_exception_previews').delete().in('id', previewIds);
      }
      await service.from('schedule_exceptions').delete()
        .eq('doctor_slug', testDoctorSlug).eq('exception_date', day);
      if (exceptionSnapshot) {
        const restoredException = await service.from('schedule_exceptions').insert(exceptionSnapshot);
        assert.ifError(restoredException.error);
      }
      for (const appointment of [affectedAppointment, boundaryAppointment]) {
        if (!appointment?.id) continue;
        await service.from('appointment_services').delete().eq('appointment_id', appointment.id);
        await service.from('appointments').delete().eq('id', appointment.id);
      }
    }
  });

  test('#86 regression: the eligibility RPC resolves exactly one overload (legacy 2-arg dropped)', async () => {
    // 20261108120000 forward-dropped the legacy admin_add_doctor_service
    // (text, text) overload that used to compete with the priced 3-arg
    // definition for the same 2-field RPC body: PostgREST could not choose
    // (HTTP 300 / PGRST203) and the gateway answered backend_unavailable.
    // The deployed handler still sends exactly { p_doctor, p_service }, so
    // this POST drives the exact shape that regressed; both slugs are
    // guaranteed absent, so the only acceptable verdict is not_found.
    const res = await adminCall('/doctor-services', {
      method: 'POST',
      body: { doctor: `dr-none-${RUN_TAG}`, service: `svc-none-${RUN_TAG}` },
    });
    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.equal(res.body.error.code, 'not_found');
  });

  test('#69: invalid catalog/schedule input is refused before any state change', async () => {
    const cases = [
      ['/doctors', 'POST', { name_ar: 'د', name_en: 'en', specialty_ar: 'ت', specialty_en: 'e' }, 'invalid_slug', 422],
      ['/doctors', 'POST', { slug: 'dr-x', name_ar: 'د' }, 'invalid_name_en', 422],
      [`/services/${testServiceSlug}`, 'PATCH', { duration_minutes: 0 }, 'invalid_duration', 422],
      [`/services/${testServiceSlug}`, 'PATCH', { buffer_minutes: -1 }, 'invalid_buffer', 422],
      [`/schedule/${testDoctorSlug}/weekly-hours`, 'POST',
        { weekday: 7, starts_at_local: '09:00', ends_at_local: '17:00' }, 'invalid_weekday', 422],
      [`/schedule/${testDoctorSlug}/weekly-hours`, 'POST',
        { weekday: 1, starts_at_local: '17:00', ends_at_local: '09:00' }, 'invalid_window', 422],
      [`/schedule/${testDoctorSlug}/exceptions/${cairoDate(3)}`, 'PUT', { kind: 'noon' }, 'invalid_kind', 422],
      [`/schedule/${testDoctorSlug}/exceptions/${cairoDate(3)}`, 'PUT',
        { kind: 'hours', ends_at_local: '10:00' }, 'invalid_time', 422],
      ['/doctors/nonsense-doctor', 'PATCH', { bio_en: 'x' }, 'not_found', 404],
    ];
    for (const [path, method, body, code, status] of cases) {
      const res = await adminCall(path, { method, body });
      assert.equal(res.status, status, `${code}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error?.code, code);
    }
  });

  test('#69: admin schedule changes flow through the SAME public availability used for booking', async () => {
    const day = cairoDate(10);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const availabilityUrl = (forDay) =>
      `${PUBLIC_AVAILABILITY}?doctor=${testDoctorSlug}&services=${testServiceSlug}`
      + `&from=${forDay}&to=${forDay}`;

    // 1. Recurring weekly hours publish bookable slots for the doctor.
    const added = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday, starts_at_local: '09:00', ends_at_local: '17:00' },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.data.weekly_hours.length, 1);
    const weekly = added.body.data.weekly_hours[0];
    assert.ok(Object.keys(weekly).sort().join() === WEEKLY_ROW_FIELDS.join());
    assert.equal(weekly.starts_at_local, '09:00');
    assert.equal(weekly.ends_at_local, '17:00');

    const published = await publicApiGet(availabilityUrl(day));
    assert.equal(published.status, 200, JSON.stringify(published.body));
    const publishedDay = published.body.data.days[0];
    assert.equal(publishedDay.code, null, JSON.stringify(publishedDay));
    assert.ok(publishedDay.slots.length > 0, 'expected bookable slots after publishing weekly hours');

    // 1b. Overlap correctness for the same doctor + weekday. The availability
    // generator walks every stored window, so overlapping windows would emit
    // the same slot start twice — the RPC refuses them transactionally under
    // the doctor row lock, while ADJACENT windows (start == other's end) and
    // other weekdays stay allowed.
    const overlapping = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday, starts_at_local: '10:00', ends_at_local: '12:00' },
    });
    assert.equal(overlapping.status, 409, JSON.stringify(overlapping.body));
    assert.equal(overlapping.body.error?.code, 'overlapping_window');

    const contains = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday, starts_at_local: '08:00', ends_at_local: '09:30' },
    });
    assert.equal(contains.status, 409, JSON.stringify(contains.body));
    assert.equal(contains.body.error?.code, 'overlapping_window');

    const exactDuplicate = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday, starts_at_local: '09:00', ends_at_local: '17:00' },
    });
    assert.equal(exactDuplicate.status, 409, JSON.stringify(exactDuplicate.body));
    assert.equal(exactDuplicate.body.error?.code, 'duplicate');

    const adjacent = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      body: { weekday, starts_at_local: '17:00', ends_at_local: '20:00' },
    });
    assert.equal(adjacent.status, 201, JSON.stringify(adjacent.body));
    assert.equal(adjacent.body.data.weekly_hours.length, 2);

    // The refused window must have left the stored rows untouched: exactly
    // the two accepted windows remain (09:00-17:00 + adjacent 17:00-20:00).
    const rows = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`);
    assert.equal(rows.status, 200);
    const dayRows = rows.body.data.weekly_hours.filter((row) => row.weekday === weekday);
    assert.equal(dayRows.length, 2, JSON.stringify(dayRows));
    assert.deepEqual(
      dayRows.map((row) => `${row.starts_at_local}-${row.ends_at_local}`).sort(),
      ['09:00-17:00', '17:00-20:00'],
    );

    // Through the public seam, every slot start stays unique after the
    // same-day additions.
    const uniqueDay = (await publicApiGet(availabilityUrl(day))).body.data.days[0];
    const slotLabels = uniqueDay.slots.map((slot) => slot.label);
    assert.equal(new Set(slotLabels).size, slotLabels.length,
      `slot starts must be unique: ${JSON.stringify(slotLabels)}`);

    const saveReviewedException = async (body) => {
      const path = `/schedule/${testDoctorSlug}/exceptions/${day}`;
      const preview = await adminCall(path, {
        method: 'PUT',
        body,
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      assert.equal(preview.body.data.affected.length, 0);
      assert.ok(preview.body.data.preview.id);
      const confirmed = await adminCall(`${path}/confirm`, {
        method: 'POST',
        body: { preview_id: preview.body.data.preview.id },
      });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      return confirmed;
    };

    // 2. A reviewed date-specific closure removes slots from the public seam.
    const closed = await saveReviewedException({
      kind: 'closed', reason_en: 'Admin API integration closure',
    });
    assert.equal(closed.body.data.affected_count, 0);
    assert.ok(Object.keys(closed.body.data.exception).sort().join() === EXCEPTION_ROW_FIELDS.join());

    const closedDay = (await publicApiGet(availabilityUrl(day))).body.data.days[0];
    assert.equal(closedDay.code, 'closed');
    assert.equal(closedDay.slots.length, 0);

    // 3. Adjusted hours (kind 'hours') replace the day window exactly.
    const adjusted = await saveReviewedException({
      kind: 'hours', starts_at_local: '10:00', ends_at_local: '14:00',
    });
    assert.equal(adjusted.body.data.exception.starts_at_local, '10:00');
    assert.equal(adjusted.body.data.exception.ends_at_local, '14:00');
    const adjustedDay = (await publicApiGet(availabilityUrl(day))).body.data.days[0];
    assert.equal(adjustedDay.code, null, JSON.stringify(adjustedDay));
    assert.ok(adjustedDay.slots.length > 0);
    const toCairoTime = (isoString) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(isoString));
    for (const slot of adjustedDay.slots) {
      const time = toCairoTime(slot.start);
      assert.ok(time >= '10:00' && time <= '13:45',
        `slot ${slot.label} (${time}) must sit inside the adjusted 10:00-14:00 window`);
    }

    // 4. Deleting the exception returns the recurring weekly result.
    const deleted = await adminCall(`/schedule/${testDoctorSlug}/exceptions/${day}`, {
      method: 'DELETE',
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    const restoredDay = (await publicApiGet(availabilityUrl(day))).body.data.days[0];
    assert.equal(restoredDay.code, null);
    assert.ok(restoredDay.slots.length > 0);

    // Every schedule change above was audited with the acting administrator.
    const audit = await service.from('clinic_admin_audit').select('*')
      .in('actor_user_id', adminUserIds)
      .order('created_at', { ascending: false })
      .limit(2);
    assert.ifError(audit.error);
    const actions = audit.data.map((r) => r.action);
    assert.ok(actions.includes('schedule_exception.set'), JSON.stringify(actions));
  });

  test('#69: deactivating a doctor through the API removes it from the public catalog', async () => {
    const hidden = await adminCall(`/doctors/${testDoctorSlug}`, {
      method: 'PATCH',
      body: { is_active: false },
    });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body));

    const publicDuring = await publicApiGet(PUBLIC_DOCTORS);
    assert.equal(publicDuring.status, 200);
    assert.ok(!publicDuring.body.data.some((d) => d.slug === testDoctorSlug));

    // Restore so the audit/cascade cleanups keep coherent fixtures.
    const shown = await adminCall(`/doctors/${testDoctorSlug}`, {
      method: 'PATCH',
      body: { is_active: true },
    });
    assert.equal(shown.status, 200);
    const publicAfter = await publicApiGet(PUBLIC_DOCTORS);
    const row = publicAfter.body.data.find((d) => d.slug === testDoctorSlug);
    assert.ok(row, 're-activated doctor is publicly visible again');
    assert.ok(row.services.some((s) => s.slug === testServiceSlug),
      'eligibility pairs surface through the public doctor catalog');
  });

  test('#69: receptionist, patient, and anonymous callers are denied every admin mutation and protected read', async () => {
    const day = cairoDate(5);
    const routes = [
      // POST bodies mirror the valid request shapes production callers must
      // present: the role verdict RPC (not body validation) must deny them.
      // Reusing the fixture slugs keeps any lost denial visible as a loud
      // duplicate conflict instead of silently adding catalog rows.
      ['/doctors', 'POST', {
        slug: testDoctorSlug,
        name_ar: 'غير مصرح',
        name_en: 'Unauthorized',
        specialty_ar: 'اختبار',
        specialty_en: 'Test',
      }],
      [`/doctors/${testDoctorSlug}`, 'PATCH', { name_en: 'Should never apply' }],
      ['/services', 'GET'],
      ['/services', 'POST', {
        slug: testServiceSlug,
        name_ar: 'خدمة غير مصرح',
        name_en: 'Unauthorized',
        duration_minutes: 30,
        buffer_minutes: 0,
      }],
      [`/services/${testServiceSlug}`, 'PATCH', { duration_minutes: 5 }],
      [`/doctor-services?doctor=${testDoctorSlug}`, 'GET'],
      ['/doctor-services', 'POST', { doctor: testDoctorSlug, service: testServiceSlug }],
      [`/doctor-services/${testDoctorSlug}/${testServiceSlug}`, 'DELETE'],
      [`/schedule/${testDoctorSlug}/weekly-hours`, 'GET'],
      [`/schedule/${testDoctorSlug}/weekly-hours`, 'POST',
        { weekday: 1, starts_at_local: '09:00', ends_at_local: '10:00' }],
      [`/schedule/${testDoctorSlug}/weekly-hours/${VALID_UUID}`, 'DELETE'],
      [`/schedule/${testDoctorSlug}/exceptions`, 'GET'],
      [`/schedule/${testDoctorSlug}/exceptions/${day}`, 'PUT', { kind: 'closed' }],
      [`/schedule/${testDoctorSlug}/exceptions/${day}`, 'DELETE'],
    ];

    for (const [label, token] of [['receptionist', receptionistToken], ['patient', patientToken]]) {
      for (const [path, method, body] of routes) {
        const res = await adminCall(path, { method, body, token });
        assert.equal(res.status, 403, `${label} ${method} ${path}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error?.code, 'forbidden', `${label} ${method} ${path}`);
      }
    }

    // Anonymous callers lack the bearer credential entirely: 401 before any
    // route validation or data access.
    for (const [path, method] of routes) {
      const res = await adminCall(path, { method, token: null });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal(res.body.error?.code, 'unauthorized', `${method} ${path}`);
    }
  });

  test('#69: inactive administrators are denied the new routes as well', async () => {
    const readDenied = await adminCall('/doctors', { token: inactiveAdminToken });
    assert.equal(readDenied.status, 403);
    assert.equal(readDenied.body.error?.code, 'forbidden');

    const writeDenied = await adminCall(`/schedule/${testDoctorSlug}/weekly-hours`, {
      method: 'POST',
      token: inactiveAdminToken,
      body: { weekday: 1, starts_at_local: '09:00', ends_at_local: '10:00' },
    });
    assert.equal(writeDenied.status, 403);
    assert.equal(writeDenied.body.error?.code, 'forbidden');
  });

  test('#69/#218: direct RPC calls to the new administrator seams are denied', async () => {
    for (const [label, token] of [['receptionist', receptionistToken], ['patient', patientToken]]) {
      const client = createClient(URL, ANON_KEY, {
        auth: { persistSession: false },
        global: { headers: { authorization: `Bearer ${token}` } },
      });
      const verdicts = [
        await client.rpc('admin_list_doctors'),
        await client.rpc('admin_add_doctor_service', {
          p_doctor: testDoctorSlug, p_service: testServiceSlug,
        }),
        await client.rpc('admin_add_weekly_hours', {
          p_doctor: testDoctorSlug,
          p_patch: { weekday: 1, starts_at_local: '09:00', ends_at_local: '10:00' },
        }),
        await client.rpc('admin_set_schedule_exception', {
          p_doctor: testDoctorSlug,
          p_date: cairoDate(5),
          p_patch: { kind: 'closed' },
        }),
        await client.rpc('admin_get_clinic_payment_settings'),
        await client.rpc('admin_update_clinic_payment_settings', {
          p_patch: { payment_method_name: 'Unauthorized test write' },
        }),
        await client.rpc('admin_update_clinic_settings_with_payment', {
          p_patch: { payment_method_name: 'Unauthorized test write' },
        }),
        await client.rpc('admin_create_service_with_deposit', {
          p_patch: {
            slug: `unauthorized-${RUN_TAG}`,
            name_ar: 'خدمة ممنوعة',
            name_en: 'Forbidden Service',
            deposit_percentage: 25,
          },
        }),
        await client.rpc('admin_update_service_with_deposit', {
          p_service: testServiceSlug,
          p_patch: { deposit_percentage: 25 },
        }),
      ];
      for (const { data, error } of verdicts) {
        if (error) {
          assert.ok(
            error.code === '42501' || error.code === 'P0001' || error.message.includes('forbidden'),
            label,
          );
        } else {
          assert.equal(data?.ok, false, label);
          assert.equal(data?.code, 'forbidden', label);
        }
      }
    }

    // The most sensitive single deletion — a schedule exception — is called
    // DIRECTLY by a receptionist against a row the administrator just stored:
    // the RPC must refuse it AND leave the row exactly as it was (no effect,
    // no audit write).
    const guarded = cairoDate(12);
    const seeded = await adminCall(`/schedule/${testDoctorSlug}/exceptions/${guarded}`, {
      method: 'PUT',
      body: {
        kind: 'closed',
        reason_ar: 'سبب اختبار حذف الإجازة',
        reason_en: 'Direct-RPC guard fixture',
      },
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const seededConfirmed = await adminCall(`/schedule/${testDoctorSlug}/exceptions/${guarded}/confirm`, {
      method: 'POST', body: { preview_id: seeded.body.data.preview.id },
    });
    assert.equal(seededConfirmed.status, 200, JSON.stringify(seededConfirmed.body));

    const receptionistClient = createClient(URL, ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { authorization: `Bearer ${receptionistToken}` } },
    });
    const denied = await receptionistClient.rpc('admin_delete_schedule_exception', {
      p_doctor: testDoctorSlug,
      p_date: guarded,
    });
    if (denied.error) {
      assert.ok(
        denied.error.code === '42501' || denied.error.code === 'P0001'
          || denied.error.message.includes('forbidden'),
      );
    } else {
      assert.equal(denied.data?.ok, false);
      assert.equal(denied.data?.code, 'forbidden');
    }

    const survivor = await service.from('schedule_exceptions').select('kind, exception_date')
      .eq('doctor_slug', testDoctorSlug)
      .eq('exception_date', guarded);
    assert.ifError(survivor.error);
    assert.equal(survivor.data?.length, 1, 'denied deletion must have NO effect on the stored row');
    assert.equal(survivor.data?.[0]?.kind, 'closed');

    // And the refused call wrote nothing to the audit trail: no
    // schedule_exception.delete row may exist for this pair yet.
    const noAudit = await service.from('clinic_admin_audit').select('action')
      .eq('action', 'schedule_exception.delete')
      .eq('entity_id', `${testDoctorSlug}/${guarded}`);
    assert.ifError(noAudit.error);
    assert.equal(noAudit.data?.length, 0, 'a refused delete must not write an audit row');

    // Clean the fixture through the administrator seam (also proves it was
    // still there: an absent row would answer 404).
    const removed = await adminCall(`/schedule/${testDoctorSlug}/exceptions/${guarded}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const deleteAudit = await service.from('clinic_admin_audit').select('changes')
      .eq('action', 'schedule_exception.delete')
      .eq('entity_id', `${testDoctorSlug}/${guarded}`)
      .single();
    assert.ifError(deleteAudit.error);
    assert.ok(deleteAudit.data.changes.some(
      (change) => change.field === 'reason_ar'
        && change.before === 'سبب اختبار حذف الإجازة' && change.after === null,
    ));
    assert.ok(deleteAudit.data.changes.some(
      (change) => change.field === 'reason_en'
        && change.before === 'Direct-RPC guard fixture' && change.after === null,
    ));

    // Anonymous database callers hold no EXECUTE grant on the admin RPCs.
    const anonClient = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const anonList = await anonClient.rpc('admin_list_doctors');
    const anonDelete = await anonClient.rpc('admin_delete_schedule_exception', {
      p_doctor: testDoctorSlug, p_date: guarded,
    });
    assert.ok(anonList.error, 'anonymous list RPC must be refused at the grant level');
    assert.ok(anonDelete.error, 'anonymous delete RPC must be refused at the grant level');
  });

  test('#69: wrong verbs on the new routes are 405 after the credential gates', async () => {
    for (const [path, method] of [
      ['/doctors', 'PUT'],
      ['/doctors', 'DELETE'],
      [`/services/${testServiceSlug}`, 'DELETE'],
      [`/schedule/${testDoctorSlug}/weekly-hours`, 'PUT'],
      [`/schedule/${testDoctorSlug}/exceptions`, 'POST'],
      [`/schedule/${testDoctorSlug}/exceptions/${cairoDate(2)}`, 'GET'],
    ]) {
      const res = await adminCall(path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.body.error?.code, 'method_not_allowed', `${method} ${path}`);
    }
  });
});
