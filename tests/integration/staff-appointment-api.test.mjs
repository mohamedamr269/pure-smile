// API-boundary integration tests for the receptionist appointment-management
// Edge Function routes (issue #67).
//
// Exercises the DEPLOYED HTTP surface of `staff-appointment-api`
// (/functions/v1/staff-appointment-api/v1/staff/appointments) against an
// ISOLATED local Supabase stack with real Postgres RLS, exclusion constraints,
// availability re-checking, same-patient overlap prevention, and role gates.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL          - e.g. http://127.0.0.1:54321 (from `supabase start`)
//   SUPABASE_TEST_SERVICE_KEY  - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY     - that stack's anon key
//
// If not configured, every test is SKIPPED plus one explicit unavailability
// failure at the end, mirroring the other suites' honest-reporting contract.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-pass-67';

const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY) && loopback;

const describeHelper = tested ? describe : describe.skip;

const RUN_TAG = crypto.randomBytes(6).toString('hex');
const FUNCTION_BASE = `${URL}/functions/v1/staff-appointment-api/v1/staff/appointments`;

const DOCTOR_1 = 'dr-mariam-ahmed';
const DOCTOR_2 = 'dr-omar-hassan';
const SERVICE = 'teeth-cleaning';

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

describeHelper('receptionist appointment management API (issue #67) on isolated Supabase', () => {
  let service;
  let receptionistToken;
  let adminToken;
  let patientToken;
  let patientRecordId;
  let patientRecordId2;
  let patientCode;
  const createdUserIds = [];
  const createdAppointmentIds = [];
  const createdPatientRecordIds = [];
  let snapshot = null;
  const scheduleFrom = addDays(cairoToday(), 1);
  const scheduleTo = addDays(cairoToday(), 10);

  const snapshotFixtures = async () => {
    const [services, eligibility, weeklyHours, exceptions] = await Promise.all([
      service.from('services').select('slug,duration_minutes,buffer_minutes').eq('slug', SERVICE),
      service.from('doctor_services').select('*').in('doctor_slug', [DOCTOR_1, DOCTOR_2]),
      service.from('doctor_weekly_hours').select('*').in('doctor_slug', [DOCTOR_1, DOCTOR_2]),
      service.from('schedule_exceptions').select('*')
        .in('doctor_slug', [DOCTOR_1, DOCTOR_2])
        .gte('exception_date', scheduleFrom).lte('exception_date', scheduleTo),
    ]);
    for (const result of [services, eligibility, weeklyHours, exceptions]) assert.ifError(result.error);
    return {
      service: services.data?.[0] ?? null,
      eligibility: eligibility.data ?? [],
      weeklyHours: weeklyHours.data ?? [],
      exceptions: exceptions.data ?? [],
    };
  };

  const restoreFixtures = async () => {
    if (!snapshot || !service) return;
    const doctorSlugs = [DOCTOR_1, DOCTOR_2];

    const currentHours = await service.from('doctor_weekly_hours').select('id')
      .in('doctor_slug', doctorSlugs);
    assert.ifError(currentHours.error);
    const oldHourIds = new Set(snapshot.weeklyHours.map((row) => row.id));
    const addedHourIds = (currentHours.data ?? []).filter((row) => !oldHourIds.has(row.id)).map((row) => row.id);
    if (addedHourIds.length) {
      const removed = await service.from('doctor_weekly_hours').delete().in('id', addedHourIds);
      assert.ifError(removed.error);
    }

    const oldEligibility = new Set(snapshot.eligibility.map((row) => `${row.doctor_slug}|${row.service_slug}`));
    for (const doctorSlug of doctorSlugs) {
      if (!oldEligibility.has(`${doctorSlug}|${SERVICE}`)) {
        const removed = await service.from('doctor_services').delete()
          .match({ doctor_slug: doctorSlug, service_slug: SERVICE });
        assert.ifError(removed.error);
      }
    }

    if (snapshot.service) {
      const restored = await service.from('services').update({
        duration_minutes: snapshot.service.duration_minutes,
        buffer_minutes: snapshot.service.buffer_minutes,
      }).eq('slug', SERVICE);
      assert.ifError(restored.error);
    }

    const cleared = await service.from('schedule_exceptions').delete()
      .in('doctor_slug', doctorSlugs)
      .gte('exception_date', scheduleFrom).lte('exception_date', scheduleTo);
    assert.ifError(cleared.error);
    if (snapshot.exceptions.length) {
      const restored = await service.from('schedule_exceptions').insert(snapshot.exceptions);
      assert.ifError(restored.error);
    }
  };

  const apiCall = async (pathSuffix, { method = 'GET', body, token = receptionistToken } = {}) => {
    const headers = {
      apikey: ANON_KEY,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { persistSession: false } });
    snapshot = await snapshotFixtures();

    const serviceSetup = await service.from('services')
      .update({ duration_minutes: 30, buffer_minutes: 10 }).eq('slug', SERVICE);
    assert.ifError(serviceSetup.error);

    for (const doctorSlug of [DOCTOR_1, DOCTOR_2]) {
      const eligibility = await service.from('doctor_services').upsert(
        { doctor_slug: doctorSlug, service_slug: SERVICE },
        { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
      );
      assert.ifError(eligibility.error);
      for (let weekday = 0; weekday < 7; weekday += 1) {
        const hours = await service.from('doctor_weekly_hours').upsert(
          { doctor_slug: doctorSlug, weekday, starts_at_local: '00:00:00', ends_at_local: '23:59:00' },
          { ignoreDuplicates: true, onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' },
        );
        assert.ifError(hours.error);
      }
    }

    const clearExceptions = await service.from('schedule_exceptions').delete()
      .in('doctor_slug', [DOCTOR_1, DOCTOR_2])
      .gte('exception_date', scheduleFrom).lte('exception_date', scheduleTo);
    assert.ifError(clearExceptions.error);

    // 1. Provision receptionist user
    const recepEmail = `recep-${RUN_TAG}@clinic-test.local`;
    const { data: recepUser, error: recepErr } = await service.auth.admin.createUser({
      email: recepEmail,
      password: STAFF_PASSWORD,
      email_confirm: true,
    });
    assert.ifError(recepErr);
    createdUserIds.push(recepUser.user.id);

    const { error: recepStaffErr } = await service.from('staff_members').insert({
      user_id: recepUser.user.id,
      display_name: 'Receptionist Test',
      role: 'receptionist',
      is_active: true,
    });
    assert.ifError(recepStaffErr);

    const recepClient = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const { data: recepSession } = await recepClient.auth.signInWithPassword({
      email: recepEmail,
      password: STAFF_PASSWORD,
    });
    receptionistToken = recepSession.session.access_token;

    // 2. Provision admin user
    const adminEmail = `admin-${RUN_TAG}@clinic-test.local`;
    const { data: adminUser, error: adminErr } = await service.auth.admin.createUser({
      email: adminEmail,
      password: STAFF_PASSWORD,
      email_confirm: true,
    });
    assert.ifError(adminErr);
    createdUserIds.push(adminUser.user.id);

    const { error: adminStaffErr } = await service.from('staff_members').insert({
      user_id: adminUser.user.id,
      display_name: 'Admin Test',
      role: 'administrator',
      is_active: true,
    });
    assert.ifError(adminStaffErr);

    const adminClient = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const { data: adminSession } = await adminClient.auth.signInWithPassword({
      email: adminEmail,
      password: STAFF_PASSWORD,
    });
    adminToken = adminSession.session.access_token;

    // 3. Provision plain patient user (no staff row)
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

    // 4. Create patient records
    // The booking contact validator only accepts 10-15 digits; RUN_TAG is
    // hexadecimal, so map it into digits for per-run unique phone prefixes.
    const PHONE_TAG = [...RUN_TAG]
      .map((character) => String(Number.parseInt(character, 16) % 10))
      .join('');
    const { data: pr1 } = await service.from('patient_records').insert({
      full_name: `Patient One ${RUN_TAG}`,
      phone: `+20101${PHONE_TAG.slice(0, 7)}`,
      email: `patient1-${RUN_TAG}@example.com`,
    }).select('id,patient_code').single();
    patientRecordId = pr1.id;
    patientCode = pr1.patient_code;
    createdPatientRecordIds.push(patientRecordId);

    const { data: pr2 } = await service.from('patient_records').insert({
      full_name: `Patient Two ${RUN_TAG}`,
      phone: `+20102${PHONE_TAG.slice(0, 7)}`,
      email: `patient2-${RUN_TAG}@example.com`,
    }).select('id').single();
    patientRecordId2 = pr2.id;
    createdPatientRecordIds.push(patientRecordId2);
  });

  after(async () => {
    if (!service) return;
    for (const id of createdAppointmentIds) {
      await service.from('appointment_services').delete().eq('appointment_id', id);
      await service.from('appointment_access_tokens').delete().eq('appointment_id', id);
      await service.from('appointments').delete().eq('id', id);
    }
    for (const id of createdPatientRecordIds) {
      await service.from('patient_records').delete().eq('id', id);
    }
    for (const uid of createdUserIds) {
      await service.from('staff_members').delete().eq('user_id', uid);
      await service.auth.admin.deleteUser(uid);
    }
    await restoreFixtures();
  });

  test('roster query filters by Cairo range, doctor, status, and partial Booking/Patient IDs', async () => {
    const targetDate = addDays(cairoToday(), 3);
    const created = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: `${targetDate}T09:00:00Z`,
      },
    });
    assert.equal(created.status, 201);
    const appointment = created.body.data.appointment;
    createdAppointmentIds.push(appointment.id);

    const res = await apiCall(
      `?date_from=${targetDate}&date_to=${targetDate}&doctor=${DOCTOR_1}&status=confirmed&query=${appointment.booking_reference.slice(2, 5)}&limit=10&offset=0`,
    );
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.data.items));
    assert.ok(typeof res.body.data.total === 'number');
    assert.equal(res.body.data.limit, 10);
    assert.equal(res.body.data.offset, 0);
    assert.equal(res.body.data.items.some((row) => row.id === appointment.id), true);

    const byPatientCode = await apiCall(
      `?date_from=${targetDate}&date_to=${targetDate}&doctor=${DOCTOR_1}&status=confirmed&query=${patientCode.slice(1, 4)}`,
    );
    assert.equal(byPatientCode.status, 200);
    assert.equal(byPatientCode.body.data.items.some((row) => row.id === appointment.id), true);
  });

  test('staff can create appointment for a selected patient', async () => {
    const targetDate = addDays(cairoToday(), 4);
    const startInstant = `${targetDate}T09:00:00Z`;

    const res = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: startInstant,
      },
    });

    assert.equal(res.status, 201);
    assert.ok(res.body.data.appointment.id);
    assert.ok(res.body.data.appointment.booking_reference);
    createdAppointmentIds.push(res.body.data.appointment.id);
  });

  test('collision behavior: same doctor overlap is atomically denied with 409 conflict', async () => {
    const targetDate = addDays(cairoToday(), 5);
    const startInstant = `${targetDate}T10:00:00Z`;

    // First booking
    const first = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: startInstant,
      },
    });
    assert.equal(first.status, 201);
    createdAppointmentIds.push(first.body.data.appointment.id);

    // Conflicting booking for doctor at same time with different patient
    const second = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId2,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: startInstant,
      },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'conflict');
  });

  test('collision behavior: same patient overlap with different doctor is atomically denied with 409 conflict', async () => {
    const targetDate = addDays(cairoToday(), 6);
    const startInstant = `${targetDate}T11:00:00Z`;

    // First booking for patient with Doctor 1
    const first = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: startInstant,
      },
    });
    assert.equal(first.status, 201);
    createdAppointmentIds.push(first.body.data.appointment.id);

    // Overlapping booking for same patient with Doctor 2
    const second = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_2,
        services: [SERVICE],
        start: startInstant,
      },
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'conflict');
  });

  test('staff can reschedule an appointment and collisions are rejected', async () => {
    const targetDate = addDays(cairoToday(), 7);
    const originalStart = `${targetDate}T09:00:00Z`;
    const blockedStart = `${targetDate}T10:00:00Z`;
    const newStart = `${targetDate}T12:00:00Z`;

    const createRes = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: originalStart,
      },
    });
    assert.equal(createRes.status, 201);
    const apptId = createRes.body.data.appointment.id;
    createdAppointmentIds.push(apptId);

    const blocker = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId2,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: blockedStart,
      },
    });
    assert.equal(blocker.status, 201);
    createdAppointmentIds.push(blocker.body.data.appointment.id);

    const collision = await apiCall(`/${apptId}/reschedule`, {
      method: 'POST',
      body: { start: blockedStart },
    });
    assert.equal(collision.status, 409);
    assert.equal(collision.body.error.code, 'conflict');

    // A non-overlapping slot remains available.
    const reschedRes = await apiCall(`/${apptId}/reschedule`, {
      method: 'POST',
      body: { start: newStart },
    });
    assert.equal(reschedRes.status, 200);
    assert.equal(reschedRes.body.data.rescheduled, true);
  });

  test('staff can update allowed status and cancel an appointment', async () => {
    const targetDate = addDays(cairoToday(), 8);
    const start = `${targetDate}T09:00:00Z`;

    const createRes = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start,
      },
    });
    assert.equal(createRes.status, 201);
    const apptId = createRes.body.data.appointment.id;
    createdAppointmentIds.push(apptId);

    // Update status to completed
    const statusRes = await apiCall(`/${apptId}/status`, {
      method: 'PATCH',
      body: { status: 'completed' },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.appointment.status, 'completed');

    // Cancel an appointment
    const targetDate2 = addDays(cairoToday(), 9);
    const start2 = `${targetDate2}T09:00:00Z`;
    const createRes2 = await apiCall('', {
      method: 'POST',
      body: {
        patient_id: patientRecordId,
        doctor: DOCTOR_1,
        services: [SERVICE],
        start: start2,
      },
    });
    assert.equal(createRes2.status, 201);
    const apptId2 = createRes2.body.data.appointment.id;
    createdAppointmentIds.push(apptId2);

    const cancelRes = await apiCall(`/${apptId2}/cancel`, {
      method: 'POST',
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.data.cancelled, true);
  });

  test('#208: unresolved disrupted appointments stay visible and staff resolve them through the authorized workflow', async () => {
    const day = addDays(cairoToday(), 10);
    const createDisrupted = async (start, patient) => {
      const created = await apiCall('', {
        method: 'POST',
        body: { patient_id: patient, doctor: DOCTOR_1, services: [SERVICE], start },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const appointment = created.body.data.appointment;
      createdAppointmentIds.push(appointment.id);
      const marked = await service.from('appointments')
        .update({ status: 'reschedule_required' }).eq('id', appointment.id)
        .select('status, booking_reference').single();
      assert.ifError(marked.error);
      assert.equal(marked.data.status, 'reschedule_required');
      return { ...appointment, booking_reference: marked.data.booking_reference };
    };

    // The patient's disruption notice went unanswered: the visit is neither
    // moved nor cancelled and must be visible to staff for follow-up.
    const rescheduled = await createDisrupted(`${day}T14:00:00Z`, patientRecordId);
    const roster = await apiCall(
      `?date_from=${day}&date_to=${day}&doctor=${DOCTOR_1}&status=reschedule_required&limit=100&offset=0`,
    );
    assert.equal(roster.status, 200, JSON.stringify(roster.body));
    const listed = roster.body.data.items.find((row) => row.id === rescheduled.id);
    assert.ok(listed, 'the unresolved appointment is listed under the staff filter');
    assert.equal(listed.status, 'reschedule_required');
    assert.equal(listed.booking_reference, rescheduled.booking_reference);

    // Unauthorized staff-boundary callers can neither read nor resolve it.
    const anonymous = await apiCall(`?status=reschedule_required`, { token: null });
    assert.equal(anonymous.status, 401);
    const patientCaller = await apiCall(`/${rescheduled.id}/reschedule`, {
      method: 'POST', token: patientToken, body: { start: `${day}T16:00:00Z` },
    });
    assert.equal(patientCaller.status, 403);

    // Staff resolve by rescheduling to a validated current slot: confirmed.
    const staffMove = await apiCall(`/${rescheduled.id}/reschedule`, {
      method: 'POST',
      body: { start: `${day}T16:00:00Z` },
    });
    assert.equal(staffMove.status, 200, JSON.stringify(staffMove.body));
    const resolvedRow = await service.from('appointments').select('status, starts_at')
      .eq('id', rescheduled.id).single();
    assert.ifError(resolvedRow.error);
    assert.equal(resolvedRow.data.status, 'confirmed');
    assert.equal(Date.parse(resolvedRow.data.starts_at), Date.parse(`${day}T16:00:00Z`));

    // Staff resolve a second disrupted visit by cancelling it; the cancelled
    // appointment keeps its terminal state and loses its self-service link.
    const cancelled = await createDisrupted(`${day}T18:00:00Z`, patientRecordId2);
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenRow = await service.from('appointment_access_tokens').insert({
      appointment_id: cancelled.id,
      token_hash: crypto.createHash('sha256').update(rawToken).digest('hex'),
    });
    assert.ifError(tokenRow.error);
    const staffCancel = await apiCall(`/${cancelled.id}/cancel`, { method: 'POST' });
    assert.equal(staffCancel.status, 200, JSON.stringify(staffCancel.body));
    assert.equal(staffCancel.body.data.cancelled, true);
    const cancelledRow = await service.from('appointments').select('status')
      .eq('id', cancelled.id).single();
    assert.ifError(cancelledRow.error);
    assert.equal(cancelledRow.data.status, 'cancelled');
    const remainingToken = await service.from('appointment_access_tokens')
      .select('token_hash').eq('appointment_id', cancelled.id);
    assert.ifError(remainingToken.error);
    assert.equal(remainingToken.data.length, 0, 'staff cancellation revokes the patient link');
  });

  test('role denials: anonymous and patient callers are denied staff operations', async () => {
    // 1. Anonymous request without token -> 401
    const anonRes = await apiCall('', { token: null });
    assert.equal(anonRes.status, 401);

    // 2. Patient token (non-staff) -> 403
    const patientRes = await apiCall('', { token: patientToken });
    assert.equal(patientRes.status, 403);
  });

  test('role denials: receptionist cannot invoke administrator operations', async () => {
    // Receptionist calls admin RPC directly with their token
    const recepClient = createClient(URL, ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { authorization: `Bearer ${receptionistToken}` } },
    });

    const { data, error } = await recepClient.rpc('admin_clinic_analytics', {
      p_from_date: cairoToday(),
      p_to_date: cairoToday(),
    });

    // PostgREST or RPC returns forbidden / error
    if (error) {
      assert.ok(error.code === '42501' || error.message.includes('forbidden') || error.code === 'P0001');
    } else {
      assert.equal(data?.ok, false);
      assert.equal(data?.code, 'forbidden');
    }
  });
});

if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass)', () => {
    const reason = !URL || !SERVICE_KEY || !ANON_KEY
      ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY are not set'
      : `SUPABASE_TEST_URL '${URL}' is not loopback; a hosted project must never be driven`;
    throw new Error(`Integration environment unavailable: ${reason}.`);
  });
}
