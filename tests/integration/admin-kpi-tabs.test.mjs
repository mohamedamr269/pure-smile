// Integration tests for issue #94: administrator KPI analytics tabs and the
// receptionist KPI strip.
//
// Coverage exercised against the isolated Supabase stack:
//
//   * A new administrator-only RPC `admin_kpi_analytics` mirrors the security
//     shape of `admin_clinic_analytics` (#87): SECURITY DEFINER, fails closed
//     on `is_clinic_administrator()`, revoked from public/anon/authenticated,
//     granted to authenticated. Receptionist, plain signed-in users, and
//     anonymous callers must be refused.
//   * KPI aggregates are computed server-side only (no client math):
//       - attendance   — completed/missed visits with a resolved denominator;
//                        cancellations for FUTURE visit dates are pre-visit
//                        cancellations and never enter the denominator.
//       - retention    — new vs returning patients (record-linked), 30/90-day
//                        rebooking after a completed anchor visit, and
//                        waitlist conversion for entries created in range.
//       - utilization  — minutes booked against the PUBLISHED windows the
//                        booking engine honors: a date-specific exception
//                        fully replaces the weekly windows (so the fixture
//                        doctor's published minutes are exact), and closed
//                        exception days publish zero.
//       - money        — two families kept apart: appointment-time price
//                        snapshots (#85) for booked/average visit value, and
//                        the audited finance ledger for collected amounts.
//                        Editing catalog prices after booking moves nothing.
//       - operations   — average lead time (anchored rows), reschedule
//                        counts (staff AND patient self-service paths both
//                        increment `appointments.reschedule_count`), and
//                        notification delivery outcomes.
//   * The receptionist operational dashboard (#88) gains an additive
//     `kpi_strip` — non-financial attendance/scheduling/retention pointers —
//     while every pre-existing payload key and the no-finance shape hold.
//   * The exact application bindings the pages use behave identically:
//     `fetchClinicKpis` (administrator session) succeeds; the same binding
//     under a receptionist session is refused.
//
// Seeding discipline (identical in spirit to the sibling suites): every
// fixture carries this run's UNIQUE phone prefix and e-mail tag, and the
// assertions use before/after DELTAS over quarantined date windows
// ([+21..+24] days and [-9..-2] days) no sibling suite touches, so the
// delta arithmetic stays exact over a stack with unknown baseline rows.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL            e.g. http://127.0.0.1:55321
//   SUPABASE_TEST_SERVICE_KEY    the stack's service key
//   SUPABASE_TEST_ANON_KEY       the stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD password for created staff users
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

const describeHelper = tested ? describe : describe.skip;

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

// An exact `monthsBefore`-days lead: created_at = the given visit instant
// minus N whole days. `visitStart` is any parseable timestamptz string.
const leadInstant = (visitStart, daysBefore) =>
  new Date(new Date(visitStart).getTime() - daysBefore * 86_400_000).toISOString();

describeHelper('administrator KPI analytics + receptionist KPI strip (issue #94) on isolated Supabase', () => {
  let service;
  let anon;
  let admin;
  let reception;
  let plain; // signed-in user NOT on the staff roster
  let appServer;
  let appClinicOperations;
  let appSupabase;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const DOCTOR2 = 'dr-omar-hassan';
  const SERVICE = 'teeth-cleaning';
  const SERVICE2 = 'teeth-whitening';

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const PHONE_PREFIX = `+2011${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const FIXTURE_EMAIL = `kpi-${RUN_TAG}@example.test`;
  const ADMIN_EMAIL = `kpi-admin-${RUN_TAG}@clinic-test.local`;
  const RECEPTION_EMAIL = `kpi-reception-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `kpi-plain-${RUN_TAG}@clinic-test.local`;
  const LEDGER_CATEGORY = `kpi-${RUN_TAG}`;

  // Quarantined windows. W_FUT: brand-new future days — the KPI attendance
  // window where every cancellation is provably pre-visit. W_PAST: recent
  // past — the resolved no-show window.
  const DAY1 = addDays(cairoToday(), 21); // window start (also exception-closed)
  const DAY2 = addDays(cairoToday(), 22); // exception-hours day for DOCTOR
  const DAY3 = addDays(cairoToday(), 23); // exception-closed day for DOCTOR
  const DAY4 = addDays(cairoToday(), 24); // window end (also exception-closed)
  const DAY_PAST_A = addDays(cairoToday(), -4); // completed anchor (resolved)
  const DAY_PAST_B = addDays(cairoToday(), -5); // resolved no-show
  const DAY_P1_LATER = addDays(cairoToday(), 37); // P1 rebooking: +15 after anchor
  const DAY_P2_LATER = addDays(cairoToday(), 66); // P2 rebooking: +45 after anchor
  const DAY_P2_PRIOR = addDays(cairoToday(), -60); // makes P2 returning

  const createdUserIds = [];
  const createdWeeklyHourIds = [];
  const createdEligibilityPairs = [];
  const fixture = {}; // appointments by name
  const recordId = {}; // seeded patient ids (phone lookups never match: the
  // patient_records insert trigger stores the NORMALIZED phone form)
  const fixtureExceptions = []; // inserted exception rows for after() restore
// Delta-assertion baselines (module scope): this file deliberately orders its
// tests on the shared isolated database, so each mutating test refreshes the
// baselines at its END and later tests measure against what it left behind.
let M0_FUT;
let M0_FUT_DOC;
let M0_FUT_DOC2;
let M0_PAST;
let M0_PAST_DOC;
let M0_STRIP;
  let serviceSnapshot = null; // original service rows for restoration
  let eligibilitySnapshot = []; // original doctor override prices for restore

  const upsertException = async (doctorSlug, day, payload) => {
    const res = await service.from('schedule_exceptions').upsert(
      { doctor_slug: doctorSlug, exception_date: day, ...payload },
      { onConflict: 'doctor_slug,exception_date' },
    );
    assert.ifError(res.error);
    fixtureExceptions.push({ doctor_slug: doctorSlug, exception_date: day });
  };

  // --- Measurement helpers -------------------------------------------------
  const loadKpis = async (filters = {}) => {
    const res = await admin.rpc('admin_kpi_analytics', {
      p_from_date: filters.fromDate,
      p_to_date: filters.toDate,
      p_doctor: filters.doctor ?? null,
      p_service: filters.service ?? null,
      p_status: filters.status ?? null,
    });
    assert.ifError(res.error);
    return res.data;
  };

  // FLAT snapshot of every KPI number this suite's deltas rely on. Field
  // names here double as the delta keys used by expectDelta, and MUST match
  // the payload contract the migration implements.
  const snapKpis = async (filters) => {
    const r = await loadKpis(filters);
    assert.equal(r.ok, true, `kpi load failed: ${r.code ?? 'unknown'}`);
    const k = r.kpis;
    return {
      // attendance
      completed: k.attendance.counts.completed,
      confirmed: k.attendance.counts.confirmed,
      cancelled: k.attendance.counts.cancelled,
      pendingCount: k.attendance.counts.pending,
      resolved: k.attendance.resolved_visits,
      preVisit: k.attendance.pre_visit_cancellations,
      noShow: k.attendance.no_show,
      attendanceRate: k.attendance.attendance_rate,
      noShowRate: k.attendance.no_show_rate,
      // retention
      newPatients: k.retention.new_patients,
      returning: k.retention.returning_patients,
      anchors: k.retention.rebooking_anchors,
      rebooked30: k.retention.rebooked_30,
      rebooked90: k.retention.rebooked_90,
      waitlistCreated: k.retention.waitlist_created,
      waitlistBooked: k.retention.waitlist_booked,
      waitlistWaiting: k.retention.waitlist_waiting,
      waitlistConversion: k.retention.waitlist_conversion_rate,
      // utilization
      published: k.utilization.published_minutes,
      booked: k.utilization.booked_minutes,
      closedDays: k.utilization.closed_days,
      // money
      bookedTotal: k.money.snapshots.booked_total,
      priced: k.money.snapshots.priced_appointments,
      unpriced: k.money.snapshots.unpriced_appointments,
      avgSum: k.money.snapshots.avg_visit_sum_egp,
      avgCount: k.money.snapshots.avg_visit_count,
      avgValue: k.money.snapshots.avg_visit_value_egp,
      revenue: k.money.ledger.revenue,
      expenses: k.money.ledger.expenses,
      net: k.money.ledger.net,
      // operations
      leadTotal: k.operations.lead.minutes_total,
      leadCount: k.operations.lead.count,
      reschedTotal: k.operations.reschedule.count,
      reschedVisits: k.operations.reschedule.visits,
      notesSent: k.operations.notifications.sent,
      notesFailed: k.operations.notifications.failed,
      notesPending: k.operations.notifications.pending,
    };
  };

  const loadStrip = async () => {
    const page = await appClinicOperations.fetchReceptionDashboard({
      fromDate: DAY1, toDate: DAY4, doctor: '', service: '', status: '',
    });
    assert.equal(page.ok, true, `reception binding failed: ${page.code ?? ''}`);
    assert.equal(page.value.ok, true);
    return page.value.kpi_strip ?? null;
  };

  const snapStrip = async () => {
    const s = await loadStrip();
    return {
      completed: s.attendance.completed,
      resolved: s.attendance.resolved_visits,
      followup: s.attendance.visits_requiring_followup,
      preVisit: s.attendance.pre_visit_cancellations,
      pendConfirm: s.scheduling.pending_confirmations,
      reschedVisits: s.scheduling.rescheduled_visits,
      anchors: s.retention.rebooking_anchors,
      rebooked30: s.retention.rebooked_30,
    };
  };

  // Delta assertion: `after[key] - before[key] === expected`.
  const expectDelta = (before, after, key, expected, label) => {
    const actual = after[key] - before[key];
    assert.equal(
      actual, expected,
      `${label}: ${key} changed by ${actual}, expected ${expected}`,
    );
  };

  // Server-rounded (4 dp) rate equality against exact count arithmetic.
  const expectRate = (actual, num, den, label) => {
    if (den <= 0) {
      assert.equal(actual, null, `${label}: empty denominator must report null`);
      return;
    }
    assert.ok(
      Math.abs(actual - num / den) <= 6e-5,
      `${label}: rate ${actual} vs expected ${num}/${den}`,
    );
  };

  // --- Fixture insert helper (service-key direct writes) --------------------
  const insertAppt = async (row) => {
    const res = await service.from('appointments').insert(row)
      .select('id, starts_at, ends_at, total_price_egp').single();
    assert.ifError(res.error);
    return res.data;
  };

  const stampPrice = async (apptId, serviceSlug, price, duration, buffer) => {
    const res = await service.from('appointment_services').insert({
      appointment_id: apptId,
      service: serviceSlug,
      price_egp: price,
      position: 0,
      duration_minutes: duration,
      buffer_minutes: buffer,
    });
    assert.ifError(res.error);
  };

  const seedPatient = async (n) => {
    const res = await service.from('patient_records').insert({
      full_name: `KPI P${n} ${RUN_TAG}`,
      phone: FIXTURE_PHONE(n),
      email: FIXTURE_EMAIL,
    }).select('id').single();
    assert.ifError(res.error);
    recordId[n] = res.data.id;
    return res.data.id;
  };

  before(async () => {
    // Load the production browser bindings through Vite's transform pipeline,
    // pointed only at this isolated local stack.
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
    plain = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    // --- Fixture service config (explicit durations AND saved prices) ------
    const svcRows = await service.from('services')
      .select('slug, duration_minutes, buffer_minutes, price_egp')
      .in('slug', [SERVICE, SERVICE2]);
    assert.ifError(svcRows.error);
    serviceSnapshot = svcRows.data;
    assert.equal(serviceSnapshot.length, 2, 'fixture services must exist on the stack');

    for (const [slug, duration, buffer, price] of [
      [SERVICE, 30, 10, 150],
      [SERVICE2, 20, 10, 275],
    ]) {
      const upd = await service.from('services')
        .update({ duration_minutes: duration, buffer_minutes: buffer, price_egp: price })
        .eq('slug', slug);
      assert.ifError(upd.error);
    }

    // Doctor eligibility for both fixture doctors with overrides cleared.
    const eligSnap = await service.from('doctor_services')
      .select('doctor_slug, service_slug, price_egp')
      .in('doctor_slug', [DOCTOR, DOCTOR2]);
    assert.ifError(eligSnap.error);
    eligibilitySnapshot = eligSnap.data;
    for (const doctorSlug of [DOCTOR, DOCTOR2]) {
      for (const serviceSlug of [SERVICE, SERVICE2]) {
        const preExisting = (eligSnap.data ?? []).some(
          (e) => e.doctor_slug === doctorSlug && e.service_slug === serviceSlug,
        );
        const upsert = await service.from('doctor_services')
          .upsert(
            { doctor_slug: doctorSlug, service_slug: serviceSlug, price_egp: null },
            { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
          );
        assert.ifError(upsert.error);
        if (!preExisting) createdEligibilityPairs.push({ doctor_slug: doctorSlug, service_slug: serviceSlug });
      }
    }

    // DOCTOR must hold a published weekly window for the booking seam to
    // refuse `not_published` (any single row suffices). Only add rows when
    // the doctor has none; additions are restored in after().
    const hasHours = await service.from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR)
      .limit(1)
      .maybeSingle();
    assert.ifError(hasHours.error);
    if (!hasHours.data) {
      const ins = await service.from('doctor_weekly_hours')
        .insert({ doctor_slug: DOCTOR, weekday: 6, starts_at_local: '06:00:00', ends_at_local: '23:59:00' })
        .select('id')
        .single();
      assert.ifError(ins.error);
      createdWeeklyHourIds.push(ins.data.id);
    }

    // Date-specific exceptions make DOCTOR's published minutes exact: the
    // 'hours' exception fully replaces the weekly windows on DAY2 and the
    // closed exceptions publish zero on the other three window days.
    await upsertException(DOCTOR, DAY1, { kind: 'closed' });
    await upsertException(DOCTOR, DAY2, { kind: 'hours', starts_at_local: '12:00:00', ends_at_local: '15:00:00' });
    await upsertException(DOCTOR, DAY3, { kind: 'closed' });
    await upsertException(DOCTOR, DAY4, { kind: 'closed' });

    // --- Staff accounts -----------------------------------------------------
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^kpi-(admin|reception|plain)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    const createStaffAccount = async (email, role) => {
      const created = await service.auth.admin.createUser({
        email, password: STAFF_PASSWORD, email_confirm: true,
      });
      assert.ifError(created.error);
      createdUserIds.push(created.data.user.id);
      const roster = await service.from('staff_members').upsert({
        user_id: created.data.user.id, display_name: `KPI Test ${role}`, is_active: true, role,
      });
      assert.ifError(roster.error);
    };

    await createStaffAccount(ADMIN_EMAIL, 'administrator');
    await createStaffAccount(RECEPTION_EMAIL, 'receptionist');
    {
      const created = await service.auth.admin.createUser({
        email: PLAIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
      });
      assert.ifError(created.error);
      createdUserIds.push(created.data.user.id);
    }

    assert.ifError((await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD })).error);
    assert.ifError((await reception.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD })).error);
    assert.ifError((await plain.auth.signInWithPassword({ email: PLAIN_EMAIL, password: STAFF_PASSWORD })).error);

    appSupabase = await appServer.ssrLoadModule('/src/lib/supabase.ts');
    assert.ifError((await appSupabase.supabase.auth.signInWithPassword({
      email: ADMIN_EMAIL, password: STAFF_PASSWORD,
    })).error);

    // Sweep fixtures of interrupted earlier runs of THIS suite namespace.
    const oldAppts = await service.from('appointments').delete().ilike('email', 'kpi-%@example.test');
    assert.ifError(oldAppts.error);
    const oldRecs = await service.from('patient_records').delete().ilike('email', 'kpi-%@example.test');
    assert.ifError(oldRecs.error);
    const oldLedger = await service.from('clinic_finance_entries').delete().ilike('description', 'KpiRun kpi-%');
    assert.ifError(oldLedger.error);

    // --- Baseline measurement (BEFORE any fixture rows exist) --------------
    M0_FUT = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    M0_FUT_DOC = await snapKpis({ fromDate: DAY1, toDate: DAY4, doctor: DOCTOR });
    M0_FUT_DOC2 = await snapKpis({ fromDate: DAY1, toDate: DAY4, doctor: DOCTOR2 });
    M0_PAST = await snapKpis({ fromDate: DAY_PAST_B, toDate: DAY_PAST_A });
    M0_PAST_DOC = await snapKpis({ fromDate: DAY_PAST_B, toDate: DAY_PAST_A, doctor: DOCTOR });
    M0_STRIP = await snapStrip();
  });

  // ==========================================================================
  // Test 1: the PAST window — resolved denominator (completed + missed).
  // ==========================================================================
  test('past window: resolved attendance counts completed + missed with exact rates', async () => {
    const p7 = await seedPatient(7);
    const p8 = await seedPatient(8);

    // P7: a completed visit priced with its frozen snapshot (lead 10 days).
    const done7 = await insertAppt({
      full_name: `KPI P7 ${RUN_TAG}`, phone: FIXTURE_PHONE(7), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR, appointment_date: DAY_PAST_A, appointment_time: '12:00 PM',
      notes: null, status: 'completed',
      starts_at: `${DAY_PAST_A}T10:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY_PAST_A}T10:40:00Z`, patient_record_id: p7,
      created_at: leadInstant(`${DAY_PAST_A}T10:00:00Z`, 10), total_price_egp: 150,
    });
    await stampPrice(done7.id, SERVICE, 150, 30, 10);

    // P8: a cancellation whose visit date already passed — the miss lands in
    // the resolved denominator (no_show), NOT pre-visit.
    await insertAppt({
      full_name: `KPI P8 ${RUN_TAG}`, phone: FIXTURE_PHONE(8), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR, appointment_date: DAY_PAST_B, appointment_time: '12:00 PM',
      notes: null, status: 'cancelled',
      starts_at: `${DAY_PAST_B}T10:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY_PAST_B}T10:40:00Z`, patient_record_id: p8,
      created_at: leadInstant(`${DAY_PAST_B}T10:00:00Z`, 2), total_price_egp: null,
    });

    const b = M0_PAST;
    const m1 = await snapKpis({ fromDate: DAY_PAST_B, toDate: DAY_PAST_A });
    expectDelta(b, m1, 'completed', 1, 'past window');
    expectDelta(b, m1, 'cancelled', 1, 'past window');
    expectDelta(b, m1, 'resolved', 2, 'past window');
    expectDelta(b, m1, 'noShow', 1, 'past window');
    expectDelta(b, m1, 'preVisit', 0, 'past window');
    expectDelta(b, m1, 'newPatients', 2, 'past window first-ever records');
    expectDelta(b, m1, 'anchors', 1, 'past window (P7)');
    expectDelta(b, m1, 'rebooked30', 0, 'past window');
    expectDelta(b, m1, 'rebooked90', 0, 'past window');
    expectRate(m1.attendanceRate, b.completed + 1, b.resolved + 2, 'past attendance_rate');
    expectRate(m1.noShowRate, b.noShow + 1, b.resolved + 2, 'past no_show_rate');

    // Money family: the completed visit's 150 EGP snapshot joins the average.
    expectDelta(b, m1, 'bookedTotal', 150, 'past window snapshots');
    expectDelta(b, m1, 'priced', 1, 'past window snapshots');
    expectDelta(b, m1, 'unpriced', 1, 'past window snapshots');
    expectDelta(b, m1, 'avgSum', 150, 'past window avg numerators');
    expectDelta(b, m1, 'avgCount', 1, 'past window avg numerators');
    assert.ok(
      Math.abs(m1.avgValue - Number(b.avgSum + 150) / (b.avgCount + 1)) <= 6e-3,
      `avg_visit_value ${m1.avgValue} vs expected ${(b.avgSum + 150) / (b.avgCount + 1)}`,
    );

    // Operations: both seeded rows are anchored with exact leads (10d + 2d).
    expectDelta(b, m1, 'leadTotal', 12 * 1440, 'past window lead');
    expectDelta(b, m1, 'leadCount', 2, 'past window lead');

    // Utilization: the completed 40-minute reservation joins booked minutes;
    // published windows were untouched (delta zero), doctor-scoped.
    const m1doc = await snapKpis({ fromDate: DAY_PAST_B, toDate: DAY_PAST_A, doctor: DOCTOR });
    const bdoc = M0_PAST_DOC;
    expectDelta(bdoc, m1doc, 'booked', 40, 'past window doctor utilization');
    expectDelta(bdoc, m1doc, 'published', 0, 'past window doctor utilization');

    // The future window stayed untouched by past seeding.
    const futUnchanged = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    for (const key of ['completed', 'resolved', 'preVisit', 'noShow']) {
      assert.equal(futUnchanged[key], M0_FUT[key], `future isolation: ${key}`);
    }

    // Later tests measure against the state THIS test left behind.
    M0_PAST = m1;
    M0_PAST_DOC = m1doc;
  });

  // ==========================================================================
  // Test 2: the FUTURE window's direct-seeded rows — pre-visit cancellation,
  // pending, priced completed visits, and the returning patient classifications.
  // ==========================================================================
  test('future window: pre-visit cancellations stay out of the resolved denominator', async () => {
    const p2 = await seedPatient(2);
    const p3 = await seedPatient(3);
    const p4 = await seedPatient(4);
    const p5 = await seedPatient(5);

    // P2 history: a first-ever visit long BEFORE the window (returning).
    await insertAppt({
      full_name: `KPI P2 ${RUN_TAG}`, phone: FIXTURE_PHONE(2), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY_P2_PRIOR, appointment_time: '11:00 AM',
      notes: null, status: 'completed',
      starts_at: `${DAY_P2_PRIOR}T09:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY_P2_PRIOR}T09:40:00Z`, patient_record_id: p2,
      created_at: leadInstant(`${DAY_P2_PRIOR}T09:00:00Z`, 6), total_price_egp: null,
    });

    // P2's in-window completed anchor (+21) with a later visit +45d out
    // (rebooked_90 only). Snapshot: 150 EGP saved at booking time.
    const c2 = await insertAppt({
      full_name: `KPI P2 ${RUN_TAG}`, phone: FIXTURE_PHONE(2), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY1, appointment_time: '11:00 AM',
      notes: null, status: 'completed',
      starts_at: `${DAY1}T09:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY1}T09:40:00Z`, patient_record_id: p2,
      created_at: leadInstant(`${DAY1}T09:00:00Z`, 7), total_price_egp: 150,
    });
    await stampPrice(c2.id, SERVICE, 150, 30, 10);

    // P2's later completed visit 45 days after the anchor (outside window).
    await insertAppt({
      full_name: `KPI P2 ${RUN_TAG}`, phone: FIXTURE_PHONE(2), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY_P2_LATER, appointment_time: '10:00 AM',
      notes: null, status: 'completed',
      starts_at: `${DAY_P2_LATER}T08:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY_P2_LATER}T08:40:00Z`, patient_record_id: p2,
      created_at: leadInstant(`${DAY_P2_LATER}T08:00:00Z`, 5), total_price_egp: null,
    });

    // P3: in-window completed (275 EGP service), no later visit (lead 14d).
    const c3 = await insertAppt({
      full_name: `KPI P3 ${RUN_TAG}`, phone: FIXTURE_PHONE(3), email: FIXTURE_EMAIL,
      service: SERVICE2, doctor: DOCTOR2, appointment_date: DAY4, appointment_time: '12:00 PM',
      notes: null, status: 'completed',
      starts_at: `${DAY4}T10:00:00Z`, duration_minutes: 20, buffer_minutes: 10,
      ends_at: `${DAY4}T10:30:00Z`, patient_record_id: p3,
      created_at: leadInstant(`${DAY4}T10:00:00Z`, 14), total_price_egp: 275,
    });
    await stampPrice(c3.id, SERVICE2, 275, 20, 10);

    // P4: cancelled BEFORE the visit arrives (future date => pre-visit).
    const pre = await insertAppt({
      full_name: `KPI P4 ${RUN_TAG}`, phone: FIXTURE_PHONE(4), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY3, appointment_time: '11:00 AM',
      notes: null, status: 'cancelled',
      starts_at: `${DAY3}T09:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY3}T09:40:00Z`, patient_record_id: p4,
      created_at: leadInstant(`${DAY3}T09:00:00Z`, 3), total_price_egp: null,
    });

    // P5: still pending, unpriced (legacy-shape row without itemization).
    const pend = await insertAppt({
      full_name: `KPI P5 ${RUN_TAG}`, phone: FIXTURE_PHONE(5), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY3, appointment_time: '12:00 PM',
      notes: null, status: 'pending',
      starts_at: `${DAY3}T10:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY3}T10:40:00Z`, patient_record_id: p5,
      created_at: leadInstant(`${DAY3}T10:00:00Z`, 8), total_price_egp: null,
    });

    // P1's later rebooking visit (+37): seeded unlinked for now; test 4
    // links it to P1's record once P1's anchor exists. Its date belongs to
    // no asserted window.
    const p1LaterShell = await insertAppt({
      full_name: `KPI P1 ${RUN_TAG}`, phone: FIXTURE_PHONE(1), email: FIXTURE_EMAIL,
      service: SERVICE, doctor: DOCTOR2, appointment_date: DAY_P1_LATER, appointment_time: '10:00 AM',
      notes: null, status: 'completed',
      starts_at: `${DAY_P1_LATER}T08:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      ends_at: `${DAY_P1_LATER}T08:40:00Z`, patient_record_id: null,
      created_at: leadInstant(`${DAY_P1_LATER}T08:00:00Z`, 5), total_price_egp: null,
    });

    fixture.c2 = c2;
    fixture.c3 = c3;
    fixture.pend = pend;
    fixture.pre = pre;
    fixture.p1LaterShell = p1LaterShell;

    const b = M0_FUT;
    const m1 = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    expectDelta(b, m1, 'completed', 2, 'future window (C2, C3)');
    expectDelta(b, m1, 'cancelled', 1, 'future window (P4)');
    expectDelta(b, m1, 'pendingCount', 1, 'future window (P5)');
    expectDelta(b, m1, 'confirmed', 0, 'future window');
    expectDelta(b, m1, 'resolved', 2, 'future window (pre-visit excludes cancelled)');
    expectDelta(b, m1, 'noShow', 0, 'future window');
    expectDelta(b, m1, 'preVisit', 1, 'future window');
    expectDelta(b, m1, 'newPatients', 3, 'future window (P3, P4, P5 first-ever)');
    expectDelta(b, m1, 'returning', 1, 'future window (P2 has a -60d prior)');
    expectDelta(b, m1, 'anchors', 2, 'future window (P2, P3 completed)');
    expectDelta(b, m1, 'rebooked30', 0, 'future window (P2 next is +45d)');
    expectDelta(b, m1, 'rebooked90', 1, 'future window (P2 next at +45d)');

    // Utilization (doctor2-scoped): published windows untouched; booked
    // minutes grow by C2 (40) + C3 (30) + pending P5 (40) = 110.
    const m1doc2 = await snapKpis({ fromDate: DAY1, toDate: DAY4, doctor: DOCTOR2 });
    const b2 = M0_FUT_DOC2;
    expectDelta(b2, m1doc2, 'booked', 110, 'future window doctor2 utilization');
    expectDelta(b2, m1doc2, 'published', 0, 'future window doctor2 utilization');

    // Snapshots money: 150 + 275 priced, 2 unpriced legacy rows.
    expectDelta(b, m1, 'bookedTotal', 425, 'future window snapshots');
    expectDelta(b, m1, 'priced', 2, 'future window snapshots');
    expectDelta(b, m1, 'unpriced', 2, 'future window snapshots');
    expectDelta(b, m1, 'avgSum', 425, 'future window avg numerators');
    expectDelta(b, m1, 'avgCount', 2, 'future window avg numerators');

    // Leads: C2 (7d) + C3 (14d) + P4 (3d) + P5 (8d) — all anchored.
    expectDelta(b, m1, 'leadTotal', 32 * 1440, 'future window lead');
    expectDelta(b, m1, 'leadCount', 4, 'future window lead');

    // Later tests measure against the state THIS test left behind.
    M0_FUT = m1;
    M0_FUT_DOC2 = m1doc2;
  });

  // ==========================================================================
  // Test 3: waitlist conversion counts entries created IN the range only.
  // ==========================================================================
  test('waitlist conversion counts in-range entries only', async () => {
    // Seeded record ids from test 2 (phone lookups never match here: the
    // patient_records insert trigger stores the NORMALIZED phone form).
    const pk2 = recordId[2];
    const pk3 = recordId[3];
    const pk5 = recordId[5];
    assert.ok(pk2 && pk3 && pk5, 'fixture patients must exist');

    const wl = async (recordId, status, createdIso) => {
      const res = await service.from('waitlist_requests').insert({
        patient_record_id: recordId,
        doctor_slug: DOCTOR2,
        services: [SERVICE],
        status,
        notes: `KpiRun ${LEDGER_CATEGORY}`,
        created_at: createdIso,
      }).select('id').single();
      assert.ifError(res.error);
      return res.data.id;
    };

    // Three created IN range (one booked => 1/3 of the seeded creations):
    // one waiting, one booked, one withdrawn. Plus one OUT of range that
    // never joins the denominator.
    await wl(pk5, 'waiting', `${DAY1}T10:00:00+02`);
    await wl(pk3, 'booked', `${DAY1}T11:00:00+02`);
    await wl(pk2, 'withdrawn', `${DAY2}T12:00:00+02`);
    await wl(pk2, 'waiting', `${DAY_P2_PRIOR}T09:00:00+02`);

    const b = M0_FUT;
    const m1 = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    expectDelta(b, m1, 'waitlistCreated', 3, 'in-range waitlist creations');
    expectDelta(b, m1, 'waitlistBooked', 1, 'the seeded booked entry');
    expectDelta(b, m1, 'waitlistWaiting', 1, 'the seeded in-range waiting entry');
    // Conversion recomputes over the MEASURED baseline + 3 seeded creations.
    const createdTotal = b.waitlistCreated + 3;
    const bookedTotal = b.waitlistBooked + 1;
    if (createdTotal > 0) {
      assert.ok(
        Math.abs(m1.waitlistConversion - bookedTotal / createdTotal) <= 6e-5,
        `conversion ${m1.waitlistConversion} vs expected ${bookedTotal}/${createdTotal}`,
      );
    } else {
      assert.equal(m1.waitlistConversion, null);
    }
    // Retention splits untouched by waitlist seeding.
    expectDelta(b, m1, 'anchors', 0, 'waitlist stage');
    expectDelta(b, m1, 'newPatients', 0, 'waitlist stage');

    // Later tests measure against the state THIS test left behind.
    M0_FUT = m1;
  });

  // ==========================================================================
  // Test 4: RPC-booked priced visits — frozen snapshots, auto-linked patient
  // records, exact leads, the completed P1 anchor, and exact exception-window
  // utilization proving the date-specific exception replaces weekly windows.
  // ==========================================================================
  test('RPC-booked priced visits: snapshots, new patients, and 180 published minutes', async () => {
    // C1: multi-service DOCTOR visit booked through the real booking seam
    // inside the DAY2 exception window.
    const list = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE, SERVICE2], p_day: DAY2,
    });
    assert.ifError(list.error);
    assert.equal(list.data.ok, true, `slots must exist on ${DAY2}`);
    assert.ok(list.data.slots.length >= 1, 'the 3h window must hold the multi-service visit');
    const start = list.data.slots[0].start;

    const quote = await anon.rpc('booking_price_quote', {
      p_doctor: DOCTOR, p_services: [SERVICE, SERVICE2],
    });
    assert.ifError(quote.error);
    assert.equal(quote.data.ok, true);
    assert.equal(Number(quote.data.total_price_egp), 425, 'quote = 150 + 275 EGP');

    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE, SERVICE2],
      p_start: start,
      p_full_name: `KPI P1 ${RUN_TAG}`,
      p_phone: FIXTURE_PHONE(1),
      p_email: FIXTURE_EMAIL,
      p_notes: null,
      p_total_price_egp: 425,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true, JSON.stringify(booked.data));
    assert.equal(Number(booked.data.total_price_egp), 425);
    const c1Id = booked.data.id;

    // Freeze the lead time exactly: created_at = starts_at - 20 days, and the
    // visit completes (status patched like staff does after the visit).
    const c1Row = await service.from('appointments').select('starts_at').eq('id', c1Id).single();
    assert.ifError(c1Row.error);
    const patchC1 = await service.from('appointments')
      .update({ created_at: leadInstant(c1Row.data.starts_at, 20), status: 'completed' })
      .eq('id', c1Id);
    assert.ifError(patchC1.error);
    fixture.c1 = { id: c1Id };

    // SS: single-service DOCTOR visit for the reschedule exercise (test 6).
    const list2 = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_day: DAY2,
    });
    assert.ifError(list2.error);
    assert.ok((list2.data.slots ?? []).length >= 2, 'a later slot must exist for the SS visit');
    const ssSlot = list2.data.slots[0].start; // first free slot after C1
    const ssBooked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: ssSlot,
      p_full_name: `KPI P6 ${RUN_TAG}`,
      p_phone: FIXTURE_PHONE(6),
      p_email: FIXTURE_EMAIL,
      p_notes: null,
      p_total_price_egp: 150,
    });
    assert.ifError(ssBooked.error);
    assert.equal(ssBooked.data.ok, true, JSON.stringify(ssBooked.data));
    const ssId = ssBooked.data.id;
    const ssRow = await service.from('appointments')
      .select('starts_at, ends_at, reschedule_count').eq('id', ssId).single();
    assert.ifError(ssRow.error);
    assert.equal(ssRow.data.reschedule_count, 0, 'fresh bookings start at zero reschedules');
    const patchSs = await service.from('appointments')
      .update({ created_at: leadInstant(ssRow.data.starts_at, 10) })
      .eq('id', ssId);
    assert.ifError(patchSs.error);
    fixture.ss = { id: ssId };

    // Link P1's later visit (seeded unlinked in test 2) to P1's record so the
    // +15-day rebooking anchor closes the retention loop. The record id comes
    // straight from the booked row (the booking seam auto-links it; phone
    // lookups never match because patient_records stores NORMALIZED phones).
    const p1Linked = await service.from('appointments')
      .select('patient_record_id').eq('id', c1Id).single();
    assert.ok(p1Linked.data.patient_record_id, 'booking auto-created P1 record');
    const link = await service.from('appointments')
      .update({ patient_record_id: p1Linked.data.patient_record_id })
      .eq('id', fixture.p1LaterShell.id);
    assert.ifError(link.error);
    fixture.p1Later = { id: fixture.p1LaterShell.id };

    const b = M0_FUT;
    const m1 = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    expectDelta(b, m1, 'completed', 1, 'C1 completes');
    expectDelta(b, m1, 'confirmed', 1, 'SS stays confirmed');
    expectDelta(b, m1, 'resolved', 1, 'C1 joins resolved');
    expectDelta(b, m1, 'newPatients', 2, 'P1 + P6 first-ever records');
    expectDelta(b, m1, 'anchors', 1, 'P1 anchor completes');
    expectDelta(b, m1, 'rebooked30', 1, 'P1 next visit +15d');
    expectDelta(b, m1, 'rebooked90', 1, 'P1 next visit +15d');

    // Utilization (exact, doctor-scoped): published is EXCEPTION-DERIVED and
    // therefore exactly 180 minutes — proof the date-specific 'hours'
    // exception replaces the unknown-baseline weekly windows. Booked minutes
    // are read back from the DB rows and must match exactly.
    const m1doc = await snapKpis({ fromDate: DAY1, toDate: DAY4, doctor: DOCTOR });
    assert.equal(m1doc.published, 180, 'the 12:00-15:00 exception publishes exactly 180 minutes');
    assert.equal(m1doc.closedDays, 3, 'three closed exception days count');
    const c1Db = await service.from('appointments')
      .select('starts_at, ends_at').eq('id', c1Id).single();
    const ssDb = await service.from('appointments')
      .select('starts_at, ends_at').eq('id', ssId).single();
    assert.ifError(c1Db.error);
    assert.ifError(ssDb.error);
    fixture.c1.ends_at = c1Db.data.ends_at;
    fixture.ss.ends_at = ssDb.data.ends_at;
    const c1Minutes = (new Date(c1Db.data.ends_at) - new Date(c1Db.data.starts_at)) / 60000;
    const ssMinutes = (new Date(ssDb.data.ends_at) - new Date(ssDb.data.starts_at)) / 60000;
    expectDelta(
      M0_FUT_DOC,
      m1doc,
      'booked',
      c1Minutes + ssMinutes,
      'doctor utilization = C1 + SS reservation minutes',
    );

    // Snapshots money: C1 (425) and SS (150) join; nothing was re-quoted.
    expectDelta(b, m1, 'bookedTotal', 575, 'C1 + SS snapshots');
    expectDelta(b, m1, 'priced', 2, 'C1 + SS snapshots');
    expectDelta(b, m1, 'avgSum', 425, 'C1 completed-only snapshot');
    expectDelta(b, m1, 'avgCount', 1, 'C1 completed-only snapshot');

    // Leads: C1 (20d) + SS (10d), anchored RPC bookings.
    expectDelta(b, m1, 'leadTotal', 30 * 1440, 'C1 + SS lead');
    expectDelta(b, m1, 'leadCount', 2, 'C1 + SS lead');

    // Later tests (including test 6's booked-minutes equality) measure
    // against the state THIS test left behind.
    M0_FUT = m1;
    M0_FUT_DOC = m1doc;
  });

  // ==========================================================================
  // Test 5: ledger family and notification outcomes; snapshot immutability.
  // ==========================================================================
  test('ledger stays ledger-only and catalog edits never rewrite snapshots', async () => {
    const rows = [
      { kind: 'revenue', amount: 700, entry_date: DAY2, category: LEDGER_CATEGORY, description: `KpiRun ${LEDGER_CATEGORY} revenue` },
      { kind: 'expense', amount: 100, entry_date: DAY2, category: LEDGER_CATEGORY, description: `KpiRun ${LEDGER_CATEGORY} expense` },
    ];
    const ins = await service.from('clinic_finance_entries').insert(rows.map((row) => ({ ...row, currency: 'EGP' })));
    assert.ifError(ins.error);

    // The appointment-notification trigger auto-creates the two tracking
    // rows ONLY for active anchored visits (a completed direct insert gets
    // none, and the completion patch revokes the pre-visit reminder), so the
    // flips below target rows that provably exist: C1's revoked reminder +
    // its still-owed feedback request (both delivered) and SS's reminder
    // (failed). Insert-free flips dodge the unique (appointment_id, type)
    // pairs the trigger maintains. The baseline is taken AFTER the ledger
    // seed but BEFORE the flips, so every delta isolates exactly those
    // status transitions.
    const flip = async (appointmentId, type, status) => {
      const res = await service.from('appointment_notifications')
        .update({
          status,
          sent_at: status === 'sent' ? new Date().toISOString() : null,
          // Keep the failed row out of the delivery worker's due set so the
          // assertion window stays deterministic on local cron stacks.
          next_retry_at: status === 'failed'
            ? new Date(Date.now() + 30 * 60_000).toISOString()
            : null,
        })
        .eq('appointment_id', appointmentId)
        .eq('type', type);
      assert.ifError(res.error);
    };
    const bNotif = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    await flip(fixture.c1.id, 'reminder', 'sent');
    await flip(fixture.c1.id, 'feedback_request', 'sent');
    await flip(fixture.ss.id, 'reminder', 'failed');

    const b = M0_FUT;
    const m1 = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    // Ledger deltas against the pre-ledger baseline are exact; notifications
    // measure their own flips against the fresh post-ledger baseline.
    expectDelta(b, m1, 'revenue', 700, 'ledger revenue delta');
    expectDelta(b, m1, 'expenses', 100, 'ledger expenses delta');
    expectDelta(b, m1, 'net', 600, 'ledger net delta');
    expectDelta(bNotif, m1, 'notesSent', 2, 'notification sent');
    expectDelta(bNotif, m1, 'notesFailed', 1, 'notification failed');
    expectDelta(bNotif, m1, 'notesPending', -2, 'two pending rows left the bucket (the pre-revoked reminder was never pending)');

    // Snapshot immutability: catalog edits after booking move NOTHING.
    const bumpBase = await service.from('services').update({ price_egp: 999 }).eq('slug', SERVICE);
    assert.ifError(bumpBase.error);
    const bumpOverride = await service.from('doctor_services')
      .update({ price_egp: 5 })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(bumpOverride.error);
    const immut = await snapKpis({ fromDate: DAY1, toDate: DAY4 });
    assert.equal(immut.bookedTotal, m1.bookedTotal, 'later catalog edits never rewrite saved totals');
    assert.equal(immut.avgSum, m1.avgSum, 'saved averages resist catalog edits');
    const restoreBase = await service.from('services').update({ price_egp: 150 }).eq('slug', SERVICE);
    assert.ifError(restoreBase.error);
    const restoreOverride = await service.from('doctor_services')
      .update({ price_egp: null })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(restoreOverride.error);
  });

  // ==========================================================================
  // Test 6: BOTH reschedule paths increment `appointments.reschedule_count`,
  // and the KPI payload mirrors the increments.
  // ==========================================================================
  test('staff and self-service reschedules each bump reschedule_count', async () => {
    let ssState = await service.from('appointments')
      .select('starts_at, ends_at, reschedule_count')
      .eq('id', fixture.ss.id).single();
    assert.ifError(ssState.error);
    assert.equal(ssState.data.reschedule_count, 0);

    // Staff path (the signed-in administrator is on the staff roster): move
    // to the LAST listed slot strictly after the current reservation.
    const list2 = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_day: DAY2,
    });
    const laterSlots = (list2.data.slots ?? []).map((s) => s.start)
      .filter((s) => new Date(s) > new Date(ssState.data.ends_at ?? ssState.data.starts_at));
    assert.ok(laterSlots.length >= 1, 'a later slot must exist for the staff move');
    const staffMove = await admin.rpc('staff_reschedule', {
      p_id: fixture.ss.id, p_start: laterSlots[laterSlots.length - 1],
    });
    assert.ifError(staffMove.error);
    assert.equal(staffMove.data.ok, true, JSON.stringify(staffMove.data));
    ssState = await service.from('appointments')
      .select('starts_at, ends_at, reschedule_count')
      .eq('id', fixture.ss.id).single();
    assert.ifError(ssState.error);
    assert.equal(ssState.data.reschedule_count, 1, 'staff_reschedule increments once');
    fixture.ss.ends_at = ssState.data.ends_at;

    // Self-service path through the patient access token.
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const tok = await service.from('appointment_access_tokens').insert({
      token_hash: tokenHash, appointment_id: fixture.ss.id,
    });
    assert.ifError(tok.error);

    const list3 = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_day: DAY2,
    });
    const otherSlots = (list3.data.slots ?? []).map((s) => s.start)
      .filter((s) => s !== ssState.data.starts_at);
    assert.ok(otherSlots.length >= 1, 'an alternative slot must exist for the self move');
    const selfMove = await anon.rpc('self_service_reschedule', {
      p_token: rawToken, p_start: otherSlots[0],
    });
    assert.ifError(selfMove.error);
    assert.equal(selfMove.data.ok, true, JSON.stringify(selfMove.data));
    ssState = await service.from('appointments')
      .select('starts_at, ends_at, reschedule_count')
      .eq('id', fixture.ss.id).single();
    assert.ifError(ssState.error);
    assert.equal(ssState.data.reschedule_count, 2, 'self_service_reschedule increments again');
    fixture.ss.ends_at = ssState.data.ends_at;

    // KPI payload mirrors both increments (doctor-scoped window).
    const m1doc = await snapKpis({ fromDate: DAY1, toDate: DAY4, doctor: DOCTOR });
    const bdoc = M0_FUT_DOC;
    expectDelta(bdoc, m1doc, 'reschedTotal', 2, 'reschedule_count mirrors both moves');
    expectDelta(bdoc, m1doc, 'reschedVisits', 1, 'one rescheduled visit');
    // Reservation length survives reschedules: booked minutes still only
    // carry C1 + SS as seeded in test 4 (SS keeps its 40-minute block).
    // Reservation length survives reschedules (40-minute SS block within
    // the same day): booked minutes equal the refreshed test-4 baseline.
    assert.ok(
      Math.abs(m1doc.booked - M0_FUT_DOC.booked) < 1e-9,
      `rescheduling must preserve reservation minutes: ${m1doc.booked} vs ${M0_FUT_DOC.booked}`,
    );
  });

  // ==========================================================================
  // Test 7: role boundaries hold on the direct RPC.
  // ==========================================================================
  test('receptionist and plain users are denied; anonymous callers cannot execute the KPI RPC', async () => {
    const deniedForReception = await reception.rpc('admin_kpi_analytics', {
      p_from_date: DAY1, p_to_date: DAY4,
    });
    assert.ifError(deniedForReception.error);
    assert.equal(deniedForReception.data.ok, false);
    assert.equal(deniedForReception.data.code, 'forbidden');

    const deniedForPlain = await plain.rpc('admin_kpi_analytics', {
      p_from_date: DAY1, p_to_date: DAY4,
    });
    assert.ifError(deniedForPlain.error);
    assert.equal(deniedForPlain.data.ok, false);
    assert.equal(deniedForPlain.data.code, 'forbidden');

    const deniedForAnon = await anon.rpc('admin_kpi_analytics', {
      p_from_date: DAY1, p_to_date: DAY4,
    });
    assert.ok(deniedForAnon.error, 'anonymous callers cannot execute the KPI RPC');

    const okForAdmin = await admin.rpc('admin_kpi_analytics', {
      p_from_date: DAY1, p_to_date: DAY4,
      p_doctor: DOCTOR, p_service: null, p_status: null,
    });
    assert.ifError(okForAdmin.error);
    assert.equal(okForAdmin.data.ok, true);
    const k = okForAdmin.data.kpis;
    for (const family of ['attendance', 'retention', 'utilization', 'money', 'operations']) {
      assert.ok(k[family], `the ${family} family exists for the administrator`);
    }
    assert.deepEqual(
      Object.keys(k.attendance).sort(),
      ['attendance_rate', 'counts', 'no_show', 'no_show_rate', 'per_doctor',
        'pre_visit_cancellations', 'resolved_visits'].sort(),
      'attendance carries no financial shape (counts + rates + per doctor)',
    );
    assert.deepEqual(
      Object.keys(k.money).sort(),
      ['ledger', 'snapshots'],
      'money object splits into exactly the two sanctioned families',
    );
  });

  // ==========================================================================
  // Test 8: application bindings + the receptionist KPI strip.
  // ==========================================================================
  test('application bindings and the receptionist KPI strip', async () => {
    // Administrator session binding succeeds and carries every KPI family.
    const kpisAsAdmin = await appClinicOperations.fetchClinicKpis({
      fromDate: DAY1, toDate: DAY4, doctor: '', service: '', status: '',
    });
    assert.equal(kpisAsAdmin.ok, true, JSON.stringify(kpisAsAdmin));
    assert.equal(kpisAsAdmin.value.ok, true);
    assert.equal(kpisAsAdmin.value.date_range.from, DAY1);
    assert.equal(kpisAsAdmin.value.date_range.to, DAY4);
    assert.equal(kpisAsAdmin.value.currency, 'EGP');
    assert.ok(kpisAsAdmin.value.kpis.attendance, 'attendance family present');
    assert.ok(kpisAsAdmin.value.kpis.retention, 'retention family present');
    assert.ok(kpisAsAdmin.value.kpis.utilization, 'utilization family present');
    assert.ok(kpisAsAdmin.value.kpis.money, 'money families present');
    assert.ok(kpisAsAdmin.value.kpis.operations, 'operations family present');

    // Strip deltas over the same window (measured against the BEFORE state):
    // completed C1+C2+C3 = +3, resolved +3 (pre-visit excluded), one
    // pre-visit cancel (P4), one pending (P5), one rescheduled visit (SS),
    // three completed anchors (P1, P2, P3), one 30-day rebooking (P1).
    const stripNow = await snapStrip();
    const bs = M0_STRIP;
    expectDelta(bs, stripNow, 'completed', 3, 'strip completed');
    expectDelta(bs, stripNow, 'resolved', 3, 'strip resolved');
    expectDelta(bs, stripNow, 'followup', 0, 'strip followup (no in-window resolved no_show)');
    expectDelta(bs, stripNow, 'preVisit', 1, 'strip pre-visit (P4)');
    expectDelta(bs, stripNow, 'pendConfirm', 1, 'strip pending confirmations (P5)');
    expectDelta(bs, stripNow, 'reschedVisits', 1, 'strip rescheduled visit (SS)');
    expectDelta(bs, stripNow, 'anchors', 3, 'strip anchors (P1, P2, P3)');
    expectDelta(bs, stripNow, 'rebooked30', 1, 'strip rebooked30 (P1)');

    // Switch the SSR session to the receptionist: the admin KPI binding is
    // refused, the strip is served, and NO financial shape appears anywhere.
    assert.ifError((await appSupabase.supabase.auth.signInWithPassword({
      email: RECEPTION_EMAIL, password: STAFF_PASSWORD,
    })).error);

    const kpisAsReception = await appClinicOperations.fetchClinicKpis({
      fromDate: DAY1, toDate: DAY4, doctor: '', service: '', status: '',
    });
    assert.equal(kpisAsReception.ok, false, 'the receptionist binding cannot load KPIs');

    const page = await appClinicOperations.fetchReceptionDashboard({
      fromDate: DAY1, toDate: DAY4, doctor: '', service: '', status: '',
    });
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.equal(page.value.ok, true);
    assert.ok(page.value.kpi_strip, 'the reception dashboard carries the KPI strip');
    assert.deepEqual(
      Object.keys(page.value.kpi_strip).sort(),
      ['attendance', 'retention', 'scheduling'],
      'the strip families are the non-financial three',
    );
    const serialized = JSON.stringify(page.value);
    for (const banned of ['revenue', 'expenses', 'net_income', 'total_booked', 'price_egp', 'currency', 'money']) {
      assert.ok(
        !serialized.includes(banned),
        `the strip payload must not carry financial vocabulary: ${banned}`,
      );
    }

    // The pre-existing operational payload keys survive untouched (issue #88).
    assert.ok(page.value.summary, 'summary survives');
    assert.ok(page.value.summary.status_breakdown, 'status breakdown survives (issue #88 keys intact)');
    assert.ok(page.value.doctor_workload, 'doctor workload survives');
    assert.ok(page.value.patient_activity, 'patient activity survives');

    // Restore the app session to the administrator (cleanup order matters).
    assert.ifError((await appSupabase.supabase.auth.signInWithPassword({
      email: ADMIN_EMAIL, password: STAFF_PASSWORD,
    })).error);
  });

  after(async () => {
    if (!service) return;
    const errors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { errors.push(`${name}: ${e?.message ?? e}`); }
    };

    await track('appointments', async () => {
      const del = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
      assert.ifError(del.error);
    });
    await track('patient records (cascade waitlist)', async () => {
      const del = await service.from('patient_records').delete().like('phone', `${PHONE_PREFIX}%`);
      assert.ifError(del.error);
    });
    await track('waitlist sweep', async () => {
      const del = await service.from('waitlist_requests')
        .delete().ilike('notes', `KpiRun ${LEDGER_CATEGORY}%`);
      assert.ifError(del.error);
    });
    await track('schedule exceptions', async () => {
      for (const exc of fixtureExceptions) {
        const del = await service.from('schedule_exceptions')
          .delete()
          .match({ doctor_slug: exc.doctor_slug, exception_date: exc.exception_date });
        assert.ifError(del.error);
      }
    });
    await track('weekly hours', async () => {
      if (createdWeeklyHourIds.length > 0) {
        const del = await service.from('doctor_weekly_hours').delete().in('id', createdWeeklyHourIds);
        assert.ifError(del.error);
      }
    });
    await track('doctor eligibility', async () => {
      for (const pair of createdEligibilityPairs) {
        const del = await service.from('doctor_services')
          .delete()
          .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
        assert.ifError(del.error);
      }
      // Restore any pre-existing doctor override rows (prices) this run cleared.
      for (const prior of eligibilitySnapshot) {
        const upd = await service.from('doctor_services')
          .update({ price_egp: prior.price_egp ?? null })
          .match({ doctor_slug: prior.doctor_slug, service_slug: prior.service_slug });
        assert.ifError(upd.error);
      }
    });
    await track('services', async () => {
      for (const original of serviceSnapshot ?? []) {
        const upd = await service.from('services')
          .update({
            duration_minutes: original.duration_minutes ?? null,
            buffer_minutes: original.buffer_minutes ?? null,
            price_egp: original.price_egp ?? null,
          })
          .eq('slug', original.slug);
        assert.ifError(upd.error);
      }
    });
    await track('finance ledger', async () => {
      const del = await service.from('clinic_finance_entries')
        .delete().ilike('description', `KpiRun ${LEDGER_CATEGORY}%`);
      assert.ifError(del.error);
    });
    await track('auth users', async () => {
      for (const id of createdUserIds) {
        await service.auth.admin.deleteUser(id);
      }
    });
    if (appServer) {
      await track('Vite SSR test server', () => appServer.close());
    }
    if (originalViteSupabaseEnv.url === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = originalViteSupabaseEnv.url;
    if (originalViteSupabaseEnv.anonKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = originalViteSupabaseEnv.anonKey;
    if (errors.length > 0) {
      console.error(`[admin-kpi-tabs tests] restoration problems (run tag ${RUN_TAG}):`, errors);
    }
  });
});

if (!tested) {
  // MISSING ENVIRONMENT MUST FAIL, not skip: a skipped suite could be mistaken
  // for a passing one. Never point the variables below at a production
  // project: only an isolated local/test stack (`supabase start`, Docker) is
  // supported.
  test('KPI analytics integration environment (issue #94)', () => {
    assert.ok(
      false,
      'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY must point at an isolated loopback Supabase stack',
    );
  });
}
