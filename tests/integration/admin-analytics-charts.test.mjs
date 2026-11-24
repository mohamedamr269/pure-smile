// Integration tests for issue #234: staff and administrator analytics dashboards.
//
// Coverage exercised against the isolated Supabase stack through the exact
// application bindings the pages use (Vite SSR-loaded src/lib modules):
//
//   * Chart series (daily volume by status, booked value per day/doctor/
//     service, doctor performance, ledger) respond to the Cairo date range,
//     doctor, service, and appointment-status filters — displayed totals and
//     export rows use the same filters.
//   * Booked value is sourced strictly from the saved appointment-time price
//     snapshots (issue #85): editing current catalog prices never rewrites it.
//   * Actual collected revenue, expenses, and net stay sourced only from the
//     finance ledger, with date-range-only filter semantics, labelled and
//     exported separately from booked value.
//   * Every analytics read stays administrator-only: receptionist and plain
//     signed-in users get `forbidden`, and anonymous callers cannot execute
//     the RPC at all.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL            e.g. http://127.0.0.1:56321 (`supabase start`)
//   SUPABASE_TEST_SERVICE_KEY    the stack's service key
//   SUPABASE_TEST_ANON_KEY       the stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD password for the staff users the suite creates
//
// Missing configuration reports a failing guard test — never a silent pass.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import React from 'react';
import { JSDOM } from 'jsdom';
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

// Skipped describe means the suite's fixtures never execute; the missing
// environment is separately reported as a failing guard test below so the
// command never exits zero on an unconfigured stack.
const describeHelper = tested ? describe : describe.skip;

describeHelper('staff and administrator analytics dashboards (issue #234) on isolated Supabase', () => {
  let service;
  let anon;
  let admin;
  let reception;
  let plain; // signed-in user NOT on the staff roster
  let appServer;
  let appClinicOperations;
  let appExport;
  let appSupabase;
  let appAnalyticsDashboard;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const SERVICE = 'teeth-cleaning';
  let SECOND = null; // second fixture service for the multi-service priced visit

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const PHONE_PREFIX = `+2011${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const PHONE_SEARCH = PHONE_PREFIX.replace(/\D/g, '').slice(2);
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const ADMIN_EMAIL = `analytics-admin-${RUN_TAG}@clinic-test.local`;
  const RECEPTION_EMAIL = `analytics-reception-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `analytics-plain-${RUN_TAG}@clinic-test.local`;
  const LEDGER_NOTE = `analytics-charts-${RUN_TAG}`;

  const suiteErrors = [];
  const createdUserIds = [];
  const createdWeeklyHourIds = [];
  const createdEligibilityPairs = [];
  let snapshot = null; // restored by `after()`: fixture service rows + eligibility prices
  const bookedAppointments = [];

  const totalApptStatuses = (report) => report.summary.status_breakdown ?? {};

  // --- Expected amounts; resolved after the fixture services are known ------
  const EXPECTED = {
    servicePrice: 150,
    secondPrice: 275,
    get visitATotal() { return SECOND ? this.servicePrice + this.secondPrice : this.servicePrice; },
    get visitBTotal() { return this.servicePrice; },
    get bookedTotal() { return this.visitATotal + this.visitBTotal; },
    // Per-item service attribution (issue #107 decision): a
    // `service_booked_value` row sums only its own appointment-time line
    // items, so a multi-service visit contributes each line to its own
    // service row and the rows stay additive with `total_booked` (no
    // per-visit double-counting). The shared service carries one line item
    // per visit (2 total); the second service carries only the multi-service
    // visit's own line (1).
    get sharedServiceTotal() { return this.servicePrice * 2; },
    get secondServiceTotal() { return this.secondPrice; },
  };

  // --- Fixture cleanup helpers ----------------------------------------------
  const snapshotState = async () => {
    const [svc] = await Promise.all([
      service.from('services')
        .select('slug, duration_minutes, buffer_minutes, price_egp, deposit_percentage')
        .eq('slug', SERVICE)
        .maybeSingle(),
    ]);
    assert.ifError(svc.error);
    return svc.data; // may be null on an unexpected stack; tests fail below then
  };

  const cleanupOwnedAppointments = async () => {
    // Sweep every appointment this suite could ever have created: the current
    // run's fixture phones and any historical `charts-*` booking e-mail (the
    // tag-guarded sweep makes the suite self-healing against leftovers from
    // interrupted earlier runs).
    const sweep = async (filters) => {
      const { data: owned, error } = await service
        .from('appointments')
        .select('id')
        .ilike('email', filters);
      assert.ifError(error);
      const ids = (owned ?? []).map((r) => r.id);
      if (ids.length > 0) {
        const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
        assert.ifError(tok.error);
      }
      const appt = await service.from('appointments').delete().ilike('email', filters);
      assert.ifError(appt.error);
    };
    await sweep(`charts-${RUN_TAG}@example.test`);
    await sweep('charts-%@example.test');
  };

  const cleanupLedgerRows = async () => {
    // Tag-guarded description marker: `ChartsRun analytics-charts-<run> …`
    // never collides with other suites, and the open-ended sweep also removes
    // rows left by interrupted earlier runs of this suite.
    const del = await service.from('clinic_finance_entries').delete().ilike('description', 'ChartsRun analytics-charts-%');
    assert.ifError(del.error);
  };

  const restoreWeeklyHours = async () => {
    if (createdWeeklyHourIds.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', createdWeeklyHourIds);
      assert.ifError(del.error);
    }
  };

  const restoreEligibility = async () => {
    for (const prior of snapshot?.eligibilityPrices ?? []) {
      const restore = await service.from('doctor_services')
        .update({ price_egp: prior.price_egp ?? null })
        .match({ doctor_slug: prior.doctor_slug, service_slug: prior.service_slug });
      assert.ifError(restore.error);
    }
    for (const pair of createdEligibilityPairs) {
      const del = await service.from('doctor_services')
        .delete()
        .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
      assert.ifError(del.error);
    }
  };

  const restoreServices = async () => {
    for (const original of snapshot?.serviceRows ?? []) {
      const upd = await service.from('services')
        .update({
          duration_minutes: original.duration_minutes ?? null,
          buffer_minutes: original.buffer_minutes ?? null,
          price_egp: original.price_egp ?? null,
          deposit_percentage: original.deposit_percentage ?? null,
        })
        .eq('slug', original.slug);
      assert.ifError(upd.error);
    }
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
    appExport = await appServer.ssrLoadModule('/src/lib/clinicAnalyticsExport.ts');
    appAnalyticsDashboard = await appServer.ssrLoadModule('/src/lib/analyticsDashboard.ts');

    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    admin = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    reception = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    plain = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    const firstServiceRow = await snapshotState();
    assert.ok(firstServiceRow, `${SERVICE} must exist on the fixture stack`);

    const secondPick = await service.from('services')
      .select('slug, duration_minutes, buffer_minutes, price_egp, deposit_percentage')
      .eq('is_active', true)
      .not('duration_minutes', 'is', null)
      .not('buffer_minutes', 'is', null)
      .neq('slug', SERVICE)
      .limit(1)
      .maybeSingle();
    assert.ifError(secondPick.error);
    SECOND = secondPick.data?.slug ?? null;

    // Sweep only auth users previously created by THIS suite namespace.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^analytics-(admin|reception|plain)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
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
        user_id: created.data.user.id, display_name: `Analytics Test ${role}`, is_active: true, role,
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

    // Fixture service values (explicit duration AND buffer) and explicit saved
    // prices; catalog edits later in the run prove the snapshot immutability.
    const serviceRows = [
      { slug: SERVICE, duration_minutes: 30, buffer_minutes: 10, price_egp: EXPECTED.servicePrice, deposit_percentage: 0 },
    ];
    if (SECOND) serviceRows.push({ slug: SECOND, duration_minutes: 20, buffer_minutes: 10, price_egp: EXPECTED.secondPrice, deposit_percentage: 0 });
    for (const row of serviceRows) {
      const upd = await service.from('services')
        .update({ duration_minutes: row.duration_minutes, buffer_minutes: row.buffer_minutes, price_egp: row.price_egp, deposit_percentage: row.deposit_percentage })
        .eq('slug', row.slug);
      assert.ifError(upd.error);
      const clear = await service.from('doctor_services')
        .update({ price_egp: null })
        .match({ doctor_slug: DOCTOR, service_slug: row.slug });
      assert.ifError(clear.error);
    }

    // Eligibility pairs for the fixture doctor (each row-added pair tracked).
    const eligSnap = await service.from('doctor_services')
      .select('doctor_slug, service_slug, price_egp')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(eligSnap.error);
    for (const row of serviceRows) {
      const pair = { doctor_slug: DOCTOR, service_slug: row.slug };
      const preExisting = (eligSnap.data ?? []).some(
        (e) => e.doctor_slug === pair.doctor_slug && e.service_slug === pair.service_slug,
      );
      const upsert = await service.from('doctor_services')
        .upsert(pair, { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' });
      assert.ifError(upsert.error);
      if (!preExisting) createdEligibilityPairs.push(pair);
    }

    // Publish weekly hours for the fixture doctor ONLY on weekdays missing a
    // row so both booking windows are addressable; additions are deleted in
    // `after()`.
    for (let weekday = 0; weekday < 7; weekday++) {
      const existing = await service.from('doctor_weekly_hours')
        .select('id')
        .eq('doctor_slug', DOCTOR)
        .eq('weekday', weekday)
        .limit(1)
        .maybeSingle();
      assert.ifError(existing.error);
      if (existing.data) continue;
      const ins = await service.from('doctor_weekly_hours')
        .insert({ doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00' })
        .select('id')
        .single();
      assert.ifError(ins.error);
      createdWeeklyHourIds.push(ins.data.id);
    }

    snapshot = {
      serviceRows: [firstServiceRow, SECOND ? secondPick.data : null].filter(Boolean),
      eligibilityPrices: (eligSnap.data ?? []).filter(
        (e) => SECOND ? [SERVICE, SECOND].includes(e.service_slug) : e.service_slug === SERVICE,
      ),
    };

    await bookFixtureAppointments();
    await seedFinanceLedger();
  });

  /** Book one multi-service + one single-service appointment on two days. */
  const bookFixtureAppointments = async () => {
    const dayA = cairoTodayPlus(3);
    const dayB = cairoTodayPlus(4);
    for (const [day, services, phone, total] of [
      [dayA, SECOND ? [SERVICE, SECOND] : [SERVICE], FIXTURE_PHONE(1), EXPECTED.visitATotal],
      [dayB, [SERVICE], FIXTURE_PHONE(2), EXPECTED.visitBTotal],
    ]) {
      const listing = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_services: services, p_day: day });
      assert.ifError(listing.error);
      assert.equal(listing.data.ok, true, `slots must exist for ${day}`);
      assert.ok(listing.data.slots.length >= 1, `fixture grid must hold a future slot on ${day}`);
      const start = listing.data.slots[0].start;

      // The quote must match the fixture prices exactly before booking.
      const quote = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: services });
      assert.ifError(quote.error);
      assert.equal(quote.data.ok, true);
      assert.equal(Number(quote.data.total_price_egp), total);

      const booked = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR,
        p_services: services,
        p_start: start,
        p_full_name: `Analytics Charts ${phone.endsWith('01') ? 'Patient A' : 'Patient B'}`,
        p_phone: phone,
        p_email: `charts-${RUN_TAG}@example.test`,
        p_notes: null,
        p_total_price_egp: total,
      });
      assert.ifError(booked.error);
      assert.equal(booked.data.ok, true, `fixture booking failed for ${day}: ${JSON.stringify(booked.data)}`);
      assert.equal(Number(booked.data.total_price_egp), total);
      bookedAppointments.push({ id: booked.data.id, reference: booked.data.booking_reference, day, services, total, phone });
    }

    // Patch statuses so the status series and doctor-performance completed
    // counts carry distinct values: appointment A completes, B is cancelled.
    const patch = async (phone, status) => {
      const row = bookedAppointments.find((appt) => appt.phone === phone);
      const upd = await service.from('appointments').update({ status }).eq('id', row.id);
      assert.ifError(upd.error);
      await service.from('appointments').select('status').eq('id', row.id).single()
        .then((res) => { assert.ifError(res.error); row.status = res.data.status; });
    };
    await patch(FIXTURE_PHONE(1), 'completed');
    await patch(FIXTURE_PHONE(2), 'cancelled');
  };

  /** Finance ledger rows the charts must reflect — and only those. */
  const seedFinanceLedger = async () => {
    const day = bookedAppointments[0].day;
    const rows = [
      { kind: 'revenue', amount: 700, entry_date: day, category: 'payments', description: `ChartsRun ${LEDGER_NOTE} revenue` },
      { kind: 'expense', amount: 100, entry_date: day, category: 'supplies', description: `ChartsRun ${LEDGER_NOTE} expense` },
    ];
    const ins = await service.from('clinic_finance_entries').insert(rows.map((row) => ({ ...row, currency: 'EGP' })));
    assert.ifError(ins.error);
  };

  after(async () => {
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('appointments+tokens', () => cleanupOwnedAppointments());
      await track('patient records', async () => {
        // Appointments are gone first; orphaned records clean up by the
        // suite's `charts-*` booking e-mail marker.
        const del = await service.from('patient_records').delete().ilike('email', 'charts-%@example.test');
        assert.ifError(del.error);
      });
      await track('weekly hours', () => restoreWeeklyHours());
      await track('eligibility', () => restoreEligibility());
      await track('services', () => restoreServices());
      await track('finance ledger', () => cleanupLedgerRows());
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
      console.error(`[admin-analytics-charts tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  const load = async (filters = {}) => {
    const result = await appClinicOperations.fetchClinicAnalytics({
      fromDate: bookedAppointments[0].day,
      toDate: bookedAppointments[1].day,
      doctor: '',
      service: '',
      status: '',
      ...filters,
    });
    return result;
  };

  test('chart series flow through filters: dates, doctor, service, and status', async () => {
    const full = await load();
    assert.equal(full.ok, true, `fetch must succeed, got ${full.code ?? ''}`);
    const report = full.value;

    // Both visits are represented with their exact saved totals.
    assert.equal(report.summary.total_appointments, 2);
    // Statuses follow the patched workflow rows: one completed, one cancelled.
    assert.equal(totalApptStatuses(report).completed, 1);
    assert.equal(totalApptStatuses(report).cancelled, 1);

    // Daily volume carries one row per appointment day with exact counts.
    assert.equal(report.charts.daily_volume.length, 2);
    const dayARow = report.charts.daily_volume.find((row) => row.date === bookedAppointments[0].day);
    const dayBRow = report.charts.daily_volume.find((row) => row.date === bookedAppointments[1].day);
    assert.ok(dayARow && dayBRow, 'both appointment days appear in the daily series');
    assert.equal(dayARow.total, 1);
    assert.equal(dayARow.completed, 1);
    assert.equal(dayBRow.total, 1);
    assert.equal(dayBRow.cancelled, 1);

    // Date range narrows to one day only.
    const singleDay = await load({ fromDate: bookedAppointments[1].day, toDate: bookedAppointments[1].day });
    assert.equal(singleDay.ok, true);
    assert.equal(singleDay.value.summary.total_appointments, 1);
    assert.deepEqual(singleDay.value.charts.daily_volume.map((row) => row.date), [bookedAppointments[1].day]);

    // Service filter: the shared service matches BOTH visits; the second
    // service matches only the multi-service visit.
    const sharedService = await load({ service: SERVICE });
    assert.equal(sharedService.ok, true);
    assert.equal(sharedService.value.summary.total_appointments, 2);
    if (SECOND) {
      const secondOnly = await load({ service: SECOND });
      assert.equal(secondOnly.ok, true);
      assert.equal(secondOnly.value.summary.total_appointments, 1);
      assert.equal(secondOnly.value.charts.daily_volume.length, 1);
    }

    // Status filter: only the completed visit survives.
    const completedOnly = await load({ status: 'completed' });
    assert.equal(completedOnly.ok, true);
    assert.equal(completedOnly.value.summary.total_appointments, 1);
    assert.deepEqual(
      completedOnly.value.charts.daily_volume.map((row) => row.completed),
      [1],
    );

    // Doctor filter with a doctor holding no bookings empties the series.
    const otherDoctor = await load({ doctor: 'dr-nonexistent-analytics-test' });
    assert.equal(otherDoctor.ok, true);
    assert.equal(otherDoctor.value.summary.total_appointments, 0);
    assert.deepEqual(otherDoctor.value.charts.daily_volume, []);
    assert.deepEqual(otherDoctor.value.charts.booked_value_daily, []);
  });

  test('period comparison uses equal adjacent ranges and the same server filters', async () => {
    const fromDate = bookedAppointments[0].day;
    const toDate = bookedAppointments[1].day;
    const previous = appAnalyticsDashboard.previousEquivalentDateRange(fromDate, toDate);
    assert.ok(previous);
    const filters = { doctor: DOCTOR, service: SERVICE, status: '' };
    const currentReport = await load({ fromDate, toDate, ...filters });
    const previousReport = await load({ fromDate: previous.fromDate, toDate: previous.toDate, ...filters });
    assert.equal(currentReport.ok, true);
    assert.equal(previousReport.ok, true);

    const comparison = await appClinicOperations.fetchClinicAnalyticsPeriodComparison({
      fromDate, toDate, previousFromDate: previous.fromDate, previousToDate: previous.toDate, ...filters,
    });
    assert.equal(comparison.ok, true, `comparison must succeed, got ${comparison.code ?? ''}`);
    assert.deepEqual(comparison.value.current_range, { from: fromDate, to: toDate });
    assert.deepEqual(comparison.value.previous_range, { from: previous.fromDate, to: previous.toDate });
    assert.equal(comparison.value.current.appointments, currentReport.value.summary.total_appointments);
    assert.equal(comparison.value.previous.appointments, previousReport.value.summary.total_appointments);
    assert.equal(Number(comparison.value.current.booked_value), Number(currentReport.value.booked_value.total_booked));
    assert.equal(Number(comparison.value.current.recorded_revenue), Number(currentReport.value.finance.total_revenue));

    const refused = await reception.rpc('admin_analytics_period_comparison', {
      p_from_date: fromDate, p_to_date: toDate,
      p_previous_from_date: previous.fromDate, p_previous_to_date: previous.toDate,
      p_doctor: DOCTOR, p_service: SERVICE, p_status: null,
    });
    assert.ifError(refused.error);
    assert.deepEqual(refused.data, { ok: false, code: 'forbidden' });
  });

  test('booked value comes from saved snapshots and resists catalog edits', async () => {
    const full = await load();
    assert.equal(full.ok, true);
    const report = full.value;

    // Total booked value equals the two saved appointment-time totals.
    assert.equal(Number(report.booked_value.total_booked), EXPECTED.bookedTotal);
    assert.equal(report.booked_value.unpriced_appointments, 0);

    // Daily booked series mirrors the visits (day A: multi-service total).
    assert.equal(report.charts.booked_value_daily.length, 2);
    const dayARow = report.charts.booked_value_daily.find((row) => row.date === bookedAppointments[0].day);
    const dayBRow = report.charts.booked_value_daily.find((row) => row.date === bookedAppointments[1].day);
    assert.equal(Number(dayARow.booked_total), EXPECTED.visitATotal);
    assert.equal(Number(dayBRow.booked_total), EXPECTED.visitBTotal);

    // Doctor performance carries counts + saved amount per doctor.
    const doctorRow = report.charts.doctor_performance.find((row) => row.doctor_slug === DOCTOR);
    assert.ok(doctorRow, 'fixture doctor is present in the performance series');
    assert.equal(doctorRow.appointment_count, 2);
    assert.equal(doctorRow.completed_count, 1);
    assert.equal(Number(doctorRow.booked_total), EXPECTED.bookedTotal);
    assert.equal(doctorRow.unpriced_count, 0);

    // Service booked value: per-item semantics (issue #107 decision) — each
    // service row sums only its own appointment-time line items, so the rows
    // stay additive with `total_booked` (the EXPECTED block above records the
    // attribution rationale).
    const sharedValue = report.charts.service_booked_value.find((row) => row.service_slug === SERVICE);
    assert.ok(sharedValue);
    assert.equal(Number(sharedValue.booked_total), EXPECTED.sharedServiceTotal);
    assert.equal(sharedValue.item_count, 2);
    assert.equal(sharedValue.unpriced_items, 0);
    if (SECOND) {
      const secondValue = report.charts.service_booked_value.find((row) => row.service_slug === SECOND);
      assert.ok(secondValue, 'second fixture service is present in the service booked-value series');
      assert.equal(Number(secondValue.booked_total), EXPECTED.secondServiceTotal);
      assert.equal(secondValue.item_count, 1);
      assert.equal(secondValue.unpriced_items, 0);
      assert.equal(
        Number(sharedValue.booked_total) + Number(secondValue.booked_total),
        EXPECTED.bookedTotal,
        'service rows stay additive with total_booked (per-item, no double-count)',
      );
    }

    // Snapshot immutability: rewriting catalog prices (base + doctor pair)
    // for BOTH fixture services leaves every displayed historic amount
    // untouched — including the per-item service rows themselves.
    const catalogBump = await service.from('services').update({ price_egp: 999 }).eq('slug', SERVICE);
    assert.ifError(catalogBump.error);
    const pairBump = await service.from('doctor_services').update({ price_egp: 888 })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(pairBump.error);
    if (SECOND) {
      const secondBump = await service.from('services').update({ price_egp: 999 }).eq('slug', SECOND);
      assert.ifError(secondBump.error);
      const secondPairBump = await service.from('doctor_services').update({ price_egp: 888 })
        .match({ doctor_slug: DOCTOR, service_slug: SECOND });
      assert.ifError(secondPairBump.error);
    }

    const afterEdit = await load();
    assert.equal(afterEdit.ok, true);
    assert.equal(Number(afterEdit.value.booked_value.total_booked), EXPECTED.bookedTotal);
    const editedDoctorRow = afterEdit.value.charts.doctor_performance.find((row) => row.doctor_slug === DOCTOR);
    assert.equal(Number(editedDoctorRow.booked_total), EXPECTED.bookedTotal);
    const editedDayARow = afterEdit.value.charts.booked_value_daily.find((row) => row.date === bookedAppointments[0].day);
    assert.equal(Number(editedDayARow.booked_total), EXPECTED.visitATotal);
    const editedSharedRow = afterEdit.value.charts.service_booked_value.find((row) => row.service_slug === SERVICE);
    assert.ok(editedSharedRow);
    assert.equal(Number(editedSharedRow.booked_total), EXPECTED.sharedServiceTotal);
    assert.equal(editedSharedRow.item_count, 2);
    if (SECOND) {
      const editedSecondRow = afterEdit.value.charts.service_booked_value.find((row) => row.service_slug === SECOND);
      assert.ok(editedSecondRow);
      assert.equal(Number(editedSecondRow.booked_total), EXPECTED.secondServiceTotal);
      assert.equal(editedSecondRow.item_count, 1);
    }
  });

  test('ledger revenue, expenses, and net stay ledger-only and follow the date range even under doctor/status filters', async () => {
    const full = await load();
    assert.equal(full.ok, true);
    const report = full.value;

    // The seeded ledger rows: 700 revenue, 100 expenses, 600 net.
    assert.equal(Number(report.finance.total_revenue), 700);
    assert.equal(Number(report.finance.total_expenses), 100);
    assert.equal(Number(report.finance.net_income), 600);
    const ledgerDay = report.finance.daily_ledger.find((row) => row.date === bookedAppointments[0].day);
    assert.ok(ledgerDay);
    assert.equal(Number(ledgerDay.net), 600);

    // Booked value and ledger amounts are distinct sources: 700 collected
    // revenue against a different booked figure.
    assert.equal(Number(report.booked_value.total_booked), EXPECTED.bookedTotal);
    assert.notEqual(Number(report.finance.total_revenue), Number(report.booked_value.total_booked));

    // Doctor + status filters do NOT touch ledger semantics — the date range
    // drives recorded entries regardless of empty appointment results.
    const emptied = await load({ doctor: 'dr-nonexistent-analytics-test', status: 'pending' });
    assert.equal(emptied.ok, true);
    assert.equal(emptied.value.summary.total_appointments, 0);
    assert.equal(Number(emptied.value.finance.total_revenue), 700);
    assert.equal(Number(emptied.value.finance.net_income), 600);
    assert.equal(emptied.value.finance.filter_note?.includes('date range'), true);
  });

  test('receptionist and plain users are denied; anonymous callers cannot execute the analytics RPC', async () => {
    const receptionCall = await reception.rpc('admin_clinic_analytics', {
      p_from_date: bookedAppointments[0].day,
      p_to_date: bookedAppointments[1].day,
    });
    assert.ifError(receptionCall.error);
    assert.equal(receptionCall.data.ok, false);
    assert.equal(receptionCall.data.code, 'forbidden');

    const plainCall = await plain.rpc('admin_clinic_analytics', {
      p_from_date: bookedAppointments[0].day,
      p_to_date: bookedAppointments[1].day,
    });
    assert.ifError(plainCall.error);
    assert.equal(plainCall.data.ok, false);
    assert.equal(plainCall.data.code, 'forbidden');

    // EXECUTE is revoked from anon: the call fails at the privilege layer,
    // before the role check could ever matter.
    const anonCall = await anon.rpc('admin_clinic_analytics', {
      p_from_date: bookedAppointments[0].day,
      p_to_date: bookedAppointments[1].day,
    });
    assert.ok(anonCall.error, 'anon users must not be able to execute the RPC at all');
  });

  test('export rows carry the selected filters and keep booked value distinct from ledger amounts', async () => {
    const full = await load({ doctor: DOCTOR, service: SECOND ?? SERVICE, status: '' });
    assert.equal(full.ok, true);
    const report = full.value;

    // English export: filter block + both money sections worded distinctly.
    const enRows = appExport.clinicAnalyticsExportRows(report, 'en');
    assert.ok(enRows.some((row) => row[0] === 'Doctor' && row[1] === DOCTOR));
    assert.ok(enRows.some((row) => row[0] === 'Service' && row[1] === (SECOND ?? SERVICE)));
    assert.ok(enRows.some((row) => String(row[0]).includes('not collected revenue')));
    assert.ok(enRows.some((row) => row[0] === 'Recorded revenue' && Number(row[1]) === 700));
    assert.ok(enRows.some((row) => row[0] === 'Recorded expenses' && Number(row[1]) === 100));
    const bookedIndex = enRows.findIndex((row) => String(row[0]).includes('not collected revenue'));
    const ledgerIndex = enRows.findIndex((row) => row[0] === 'Recorded revenue');
    assert.ok(bookedIndex >= 0 && ledgerIndex >= 0, 'booked value and ledger sections both appear');

    // Arabic export keeps the same separation.
    const arRows = appExport.clinicAnalyticsExportRows(report, 'ar');
    assert.ok(arRows.some((row) => String(row[0]).includes('قيمة الحجوزات المحفوظة') && String(row[0]).includes('ليست إيراداً')));
    assert.ok(arRows.some((row) => row[0] === 'الإيرادات المسجلة' && Number(row[1]) === 700));
  });

  test('analytics date presets feed the isolated administrator, reception, and feedback aggregate seams', async () => {
    const range = appAnalyticsDashboard.analyticsDateRange('today', new Date());
    const adminSession = (await admin.auth.getSession()).data.session;
    assert.ok(adminSession);
    assert.ifError((await appSupabase.supabase.auth.setSession({
      access_token: adminSession.access_token,
      refresh_token: adminSession.refresh_token,
    })).error);

    const adminReport = await appClinicOperations.fetchClinicAnalytics({ ...range, doctor: '', service: '', status: '' });
    const adminKpis = await appClinicOperations.fetchClinicKpis({ ...range, doctor: '', service: '', status: '' });
    assert.equal(adminReport.ok, true);
    assert.equal(adminKpis.ok, true);
    assert.deepEqual(adminReport.value.date_range, { from: range.fromDate, to: range.toDate });

    const receptionSession = (await reception.auth.getSession()).data.session;
    assert.ok(receptionSession);
    assert.ifError((await appSupabase.supabase.auth.setSession({
      access_token: receptionSession.access_token,
      refresh_token: receptionSession.refresh_token,
    })).error);
    const receptionReport = await appClinicOperations.fetchReceptionDashboard({
      ...range, doctor: '', service: '', status: '',
    });
    const feedbackReport = await appClinicOperations.fetchFeedbackDashboard({
      ...range, doctor: '', service: '', rating: '', label: '',
    });
    assert.equal(receptionReport.ok, true);
    assert.equal(feedbackReport.ok, true);
    assert.deepEqual(receptionReport.value.date_range, { from: range.fromDate, to: range.toDate });
    assert.deepEqual(feedbackReport.value.date_range, { from: range.fromDate, to: range.toDate });
    assert.equal(feedbackReport.value.overview.average_rating === null || feedbackReport.value.overview.average_rating <= 5, true);

    const browser = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
      url: 'http://localhost/staff',
      pretendToBeVisual: true,
    });
    browser.window.localStorage.setItem('clinic-language', 'en');
    const savedGlobals = new Map();
    const globalNames = ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'Node', 'Element', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'InputEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'screen', 'Image'];
    for (const key of globalNames) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: browser.window[key] });
    }
    let root;
    try {
      const [{ createRoot }, languageModule] = await Promise.all([
        import('react-dom/client'),
        appServer.ssrLoadModule('/src/lib/language.tsx'),
      ]);
      const checkPanel = async ({ path, session, testId, chartTestId, panelProps = {} }) => {
        assert.ifError((await appSupabase.supabase.auth.setSession({
          access_token: session.access_token,
          refresh_token: session.refresh_token,
        })).error);
        const component = await appServer.ssrLoadModule(path);
        root = createRoot(browser.window.document.getElementById('root'));
        root.render(React.createElement(languageModule.LanguageProvider, null, React.createElement(component.default, panelProps)));
        const waitFor = async (predicate, label) => {
          const deadline = Date.now() + 10000;
          while (!predicate()) {
            if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        };
        await waitFor(() => browser.window.document.querySelector(`[data-testid="${testId}"]`), `${testId} panel`);
        if (testId === 'admin-analytics-panel') {
          await waitFor(() => browser.window.document.querySelector('[data-testid="admin-period-comparison"]'), 'server-backed prior-period comparison');
          const dateInputs = [...browser.window.document.querySelectorAll('[data-testid="analytics-date-filter"] input[type="date"]')];
          const today = appAnalyticsDashboard.analyticsDateRange('today').fromDate;
          const shiftCairoDay = (day, amount) => {
            const date = new Date(`${day}T12:00:00.000Z`);
            date.setUTCDate(date.getUTCDate() + amount);
            return date.toISOString().slice(0, 10);
          };
          const setDateInput = (input, value) => {
            const setter = Object.getOwnPropertyDescriptor(browser.window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, value);
            input.dispatchEvent(new browser.window.Event('input', { bubbles: true }));
            input.dispatchEvent(new browser.window.Event('change', { bubbles: true }));
          };
          // Include the future fixture bookings and at least two weeks so the
          // time-series range brush is exercised against real aggregate rows.
          setDateInput(dateInputs[0], shiftCairoDay(today, -10));
          setDateInput(dateInputs[1], shiftCairoDay(today, 4));
          await waitFor(() => dateInputs[0].value === shiftCairoDay(today, -10) && dateInputs[1].value === shiftCairoDay(today, 4), 'custom long date range');
          const comparisonText = () => browser.window.document.querySelector('[data-testid="admin-period-comparison"]')?.textContent ?? '';
          const rangeLabel = `${appAnalyticsDashboard.localizedCairoDate(shiftCairoDay(today, -10), 'en')} – ${appAnalyticsDashboard.localizedCairoDate(shiftCairoDay(today, 4), 'en')}`;
          await waitFor(() => comparisonText().includes(rangeLabel), `server reflects custom range ${rangeLabel}`);
          const statusChartWithBrush = () => browser.window.document.querySelector('[data-testid="admin-chart-status-trend"] [data-testid="chart-range-brush"]');
          await waitFor(() => statusChartWithBrush(), 'long daily chart range brush');
          const statusChart = browser.window.document.querySelector('[data-testid="admin-chart-status-trend"]');
          assert.ok(statusChart.querySelector('[data-testid="chart-range-brush"]'), 'long daily charts expose a range brush');
          const seriesToggles = () => [...browser.window.document.querySelectorAll('[data-testid="admin-chart-status-trend"] button[aria-pressed]')];
          let buttons = seriesToggles();
          assert.ok(buttons.length >= 2, 'status chart exposes keyboard-operable series controls');
          buttons[0].click();
          await waitFor(() => seriesToggles()[0]?.getAttribute('aria-pressed') === 'false', 'first status series hidden');
          for (let index = 1; index < buttons.length; index += 1) {
            seriesToggles()[index].click();
            await waitFor(() => seriesToggles()[index]?.getAttribute('aria-pressed') === 'false', `status series ${index} hidden`);
          }
          buttons = seriesToggles();
          assert.ok(buttons.every((toggle) => toggle.getAttribute('aria-pressed') === 'false'));
          buttons[0].click();
          await waitFor(() => seriesToggles()[0]?.getAttribute('aria-pressed') === 'true', 'status series restored');
        }
        if (chartTestId) {
          await waitFor(() => browser.window.document.querySelector(`[data-testid="${chartTestId}"]`), `${chartTestId} chart`);
          const chart = browser.window.document.querySelector(`[data-testid="${chartTestId}"]`);
          const disclosure = chart.querySelector('details summary');
          assert.ok(disclosure, `${chartTestId} exposes an exact-values table`);
          disclosure.click();
          const categories = [...chart.querySelectorAll('table thead th')]
            .slice(1)
            .map((heading) => heading.textContent);
          assert.deepEqual(categories, ['1', '2', '3', '4', '5']);
        }
        const last7 = [...browser.window.document.querySelectorAll('[data-testid="analytics-date-filter"] button')]
          .find((button) => button.textContent.includes('Last 7 days'));
        assert.ok(last7, `${testId} exposes the Last 7 days preset`);
        last7.click();
        await waitFor(() => browser.window.document.querySelectorAll('[data-testid="analytics-date-filter"] input[type="date"]')[0]?.value === appAnalyticsDashboard.analyticsDateRange('last7').fromDate, `${testId} date preset`);
        assert.equal(browser.window.document.querySelectorAll('[data-testid="analytics-date-filter"] input[type="date"]')[1].value, appAnalyticsDashboard.analyticsDateRange('last7').toDate);
        if (testId === 'reception-dashboard-panel') {
          await waitFor(() => browser.window.document.querySelector('[data-testid="reception-priority-work"]'), 'reception priority work');
          const priority = browser.window.document.querySelector('[data-testid="reception-priority-work"]');
          assert.ok(priority, 'reception dashboard places urgent appointment work before general metrics');
          const shortcuts = [...priority.querySelectorAll('button')];
          assert.equal(shortcuts.length, 2);
          shortcuts[1].click();
          assert.equal(openedAppointmentsStatus, 'reschedule_required');
        }
        if (testId === 'feedback-dashboard-panel') {
          await waitFor(() => browser.window.document.querySelector('[data-testid="feedback-priority-work"]'), 'feedback priority work');
          const priority = browser.window.document.querySelector('[data-testid="feedback-priority-work"]');
          assert.ok(priority, 'feedback dashboard places recent negative work before its overview metrics');
          priority.querySelector('button').click();
          await waitFor(() => browser.window.document.querySelector('[data-testid="feedback-tab-recent"]'), 'recent negative feedback tab');
        }
        if (testId === 'admin-analytics-panel') {
          await waitFor(() => browser.window.document.querySelector('[data-testid="admin-period-comparison"]'), 'updated prior-period comparison');
          const panel = browser.window.document.querySelector('[data-testid="admin-analytics-panel"]');
          const doctorSelect = () => [...browser.window.document.querySelector('[data-testid="admin-analytics-panel"]')?.querySelectorAll('select') ?? []]
            .find((select) => [...select.options].some((option) => option.value === DOCTOR));
          await waitFor(() => doctorSelect()?.options.length > 1, 'doctor filter options');
          const doctorName = [...doctorSelect().options].find((option) => option.value === DOCTOR)?.textContent?.trim();
          const doctorChart = panel.querySelector('[data-testid="admin-chart-doctor-performance"]');
          const category = [...doctorChart.querySelectorAll('[role="button"]')]
            .find((button) => button.getAttribute('aria-label')?.startsWith(`${doctorName} —`));
          assert.ok(category, 'doctor categories have an accessible drilldown control');
          category.dispatchEvent(new browser.window.MouseEvent('click', { bubbles: true }));
          await waitFor(() => doctorSelect()?.value === DOCTOR, 'doctor drilldown filter');
          const clearSelection = [...panel.querySelectorAll('button')]
            .find((button) => button.textContent.includes('Clear chart selection'));
          assert.ok(clearSelection, 'chart drilldown can be cleared');
          clearSelection.click();
          await waitFor(() => doctorSelect()?.value === '', 'cleared doctor drilldown');
          assert.equal(browser.window.document.querySelectorAll('[data-testid="analytics-date-filter"] input[type="date"]')[1].value, appAnalyticsDashboard.analyticsDateRange('last7').toDate, 'clearing the chart drilldown keeps the selected date period');
        }
        root.unmount();
        root = null;
        browser.window.document.getElementById('root').replaceChildren();
      };

      await checkPanel({
        path: '/src/components/AdminAnalyticsPanel.tsx',
        session: adminSession,
        testId: 'admin-analytics-panel',
      });
      let openedAppointmentsStatus = null;
      await checkPanel({
        path: '/src/components/StaffReceptionDashboard.tsx',
        session: receptionSession,
        testId: 'reception-dashboard-panel',
        panelProps: { onOpenAppointments: (status) => { openedAppointmentsStatus = status; } },
      });
      await checkPanel({
        path: '/src/components/StaffFeedbackDashboard.tsx',
        session: receptionSession,
        testId: 'feedback-dashboard-panel',
        chartTestId: 'feedback-chart-rating-distribution',
      });
    } finally {
      if (root) root.unmount();
      browser.window.close();
      for (const [key, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  });
});

// The guard test always runs: an unconfigured environment is a failure, never
// a silent skip.
test('staff and administrator analytics integration environment (issue #234)', () => {
  if (!tested) {
    assert.equal(
      true, false,
      'Integration environment unavailable: set SUPABASE_TEST_URL (loopback), SUPABASE_TEST_SERVICE_KEY, and SUPABASE_TEST_ANON_KEY.',
    );
  }
  assert.ok(true);
});

// --- small helpers -----------------------------------------------------------

function cairoTodayPlus(days) {
  const [y, m, d] = cairoToday().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().split('T')[0];
}

function cairoToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}
