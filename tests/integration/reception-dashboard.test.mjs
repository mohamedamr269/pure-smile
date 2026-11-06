// Integration tests for issue #88: the receptionist operational dashboard.
//
//   * The `reception_operational_dashboard` RPC serves staff-shared
//     aggregate operational metrics (Cairo-today/upcoming counts, status
//     breakdown, doctor workload, new/returning patient activity) through
//     the same `is_staff()` boundary as the roster seam, aggregate-only —
//     never patient contact columns.
//   * Filters (date window, doctor, service, status) combine server-side.
//   * The response carries NO revenue, expenses, net totals, ledger rows,
//     or admin analytics fields, and no new finance capability is reachable
//     by a receptionist through direct API/RPC calls.
//   * The administrator keeps the existing finance read (`clinic_finance_entries`
//     via RLS) and the administrator-only analytics RPC untouched.
//   * The exact application binding the staff panel uses
//     (src/lib/receptionDashboard.ts -> fetchReceptionDashboard) behaves
//     identically for the signed-in receptionist session.
//
// They exercise the public API boundary (anon role), the staff panel APIs
// (authenticated employees), and the application bindings against an
// isolated Supabase stack.
//
// STATE-PRESERVATION CONTRACT (identical in spirit to the sibling suites):
// appointments and patient records are scoped to this run's UNIQUE phone
// prefix; finance entries carry this run's UNIQUE category tag and are
// deleted by it; auth users live under the per-run clinic-test.local
// namespace and only accounts this process created are deleted.
//
// The stack URL must be a loopback host; a hosted or malformed URL fails the
// suite before a single client is created. No remote project is touched.
//
// Configuration:
//   SUPABASE_TEST_URL            e.g. http://127.0.0.1:54321 (`supabase start`)
//   SUPABASE_TEST_SERVICE_KEY    the stack's service key
//   SUPABASE_TEST_ANON_KEY       the stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD password for the staff users the suite creates
//
// Missing configuration reports skipped tests — never a silent pass.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { createServer as createViteServer } from 'vite';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const STACK_HOST = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(STACK_HOST);

const tested = Boolean(URL && SERVICE_KEY && ANON_KEY) && loopback;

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

// Skipped run means the suite's fixtures never execute; the missing
// environment is separately reported as a failing test below so the command
// never exits zero on an unconfigured stack.
const describeHelper = tested ? describe : describe.skip;

describeHelper('receptionist operational dashboard (issue #88) on isolated Supabase', () => {
  let service;
  let anon;
  let admin;
  let reception;
  let appServer;
  let appClinicOperations;
  let appSupabase;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const DOCTOR2 = 'dr-omar-hassan';
  const DOCTOR3 = 'dr-nour-ali';
  const SERVICE = 'teeth-cleaning';
  const SERVICE2 = 'teeth-whitening';

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Booking-suite-style phone budget: the contact-validation boundary
  // (migration 20261105180000) accepts 10..15 digits, so the run prefix
  // stays 10 digits with a 2-digit fixture suffix appended per phone.
  const PHONE_PREFIX = `+2010${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const ADMIN_EMAIL = `reception-dash-admin-${RUN_TAG}@clinic-test.local`;
  const RECEPTION_EMAIL = `reception-dash-staff-${RUN_TAG}@clinic-test.local`;
  const FINANCE_CATEGORY = `reception-dash-${RUN_TAG}`;

  // Quarantined fixture days: no sibling suite books ~120 days out, so the
  // exact window isolates this run's fixtures from the shared stack. (The
  // default-window assertions still use deltas, so any day remains save.)
  const DAY_F0 = addDays(cairoToday(), 119);
  const DAY_F1 = addDays(cairoToday(), 120);
  const DAY_F2 = addDays(cairoToday(), 121);

  const createdUserIds = [];
  let patientRecordReturningId = null;
  let patientRecordNewId = null;
  let suiteErrors = [];

  const cleanupOwnedAppointments = async () => {
    const { data: owned, error } = await service
      .from('appointments')
      .select('id')
      .like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(error);
    const ids = (owned ?? []).map((r) => r.id);
    if (ids.length > 0) {
      const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      assert.ifError(tok.error);
    }
    const svc = await service.from('appointment_services').delete().in('appointment_id', ids);
    assert.ifError(svc.error);
    const appt = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(appt.error);
  };

  const cleanupOwnedPatientRecords = async () => {
    const del = await service.from('patient_records').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(del.error);
  };

  const cleanupOwnedFinanceEntries = async () => {
    const del = await service.from('clinic_finance_entries').delete().eq('category', FINANCE_CATEGORY);
    assert.ifError(del.error);
  };

  /**
   * Direct fixture insert (service-role): bypasses the public intake but not
   * the doctor overlap exclusion constraint — every fixture below reserves
   * its own quarantined day and off-hour block so repeated runs of the whole
   * integration set on one shared local stack can never collide.
   */
  const insertFixture = async (fields) => {
    const { data, error } = await service.from('appointments').insert(fields).select('id').single();
    assert.ifError(error);
    return data;
  };

  /**
   * Crashed-run sweep: a prior run of this suite that died before its after()
   * previously left quarantined slots occupied, breaking both the doctor
   * overlap exclusion and this suite's exact delta assertions. The suite's
   * fixture namespace is uniquely name-tagged ("Dash %" full names and the
   * "reception-dash-" finance category), so a deterministic sweep cannot
   * touch sibling suites' data or operator rows on the isolated loopback
   * stack.
   */
  const sweepCrashedRunFixtures = async () => {
    const stale = await service.from('appointments')
      .select('id')
      .ilike('full_name', 'Dash %');
    assert.ifError(stale.error);
    const ids = (stale.data ?? []).map((row) => row.id);
    if (ids.length > 0) {
      const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      assert.ifError(tok.error);
      const items = await service.from('appointment_services').delete().in('appointment_id', ids);
      assert.ifError(items.error);
      const appts = await service.from('appointments').delete().in('id', ids);
      assert.ifError(appts.error);
    }
    const records = await service.from('patient_records').delete().ilike('full_name', 'Dash %');
    assert.ifError(records.error);
    const finance = await service.from('clinic_finance_entries').delete().like('category', 'reception-dash-%');
    assert.ifError(finance.error);
  };

  const createStaffAccount = async (email, role) => {
    const created = await service.auth.admin.createUser({
      email, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: `Reception Dash Test ${role}`, is_active: true, role,
    });
    assert.ifError(roster.error);
    return created.data.user.id;
  };

  const signIn = async (client, email) => {
    const { error } = await client.auth.signInWithPassword({ email, password: STAFF_PASSWORD });
    assert.ifError(error);
  };

  const appSignIn = async (email) => {
    const { error } = await appSupabase.supabase.auth.signInWithPassword({ email, password: STAFF_PASSWORD });
    assert.ifError(error);
  };

  /** Calls a named numeric metric for a given RPC window (deltas are exact). */
  const metric = async (client, params, path) => {
    const res = await client.rpc('reception_operational_dashboard', params);
    assert.ifError(res.error);
    assert.equal(res.data.ok, true);
    const value = path.reduce((acc, key) => (acc == null ? undefined : acc[key]), res.data);
    assert.ok(Number.isFinite(value), `metric ${path.join('.')} is numeric (got ${JSON.stringify(value)})`);
    return value;
  };

  /** Total appointments for one doctor in the doctor_workload rows (0 when absent). */
  const workloadTotal = async (client, params, doctorSlug) => {
    const res = await client.rpc('reception_operational_dashboard', params);
    assert.ifError(res.error);
    assert.equal(res.data.ok, true);
    const row = (res.data.doctor_workload ?? []).find((w) => w.doctor_slug === doctorSlug);
    return row ? row.total : 0;
  };

  const dashboardData = (res, label) => {
    assert.equal(res.data.ok, true, `${label}: the dashboard call succeeds (${JSON.stringify(res.data)})`);
    return res.data;
  };

  const assertNoFinanceShape = (report, label) => {
    const lower = JSON.stringify(report).toLowerCase();
    for (const forbidden of ['revenue', 'expense', 'net_income', 'daily_ledger', 'monthly_ledger', 'finance', 'currency']) {
      assert.ok(!lower.includes(forbidden), `${label}: the operational dashboard must not carry "${forbidden}"`);
    }
  };

  before(async () => {
    process.env.VITE_SUPABASE_URL = URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    appServer = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    appClinicOperations = await appServer.ssrLoadModule('/src/lib/clinicOperations.ts');

    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    admin = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    reception = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    // Per-run accounts live in the per-run namespace; pre-existing accounts
    // from previously crashed runs share exact prefixes and get removed.
    // Stale quarantined fixtures from crashed runs are swept first so the
    // exclusion constraint and the delta assertions start from a clean base.
    await sweepCrashedRunFixtures();
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^reception-dash-(admin|staff)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    await createStaffAccount(ADMIN_EMAIL, 'administrator');
    await createStaffAccount(RECEPTION_EMAIL, 'receptionist');
    await signIn(admin, ADMIN_EMAIL);
    await signIn(reception, RECEPTION_EMAIL);

    // All app lib modules share one client instance; a session makes the
    // bindings behave exactly like the signed-in staff panel.
    appSupabase = await appServer.ssrLoadModule('/src/lib/supabase.ts');
    await appSignIn(ADMIN_EMAIL);
  });

  after(async () => {
    suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('appointments+tokens+items', () => cleanupOwnedAppointments());
      await track('patient records', () => cleanupOwnedPatientRecords());
      await track('finance entries', () => cleanupOwnedFinanceEntries());
      for (const id of createdUserIds) {
        await track(`auth user ${id}`, () => service.auth.admin.deleteUser(id));
      }
    }
    if (appServer) await track('Vite SSR test server', () => appServer.close());
    if (originalViteSupabaseEnv.url === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = originalViteSupabaseEnv.url;
    if (originalViteSupabaseEnv.anonKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = originalViteSupabaseEnv.anonKey;
    if (suiteErrors.length > 0) {
      console.error(`[reception-dashboard tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  test('staff can read the operational dashboard; anonymous callers cannot', async () => {
    const asReception = await reception.rpc('reception_operational_dashboard', {});
    assert.ifError(asReception.error);
    const data = dashboardData(asReception, 'receptionist');
    assert.equal(String(data.cairo_today), cairoToday(), 'cairo_today reports the Cairo day');
    for (const key of ['date_range', 'summary', 'doctor_workload', 'patient_activity']) {
      assert.ok(key in data, `the aggregate shape carries "${key}"`);
    }
    assert.deepEqual(
      Object.keys(data.summary.status_breakdown).sort(),
      ['cancelled', 'completed', 'confirmed', 'pending'],
      'the status breakdown covers every known status',
    );
    assertNoFinanceShape(data, 'receptionist');

    const asAdmin = await admin.rpc('reception_operational_dashboard', {});
    assert.ifError(asAdmin.error);
    assert.equal(asAdmin.data.ok, true, 'the administrator shares the operational seam');
    assertNoFinanceShape(asAdmin.data, 'administrator');

    const refused = await anon.rpc('reception_operational_dashboard', {});
    if (refused.error) {
      assert.ok(refused.error, 'anonymous RPC access is denied');
      return;
    }
    assert.equal(refused.data.ok, false, 'anonymous callers receive a refusal, not data');
    assert.equal(refused.data.code, 'forbidden');
    assert.equal(refused.data.summary.total_appointments, 0);

    const direct = await anon.from('appointments').select('*');
    assert.ok(direct.error || (Array.isArray(direct.data) && direct.data.length === 0),
      'anonymous direct appointment reads stay denied or empty');
  });

  test('receptionist cannot reach finance or administrator analytics through direct API/RPC calls', async () => {
    // Seed one administrator-owned ledger row so the denial is observable
    // even when the table is empty for the caller (RLS reads fail closed as
    // an EMPTY grid, not an error — the row must never come through).
    const seed = await admin.from('clinic_finance_entries').insert({
      kind: 'revenue', amount: 7.25, currency: 'EGP', entry_date: DAY_F1,
      category: FINANCE_CATEGORY, description: `denial fixture ${RUN_TAG}`,
    }).select('id').single();
    assert.ifError(seed.error);

    // Finance ledger rows: the select either errors outright or returns a
    // grid WITHOUT the seeded row; the insert is refused outright.
    const ledgerRead = await reception.from('clinic_finance_entries').select('*');
    if (ledgerRead.error) {
      assert.ok(ledgerRead.error, 'a receptionist cannot select finance ledger rows');
    } else {
      const leaked = (ledgerRead.data ?? []).some((row) => row.category === FINANCE_CATEGORY);
      assert.ok(!leaked, 'the receptionist ledger grid must not include the administrator-owned row');
    }
    const ledgerWrite = await reception.from('clinic_finance_entries').insert({
      kind: 'revenue', amount: 1, currency: 'EGP', entry_date: cairoToday(),
      category: FINANCE_CATEGORY, description: 'receptionist write must be refused',
    });
    assert.ok(ledgerWrite.error, 'a receptionist cannot insert finance ledger rows');
    const ledgerErase = await reception.from('clinic_finance_entries')
      .delete()
      .eq('category', FINANCE_CATEGORY);
    assert.ok(ledgerErase.error, 'a receptionist cannot delete finance ledger rows');

    // Administrator-only analytics RPC: the internal gate returns forbidden
    // even when the call is driven directly (the function is granted to
    // `authenticated`, so the verdict lives server-side as designed).
    const analyticsCall = await reception.rpc('admin_clinic_analytics', {
      p_from_date: DAY_F1, p_to_date: DAY_F2,
    });
    if (analyticsCall.error) {
      assert.ok(analyticsCall.error, 'a receptionist cannot call admin analytics');
      return;
    }
    assert.equal(analyticsCall.data.ok, false, 'admin analytics refuses non-administrators');
    assert.equal(analyticsCall.data.code, 'forbidden');

    // The staff appointments table keeps its existing direct read grant for
    // staff (the shared openPatientRecord flow relies on it); the dashboard
    // adds no new read to it. What `reception_operational_dashboard` adds
    // is AGGREGATE-only, so nothing patient-contact-shaped can leak —
    // asserted in the binding test below.
  });

  test('date window, doctor, service, and status filters combine server-side', async () => {
    // Before/after deltas keep every assertion exact on a shared stack.
    const windowParams = { p_date_from: DAY_F1, p_date_to: DAY_F2 };
    const before = {
      total: await metric(reception, windowParams, ['summary', 'total_appointments']),
      doc1: await metric(reception, { ...windowParams, p_doctor: DOCTOR }, ['summary', 'total_appointments']),
      doc1Cancelled: await metric(reception, { ...windowParams, p_doctor: DOCTOR, p_status: 'cancelled' }, ['summary', 'total_appointments']),
      cancelled: await metric(reception, { ...windowParams, p_status: 'cancelled' }, ['summary', 'status_breakdown', 'cancelled']),
      doc2Itemized: await metric(reception, { ...windowParams, p_doctor: DOCTOR2, p_service: SERVICE }, ['summary', 'total_appointments']),
      doc2Legacy: await metric(reception, { ...windowParams, p_doctor: DOCTOR2, p_service: SERVICE2 }, ['summary', 'total_appointments']),
      doc2Workload: await workloadTotal(reception, windowParams, DOCTOR2),
    };

    const recordReturning = await service.from('patient_records').insert({
      full_name: `Dash Returning ${RUN_TAG}`, phone: FIXTURE_PHONE(1), email: `returning-${RUN_TAG}@example.test`,
    }).select('id').single();
    assert.ifError(recordReturning.error);
    patientRecordReturningId = recordReturning.data.id;
    const recordNew = await service.from('patient_records').insert({
      full_name: `Dash New ${RUN_TAG}`, phone: FIXTURE_PHONE(2), email: `new-${RUN_TAG}@example.test`,
    }).select('id').single();
    assert.ifError(recordNew.error);
    patientRecordNewId = recordNew.data.id;

    // A: legacy single-service row (no appointment_services), linked record.
    await insertFixture({
      full_name: `Dash A ${RUN_TAG}`, phone: FIXTURE_PHONE(1), email: `returning-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: DAY_F1, appointment_time: '04:15 PM',
      status: 'confirmed', starts_at: `${DAY_F1}T12:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
      patient_record_id: patientRecordReturningId,
    });
    // B: same window, cancelled, unlinked.
    await insertFixture({
      full_name: `Dash B ${RUN_TAG}`, phone: FIXTURE_PHONE(3), email: null,
      service: SERVICE, doctor: DOCTOR, appointment_date: DAY_F1, appointment_time: '09:15 PM',
      status: 'cancelled', starts_at: `${DAY_F1}T18:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    // C: second doctor, completed, second service (legacy column).
    await insertFixture({
      full_name: `Dash C ${RUN_TAG}`, phone: FIXTURE_PHONE(4), email: null,
      service: SERVICE2, doctor: DOCTOR2, appointment_date: DAY_F2, appointment_time: '04:15 PM',
      status: 'completed', starts_at: `${DAY_F2}T12:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    // D: same window, itemized service snapshot (appointment_services rows).
    const d = await insertFixture({
      full_name: `Dash D ${RUN_TAG}`, phone: FIXTURE_PHONE(2), email: `new-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY_F2, appointment_time: '09:15 PM',
      status: 'pending', starts_at: `${DAY_F2}T18:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
      patient_record_id: patientRecordNewId,
    });
    const stamp = await service.from('appointment_services').insert([
      { appointment_id: d.id, service: SERVICE, position: 0, duration_minutes: 30, buffer_minutes: 10 },
    ]);
    assert.ifError(stamp.error);

    // Total delta: exactly this run's four fixtures enter the window.
    const afterTotal = await metric(reception, windowParams, ['summary', 'total_appointments']);
    assert.equal(afterTotal - before.total, 4, 'the date window isolates the four fixtures');

    // Doctor filter: doctor 1 carries exactly two fixtures (A confirmed,
    // B cancelled); doctor + status narrows it to B alone.
    const doc1After = await metric(reception, { ...windowParams, p_doctor: DOCTOR }, ['summary', 'total_appointments']);
    assert.equal(doc1After - before.doc1, 2, 'the doctor filter counts exactly two fixtures');
    const doc1CancelledAfter = await metric(reception, { ...windowParams, p_doctor: DOCTOR, p_status: 'cancelled' }, ['summary', 'total_appointments']);
    assert.equal(doc1CancelledAfter - before.doc1Cancelled, 1, 'doctor + status combined narrows to the cancelled fixture');

    // Status filter alone: exactly one cancelled fixture enters the grid.
    const cancelledAfter = await metric(reception, { ...windowParams, p_status: 'cancelled' }, ['summary', 'status_breakdown', 'cancelled']);
    assert.equal(cancelledAfter - before.cancelled, 1, 'the status filter counts exactly one cancelled fixture');

    // Service filter over the ITEMIZED branch: D (doctor 2, item rows) only.
    const itemizedAfter = await metric(reception, { ...windowParams, p_doctor: DOCTOR2, p_service: SERVICE }, ['summary', 'total_appointments']);
    assert.equal(itemizedAfter - before.doc2Itemized, 1, 'the itemized appointment_services snapshot matches the service filter');

    // Service filter over the LEGACY branch: C (doctor 2, legacy column).
    const legacyAfter = await metric(reception, { ...windowParams, p_doctor: DOCTOR2, p_service: SERVICE2 }, ['summary', 'total_appointments']);
    assert.equal(legacyAfter - before.doc2Legacy, 1, 'the legacy single-service column matches the service filter');

    // Doctor workload responds to the filters too.
    const res = await reception.rpc('reception_operational_dashboard', windowParams);
    assert.ifError(res.error);
    assert.equal(res.data.ok, true);
    const doc2AfterWorkload = (res.data.doctor_workload ?? []).find((w) => w.doctor_slug === DOCTOR2);
    assert.ok(doc2AfterWorkload, 'the doctor workload row exists for the second doctor');
    assert.equal(doc2AfterWorkload.doctor_name_en, 'Dr. Omar Hassan', 'workload rows carry the doctor display name');
    assert.ok((doc2AfterWorkload.completed ?? 0) >= 1, 'workload rows carry per-status counts');
    const doc2WorkloadAfterTotal = await workloadTotal(reception, windowParams, DOCTOR2);
    assert.equal(doc2WorkloadAfterTotal - before.doc2Workload, 2, 'the doctor workload counts exactly two doctor-2 fixtures');

    // Refusals: invalid status and an inverted date range are code-valued
    // errors, not silent defaults.
    const badStatus = await reception.rpc('reception_operational_dashboard', { ...windowParams, p_status: 'bogus' });
    assert.ifError(badStatus.error);
    assert.equal(badStatus.data.ok, false);
    assert.equal(badStatus.data.code, 'invalid_status');
    const badRange = await reception.rpc('reception_operational_dashboard', { p_date_from: DAY_F2, p_date_to: DAY_F1 });
    assert.ifError(badRange.error);
    assert.equal(badRange.data.ok, false);
    assert.equal(badRange.data.code, 'invalid_date_range');
  });

  test('Cairo-today and upcoming counts track the Africa/Cairo clock', async () => {
    const beforeToday = await metric(reception, {}, ['summary', 'today']);
    const beforeUpcoming = await metric(reception, {}, ['summary', 'upcoming']);
    const beforeScoped = await metric(reception, { p_doctor: DOCTOR3 }, ['summary', 'total_appointments']);

    // E: confirmed later today (active -> upcoming).
    await insertFixture({
      full_name: `Dash Today Active ${RUN_TAG}`, phone: FIXTURE_PHONE(5), email: null,
      service: SERVICE, doctor: DOCTOR3, appointment_date: cairoToday(), appointment_time: '02:15 AM',
      status: 'confirmed', starts_at: `${cairoToday()}T00:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    // F: cancelled today (today-counted, NOT upcoming).
    await insertFixture({
      full_name: `Dash Today Cancelled ${RUN_TAG}`, phone: FIXTURE_PHONE(6), email: null,
      service: SERVICE, doctor: DOCTOR3, appointment_date: cairoToday(), appointment_time: '07:15 AM',
      status: 'cancelled', starts_at: `${cairoToday()}T05:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });

    const afterToday = await metric(reception, {}, ['summary', 'today']);
    const afterUpcoming = await metric(reception, {}, ['summary', 'upcoming']);
    const afterScoped = await metric(reception, { p_doctor: DOCTOR3 }, ['summary', 'total_appointments']);
    assert.equal(afterToday - beforeToday, 2, 'both Cairo-today rows counted regardless of status');
    assert.equal(afterUpcoming - beforeUpcoming, 1, 'only the active visit joins the upcoming count');
    assert.equal(afterScoped - beforeScoped, 2, 'the doctor filter scopes the same grid');
  });

  test('patient activity separates first-ever visits from returning visits', async () => {
    const windowParams = { p_date_from: DAY_F1, p_date_to: DAY_F2 };
    const beforeUnique = await metric(reception, windowParams, ['summary', 'unique_patients']);
    const beforeNew = await metric(reception, windowParams, ['patient_activity', 'new_patients']);
    const beforeReturning = await metric(reception, windowParams, ['patient_activity', 'returning_patients']);

    // At this point the filters test's linked window fixtures exist with NO
    // prior history: the returning record visits on DAY_F1 (classified
    // "new"), the new record on DAY_F2. Adding an earlier completed visit
    // (DAY_F0, outside the window) must reclassify only the returning
    // record — history outside the window re-classes the window split.
    await insertFixture({
      full_name: `Dash Prior ${RUN_TAG}`, phone: FIXTURE_PHONE(1), email: `returning-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: DAY_F0, appointment_time: '04:15 PM',
      status: 'completed', starts_at: `${DAY_F0}T12:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
      patient_record_id: patientRecordReturningId,
    });

    const afterUnique = await metric(reception, windowParams, ['summary', 'unique_patients']);
    const afterNew = await metric(reception, windowParams, ['patient_activity', 'new_patients']);
    const afterReturning = await metric(reception, windowParams, ['patient_activity', 'returning_patients']);
    assert.equal(afterUnique - beforeUnique, 0, 'window patient identity is unchanged by history outside the window');
    assert.equal(afterNew - beforeNew, -1, 'the formerly-first visit re-classes out of the new split');
    assert.equal(afterReturning - beforeReturning, 1, 'the patient with the earlier visit classifies as returning');

    // Only the quarantined window classification flips; the per-day chart
    // carries the quarantined days with the expected shapes.
    const res = await reception.rpc('reception_operational_dashboard', windowParams);
    assert.ifError(res.error);
    assert.equal(res.data.ok, true);
    const f1 = (res.data.patient_activity.per_day ?? []).find((day) => String(day.date) === DAY_F1);
    const f2 = (res.data.patient_activity.per_day ?? []).find((day) => String(day.date) === DAY_F2);
    assert.ok(f1, `the per-day chart includes ${DAY_F1}`);
    assert.ok(f1.returning_patients >= 1, 'DAY_F1 carries the returning classification');
    assert.ok(f2, `the per-day chart includes ${DAY_F2}`);
    assert.ok(f2.new_patients >= 1, 'DAY_F2 carries the first-ever classification');
  });

  test('the application binding serves the receptionist the identical operational report', async () => {
    // The runtime must authorize this exact application path per the
    // signed-in staff session, not just the raw RPC.
    await appSignIn(RECEPTION_EMAIL);
    const page = await appClinicOperations.fetchReceptionDashboard({
      fromDate: DAY_F1, toDate: DAY_F2, doctor: '', service: '', status: '',
    });
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.equal(page.value.ok, true);
    assert.equal(page.value.date_range.from, DAY_F1);
    assert.equal(page.value.date_range.to, DAY_F2);
    assert.ok(page.value.summary.total_appointments >= 4, 'the bound report counts this run\'s fixtures');
    assertNoFinanceShape(page.value, 'application binding (receptionist)');

    // Aggregates never become patient contact columns: no name, phone, or
    // e-mail may appear anywhere in the bound payload.
    const serialized = JSON.stringify(page.value);
    assert.ok(!serialized.includes(`Dash A ${RUN_TAG}`), 'no patient names in the operational payload');
    assert.ok(!serialized.includes(FIXTURE_PHONE(1)), 'no patient phones in the operational payload');

    // The same binding refuses the administrator finance seams for the
    // receptionist session — and serves them for the administrator session.
    // (A denied ledger read is indistinguishable from an empty one in the
    // lib contract; the seeded administrator-owned row must stay absent.)
    const financeAsReception = await appClinicOperations.fetchClinicFinanceEntries();
    const financeLeak = financeAsReception.ok
      && (financeAsReception.value ?? []).some((row) => row.category === FINANCE_CATEGORY);
    assert.ok(!financeLeak, 'the receptionist binding must not surface finance ledger rows');
    const analyticsAsReception = await appClinicOperations.fetchClinicAnalytics({
      fromDate: DAY_F1, toDate: DAY_F2, doctor: '', service: '', status: '',
    });
    assert.equal(analyticsAsReception.ok, false, 'the receptionist binding cannot load admin analytics');

    await appSignIn(ADMIN_EMAIL); // restore the app client's previous session
    const financeAsAdmin = await appClinicOperations.fetchClinicFinanceEntries();
    assert.equal(financeAsAdmin.ok, true, 'the administrator binding keeps the finance ledger');
    const analyticsAsAdmin = await appClinicOperations.fetchClinicAnalytics({
      fromDate: DAY_F1, toDate: DAY_F2, doctor: '', service: '', status: '',
    });
    assert.equal(analyticsAsAdmin.ok, true, 'the administrator binding keeps admin analytics');
    assert.ok('finance' in analyticsAsAdmin.value, 'the administrator analytics keeps the finance report');
    const dashboardAsAdmin = await appClinicOperations.fetchReceptionDashboard({
      fromDate: DAY_F1, toDate: DAY_F2, doctor: '', service: '', status: '',
    });
    assert.equal(dashboardAsAdmin.ok, true, 'the administrator also shares the operational dashboard');
  });

  test('administrators retain finance-capable access while reception stays read-free of it', async () => {
    // The administrator inserts one tagged ledger row through the RLS
    // boundary, reads it back, and the analytics RPC stays healthy.
    const insert = await admin.from('clinic_finance_entries').insert({
      kind: 'revenue', amount: 42.5, currency: 'EGP', entry_date: DAY_F1,
      category: FINANCE_CATEGORY, description: `dashboard retention fixture ${RUN_TAG}`,
    }).select('id').single();
    assert.ifError(insert.error);

    const { data: ledger, error } = await admin.from('clinic_finance_entries')
      .select('id, kind, amount, entry_date, category')
      .eq('category', FINANCE_CATEGORY);
    assert.ifError(error);
    assert.ok(
      (ledger ?? []).some((row) => row.amount === 42.5),
      'the administrator retains the finance ledger read',
    );

    const report = await admin.rpc('admin_clinic_analytics', { p_from_date: DAY_F1, p_to_date: DAY_F1 });
    assert.ifError(report.error);
    assert.equal(report.data.ok, true, 'the administrator retains the admin analytics RPC');
    assert.ok(report.data.finance, 'the administrator analytics keeps its finance section');
  });
});

if (!tested) {
  // MISSING ENVIRONMENT MUST FAIL, not skip: a skipped suite could be mistaken
  // for a passing one. With the local stack unavailable the suite is simply
  // UNAVAILABLE — the command must exit non-zero so this is unmistakable.
  // Never point the variables below at a production project: only an isolated
  // local/test stack (`supabase start`, Docker) is supported.
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated local Supabase stack (`supabase start`, Docker) plus '
      + 'SUPABASE_TEST_URL (e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack service_role), '
      + 'SUPABASE_TEST_ANON_KEY (that stack anon key).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set (requires an isolated Supabase stack; Docker daemon '
          + 'appears unavailable in this run). Nothing connected anywhere.',
      );
    },
  );
}
