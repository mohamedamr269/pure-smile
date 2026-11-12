// Integration tests for issue #86: saved appointment prices in patient and
// staff records.
//
// Coverage exercised against the isolated Supabase stack through the exact
// application bindings the pages use (Vite SSR-loaded src/lib modules):
//
//   * Patient secure self-service appointment view (webhook-delivered token
//     only) shows the saved per-service EGP snapshot amounts and the saved
//     visit total from the booking transaction (`appointment_services.price_egp`,
//     `appointments.total_price_egp`).
//   * The shared staff roster row (appointment detail for BOTH the
//     administrator and the receptionist) carries the same saved amounts.
//   * The staff patient record (visit history via `get_patient_profile`)
//     carries the same saved amounts — this RPC gained the fields in
//     20261107010000_patient_history_price_records.sql.
//   * Legacy appointments without itemized price snapshots (single-service
//     rows booked before issue #85) render explicit NULL amounts in all three
//     views — never a re-quoted amount invented from the current catalog.
//   * Editing current catalog prices (`services.price_egp`,
//     `doctor_services.price_egp`) leaves every displayed historical amount
//     unchanged: the payloads only read the immutable snapshots.
//   * Price display adds no clinical data (exact payload key sets) and the
//     self-service token boundary is intact: a booking reference alone
//     commands no read, and patient history stays an authenticated-staff seam.
//
// STATE-PRESERVATION CONTRACT (identical in spirit to the sibling suites):
// the suite snapshots the fixture service rows (duration, buffer, price),
// eligibility prices, and weekly hours it may touch and restores them in
// `after()`, row-addressed; appointments, tokens, and patient records are
// scoped to this run's UNIQUE phone prefix; auth users live under the
// per-run clinic-test.local namespace and only accounts this process created
// are deleted.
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
// Missing configuration reports a failing guard test — never a silent pass.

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

const addMinutes = (isoStart, minutes) => {
  const dt = new Date(new Date(isoStart).getTime() + minutes * 60_000);
  return dt.toISOString();
};

// Skipped describe means the suite's fixtures never execute; the missing
// environment is separately reported as a failing guard test below so the
// command never exits zero on an unconfigured stack.
const describeHelper = tested ? describe : describe.skip;

describeHelper('saved appointment prices in patient and staff records (issue #86) on isolated Supabase', () => {
  let service;
  let anon;
  let admin;
  let reception;
  let plain; // signed-in user NOT on the staff roster
  let appServer;
  let appOnlineBooking;
  let appClinicOperations;
  let appSupabase;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const SERVICE = 'teeth-cleaning';
  let SECOND = null; // second fixture service for the multi-service line items

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Digits-only, unique per run: safe against any phone-format validation and
  // trivially attributable to this run after a crash (same contract as the
  // sibling suites).
  const PHONE_PREFIX = `+2010${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const PHONE_SEARCH = PHONE_PREFIX.replace(/\D/g, '').slice(2);
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const ADMIN_EMAIL = `price-records-admin-${RUN_TAG}@clinic-test.local`;
  const RECEPTION_EMAIL = `price-records-reception-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `price-records-plain-${RUN_TAG}@clinic-test.local`;

  const tokenFor = () => crypto.randomBytes(32).toString('base64url');
  const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

  const createdUserIds = [];
  const createdWeeklyHourIds = [];
  const createdEligibilityPairs = [];
  let snapshot = null; // restored by `after()`: fixture service rows + eligibility prices
  const bookedAppointments = [];
  let legacyAppointment = null;
  let legacyPatientRecordId = null;
  let suiteErrors = [];

  const snapshotState = async () => {
    const [svc] = await Promise.all([
      service.from('services')
        .select('slug, duration_minutes, buffer_minutes, price_egp')
        .eq('slug', SERVICE)
        .maybeSingle(),
    ]);
    assert.ifError(svc.error);
    return svc.data; // may be null on an unexpected stack; tests fail below then
  };

  /** Find this run's patient record behind a fixture phone across normalizations. */
  const findPatientRecordByPhone = async (phone) => {
    const digits = phone.replace(/\D/g, '');
    const res = await service.from('patient_records')
      .select('id, phone')
      .ilike('phone', `%${digits.slice(2)}%`);
    assert.ifError(res.error);
    const rows = res.data ?? [];
    assert.ok(rows.length <= 1, 'each fixture phone owns at most one patient record');
    return rows.length ? rows[0] : null;
  };

  const cleanupOwnedAppointments = async () => {
    const { data: owned, error } = await service
      .from('appointments')
      .select('id')
      .ilike('phone', `%${PHONE_SEARCH}%`);
    assert.ifError(error);
    const ids = (owned ?? []).map((r) => r.id);
    if (ids.length > 0) {
      const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      assert.ifError(tok.error);
    }
    const appt = await service.from('appointments').delete().ilike('phone', `%${PHONE_SEARCH}%`);
    assert.ifError(appt.error);
  };

  const cleanupOwnedPatientRecords = async () => {
    const del = await service.from('patient_records').delete().ilike('phone', `%${PHONE_SEARCH}%`);
    assert.ifError(del.error);
  };

  const restoreWeeklyHours = async () => {
    if (createdWeeklyHourIds.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', createdWeeklyHourIds);
      assert.ifError(del.error);
    }
  };

  const restoreEligibility = async () => {
    // Restore the earlier prices of pre-existing pairs exactly, then remove
    // only the pairs this suite created.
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
        })
        .eq('slug', original.slug);
      assert.ifError(upd.error);
    }
  };

  before(async () => {
    // Load the production browser bindings through Vite's transform pipeline,
    // pointed only at this isolated local stack. This exercises the exact
    // self-service / roster / patient-record functions the pages call.
    process.env.VITE_SUPABASE_URL = URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    appServer = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    appOnlineBooking = await appServer.ssrLoadModule('/src/lib/onlineBooking.ts');
    appClinicOperations = await appServer.ssrLoadModule('/src/lib/clinicOperations.ts');

    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    admin = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    reception = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    plain = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    // Snapshot BEFORE touching anything, so `after()` can restore exactly.
    const firstServiceRow = await snapshotState();
    assert.ok(firstServiceRow, `${SERVICE} must exist on the fixture stack`);

    // Pick a second configured service for the multi-service price line items
    // (the pair is added to this fixture doctor only when it is missing).
    const secondPick = await service.from('services')
      .select('slug, duration_minutes, buffer_minutes, price_egp')
      .eq('is_active', true)
      .not('duration_minutes', 'is', null)
      .not('buffer_minutes', 'is', null)
      .neq('slug', SERVICE)
      .limit(1)
      .maybeSingle();
    assert.ifError(secondPick.error);
    SECOND = secondPick.data?.slug ?? null;

    const resetWeekly = await service.from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(resetWeekly.error);

    // Sweep only auth users previously created by THIS suite (its own
    // namespace); the current run's e-mails are already unique.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^price-records-(admin|reception|plain)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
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
        user_id: created.data.user.id, display_name: `Price Records Test ${role}`, is_active: true, role,
      });
      assert.ifError(roster.error);
    };

    /** An authenticated user who is deliberately NOT on the staff roster. */
    const createPlainAccount = async (email) => {
      const created = await service.auth.admin.createUser({
        email, password: STAFF_PASSWORD, email_confirm: true,
      });
      assert.ifError(created.error);
      createdUserIds.push(created.data.user.id);
    };

    // Snapshot eligibility prices of the fixture doctor BEFORE edits so they
    // can be restored to their exact earlier values.
    const eligSnap = await service.from('doctor_services')
      .select('doctor_slug, service_slug, price_egp')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(eligSnap.error);

    await createStaffAccount(ADMIN_EMAIL, 'administrator');
    await createStaffAccount(RECEPTION_EMAIL, 'receptionist');
    await createPlainAccount(PLAIN_EMAIL);

    const { error: adminSignIn } = await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(adminSignIn);
    const { error: receptionSignIn } = await reception.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(receptionSignIn);

    // All app lib modules share one client instance; a staff session makes the
    // roster and patient-record bindings behave exactly like the signed-in
    // staff panel.
    appSupabase = await appServer.ssrLoadModule('/src/lib/supabase.ts');
    {
      const { error: appSignInError } = await appSupabase.supabase.auth.signInWithPassword({
        email: ADMIN_EMAIL, password: STAFF_PASSWORD,
      });
      assert.ifError(appSignInError);
    }

    // Fixture service values (explicit duration AND buffer, never assumed) and
    // explicit saved prices for booking; catalog edits later in the run prove
    // the snapshot immutability of the display seams.
    const serviceRows = [
      { slug: SERVICE, duration_minutes: 30, buffer_minutes: 10, price_egp: 150 },
    ];
    if (SECOND) serviceRows.push({ slug: SECOND, duration_minutes: 20, buffer_minutes: 10, price_egp: 275 });
    for (const row of serviceRows) {
      const upd = await service.from('services')
        .update({ duration_minutes: row.duration_minutes, buffer_minutes: row.buffer_minutes, price_egp: row.price_egp })
        .eq('slug', row.slug);
      assert.ifError(upd.error);
      const clear = await service.from('doctor_services')
        .update({ price_egp: null })
        .match({ doctor_slug: DOCTOR, service_slug: row.slug });
      assert.ifError(clear.error);
    }

    // Eligibility pairs for the fixture doctor (each row-added pair tracked).
    for (const row of serviceRows) {
      const pair = { doctor_slug: DOCTOR, service_slug: row.slug };
      const preExisting = (eligSnap.data ?? []).some(
        (e) => e.doctor_slug === pair.doctor_slug && e.service_slug === pair.service_slug,
      );
      const upsert = await service.from('doctor_services')
        .upsert(pair, { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' });
      assert.ifError(upsert.error);
      if (!preExisting) {
        createdEligibilityPairs.push(pair);
      }
    }

    // Publish weekly hours for the fixture doctor ONLY on weekdays missing a
    // row, so every booking window below is addressable; additions are
    // row-addressed and deleted in `after()`.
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
  });

  after(async () => {
    suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('appointments+tokens', () => cleanupOwnedAppointments());
      await track('patient records', () => cleanupOwnedPatientRecords());
      await track('weekly hours', () => restoreWeeklyHours());
      await track('eligibility', () => restoreEligibility());
      await track('services', () => restoreServices());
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
      console.error(`[appointment-price-records tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  test('saved service line items, amounts, and total flow through booking into every record seam', async () => {
    const day = addDays(cairoToday(), 21);
    const listing = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: SECOND ? [SERVICE, SECOND] : [SERVICE], p_day: day,
    });
    assert.ifError(listing.error);
    assert.equal(listing.data.ok, true);
    assert.ok(listing.data.slots.length >= 3, 'fixture must expose several future slots');

    // The quote is the only truth the booking surface shows; the same prices
    // come back lines+total.
    const quote = await anon.rpc('booking_price_quote', {
      p_doctor: DOCTOR, p_services: SECOND ? [SERVICE, SECOND] : [SERVICE],
    });
    assert.ifError(quote.error);
    assert.equal(quote.data.ok, true);
    const quoteItems = (quote.data.items ?? []).map((item) => Number(item.price_egp));
    const expectedItems = SECOND ? [150, 275] : [150];
    const expectedTotal = SECOND ? 425 : 150;
    assert.deepEqual(quoteItems, expectedItems);
    assert.equal(Number(quote.data.total_price_egp), expectedTotal);

    // Multi-service appointment A at the first slot.
    const aStart = listing.data.slots[0].start;
    const bookA = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: SECOND ? [SERVICE, SECOND] : [SERVICE],
      p_start: aStart,
      p_full_name: 'Price Records Patient',
      p_phone: FIXTURE_PHONE(1),
      p_email: `patient-${RUN_TAG}@example.test`,
      p_notes: null,
      p_total_price_egp: expectedTotal,
    });
    assert.ifError(bookA.error);
    assert.equal(bookA.data.ok, true);
    assert.equal(Number(bookA.data.total_price_egp), expectedTotal);
    bookedAppointments.push({ id: bookA.data.id, reference: bookA.data.booking_reference, start: aStart, items: expectedItems, total: expectedTotal, phone: FIXTURE_PHONE(1) });

    // Single-service appointment B on the SAME doctor's grid, never inside the
    // reserved 70-minute block (slot grid is 15 minutes).
    const blockSize = SECOND ? 30 + 10 + 20 + 10 : 30 + 10;
    const bStart = listing.data.slots
      .map((slot) => slot.start)
      .find((start) => new Date(start).getTime() >= new Date(aStart).getTime() + blockSize * 60_000);
    assert.ok(bStart, 'fixture grid must hold a later slot outside the first block');
    const bookB = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: bStart,
      p_full_name: 'Price Records Single',
      p_phone: FIXTURE_PHONE(2),
      p_email: `single-${RUN_TAG}@example.test`,
      p_notes: null,
      p_total_price_egp: 150,
    });
    assert.ifError(bookB.error);
    assert.equal(bookB.data.ok, true);
    bookedAppointments.push({ id: bookB.data.id, reference: bookB.data.booking_reference, start: bStart, items: [150], total: 150, phone: FIXTURE_PHONE(2) });

    // Simulate the webhook-delivered token exactly as the edge function does:
    // the RAW token is never stored in the database, only its SHA-256 hash.
    for (const appointment of bookedAppointments) {
      const token = tokenFor();
      const insTok = await service.from('appointment_access_tokens').insert({
        token_hash: hashOf(token), appointment_id: appointment.id,
      });
      assert.ifError(insTok.error);
      appointment.token = token;
    }

    // Patient self-service appointment view: saved line items + total.
    const view = await appOnlineBooking.selfServiceGet(bookedAppointments[0].token);
    assert.equal(view.ok, true);
    assert.equal(view.appointment.booking_reference, bookedAppointments[0].reference);
    const shownItems = (view.appointment.services ?? []).map((item) => Number(item.price_egp));
    assert.deepEqual(shownItems, expectedItems);
    assert.equal(Number(view.appointment.total_price_egp), expectedTotal);
    assert.ok(!('phone' in view.appointment) && !('notes' in view.appointment), 'the price view adds no contact/clinical data');
  });

  test('staff appointment detail (administrator and receptionist) shows the same saved amounts', async () => {
    const appointment = bookedAppointments[0];
    const rows = await appOnlineBooking.fetchStaffRoster({
      dateFrom: null, dateTo: null, allDates: true,
      doctor: '', status: 'all', query: appointment.reference, sort: 'newest',
    }, 0);
    assert.equal(rows.ok, true);
    const row = rows.rows.find((r) => r.id === appointment.id);
    assert.ok(row, 'the appointment appears in the staff roster by its readable Booking ID');
    assert.deepEqual((row.services ?? []).map((item) => Number(item.price_egp)), appointment.items, 'saved line items reach the staff detail');
    assert.equal(Number(row.total_price_egp), appointment.total, 'saved total reaches the staff detail');

    // The receptionist sees the identical saved amounts from the shared seam.
    const receptionRows = await reception.rpc('staff_appointment_roster', {
      p_all_dates: true, p_query: bookedAppointments[1].reference, p_limit: 100,
    });
    assert.ifError(receptionRows.error);
    assert.equal(receptionRows.data.ok, true);
    const receptionRow = receptionRows.data.rows.find((r) => r.id === bookedAppointments[1].id);
    assert.ok(receptionRow, 'the receptionist finds the single-service appointment');
    assert.deepEqual((receptionRow.services ?? []).map((item) => Number(item.price_egp)), [150]);
    assert.equal(Number(receptionRow.total_price_egp), 150);
  });

  test('patient visit history (staff record) shows saved amounts with no clinical data', async () => {
    const { getPatientProfile } = appClinicOperations;
    const record = await findPatientRecordByPhone(bookedAppointments[0].phone);
    assert.ok(record, 'the confirmed booking is linked to exactly one patient record');

    const profile = await getPatientProfile(record.id);
    assert.ok(profile.ok, 'the staff patient record loads through the binding');

    const appointment = (profile.value.appointments ?? []).find((a) => a.id === bookedAppointments[0].id);
    assert.ok(appointment, 'the visit appears in the patient history');
    assert.deepEqual(
      Object.keys(appointment).sort(),
      [
        'appointment_date', 'appointment_time', 'booking_reference', 'buffer_minutes',
        'created_at', 'doctor', 'doctor_name_ar', 'doctor_name_en', 'duration_minutes',
        'ends_at', 'id', 'service', 'services', 'starts_at', 'status', 'total_price_egp',
      ],
      'the history payload carried by the record gains only price fields — no clinical data',
    );
    assert.equal(Number(appointment.total_price_egp), bookedAppointments[0].total, 'the saved visit total reaches the history');
    assert.deepEqual(
      appointment.services.map((item) => Number(item.price_egp)),
      bookedAppointments[0].items,
      'saved per-service amounts reach the patient history',
    );
    assert.deepEqual(
      appointment.services.map((item) => Object.keys(item).sort()),
      bookedAppointments[0].items.map(() => ['buffer_minutes', 'duration_minutes', 'name_ar', 'name_en', 'position', 'price_egp', 'service']),
      'line items carry names and amounts only — no clinical fields',
    );
  });

  test('editing current catalog prices never rewrites the saved amounts in any view', async () => {
    // Change the live catalog: both the base price and the doctor override.
    const changeBase = await service.from('services').update({ price_egp: 999 }).eq('slug', SERVICE);
    assert.ifError(changeBase.error);
    if (SECOND) {
      const changeOverride = await service.from('doctor_services')
        .update({ price_egp: 777 })
        .match({ doctor_slug: DOCTOR, service_slug: SECOND });
      assert.ifError(changeOverride.error);
      const liveQuote = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE, SECOND] });
      assert.ifError(liveQuote.error);
      assert.equal(Number(liveQuote.data.total_price_egp), 999 + 777, "today's catalog really changed");
    } else {
      const liveQuote = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE] });
      assert.ifError(liveQuote.error);
      assert.equal(Number(liveQuote.data.total_price_egp), 999, "today's catalog really changed");
    }

    const appointment = bookedAppointments[0];

    // The self-service view still shows the SAVED booking-time amounts.
    const view = await appOnlineBooking.selfServiceGet(appointment.token);
    assert.equal(view.ok, true);
    assert.deepEqual((view.appointment.services ?? []).map((item) => Number(item.price_egp)), appointment.items, 'self-service keeps the saved line amounts');
    assert.equal(Number(view.appointment.total_price_egp), appointment.total, 'self-service keeps the saved total');

    // The staff appointment detail still shows the SAVED amounts.
    const rows = await appOnlineBooking.fetchStaffRoster({
      dateFrom: null, dateTo: null, allDates: true,
      doctor: '', status: 'all', query: appointment.reference, sort: 'newest',
    }, 0);
    assert.equal(rows.ok, true);
    const row = rows.rows.find((r) => r.id === appointment.id);
    assert.ok(row, 'the appointment still appears in the staff roster');
    assert.deepEqual((row.services ?? []).map((item) => Number(item.price_egp)), appointment.items, 'staff detail keeps the saved line amounts');
    assert.equal(Number(row.total_price_egp), appointment.total, 'staff detail keeps the saved total');

    // The patient visit history still shows the SAVED amounts.
    const record = await findPatientRecordByPhone(appointment.phone);
    assert.ok(record, 'the patient record is still reachable for the history check');
    const profile = await appClinicOperations.getPatientProfile(record.id);
    assert.ok(profile.ok);
    const historyRow = (profile.value.appointments ?? []).find((a) => a.id === appointment.id);
    assert.ok(historyRow, 'the visit still appears in the patient history');
    assert.deepEqual(
      (historyRow.services ?? []).map((item) => Number(item.price_egp)),
      appointment.items,
      'visit history keeps the saved line amounts after the catalog edit',
    );
    assert.equal(Number(historyRow.total_price_egp), appointment.total, 'visit history keeps the saved total');
  });

  test('legacy unpriced appointments show an explicit unavailable amount in all three views', async () => {
    // A pre-#47 single-service appointment: direct fixture insert WITHOUT any
    // `appointment_services` snapshot row, linked to a direct patient record.
    const legacyDate = addDays(cairoToday(), 24);
    const legacyRecord = await service.from('patient_records')
      .insert({ full_name: 'Legacy Priceless Patient', phone: FIXTURE_PHONE(9), email: `legacy-${RUN_TAG}@example.test` })
      .select('id')
      .single();
    assert.ifError(legacyRecord.error);
    legacyPatientRecordId = legacyRecord.data.id;
    const legacyInsert = await service.from('appointments')
      .insert({
        full_name: 'Legacy Priceless Patient',
        phone: FIXTURE_PHONE(9),
        email: `legacy-${RUN_TAG}@example.test`,
        service: SERVICE,
        doctor: DOCTOR,
        appointment_date: legacyDate,
        appointment_time: '09:15 PM',
        status: 'confirmed',
        starts_at: `${legacyDate}T18:15:00Z`,
        duration_minutes: 30,
        buffer_minutes: 10,
        patient_record_id: legacyPatientRecordId,
      })
      .select('id, booking_reference')
      .single();
    assert.ifError(legacyInsert.error);
    legacyAppointment = legacyInsert.data;

    // The patient token link resolves the visit, and every amount is null —
    // the explicit unpriced state (never a guessed from today's 999/777).
    const token = tokenFor();
    const insTok = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token), appointment_id: legacyAppointment.id,
    });
    assert.ifError(insTok.error);
    const view = await appOnlineBooking.selfServiceGet(token);
    assert.equal(view.ok, true);
    assert.ok(view.appointment.services?.length === 1, 'the legacy fallback lists the single service');
    assert.equal(view.appointment.services[0].price_egp ?? null, null, 'self-service legacy line amount is null');
    assert.equal(view.appointment.total_price_egp ?? null, null, 'self-service legacy total is null');

    // Staff appointment detail: the fallback row keeps the unpriced state.
    const rows = await appOnlineBooking.fetchStaffRoster({
      dateFrom: null, dateTo: null, allDates: true,
      doctor: '', status: 'all', query: legacyAppointment.booking_reference, sort: 'newest',
    }, 0);
    assert.equal(rows.ok, true);
    const legacyRow = rows.rows.find((r) => r.id === legacyAppointment.id);
    assert.ok(legacyRow, 'the legacy appointment appears in the staff roster');
    assert.equal(legacyRow.services?.[0]?.price_egp ?? null, null, 'staff legacy line amount is null');
    assert.equal(legacyRow.total_price_egp ?? null, null, 'staff legacy total is null');

    // Patient visit history: same explicit unpriced state.
    const profile = await appClinicOperations.getPatientProfile(legacyPatientRecordId);
    assert.ok(profile.ok);
    const legacyHistory = (profile.value.appointments ?? []).find((a) => a.id === legacyAppointment.id);
    assert.ok(legacyHistory, 'the unpriced visit appears in the patient history');
    assert.equal((legacyHistory.services ?? [])[0]?.price_egp ?? null, null, 'history legacy line amount is null');
    assert.equal(legacyHistory.total_price_egp ?? null, null, 'history legacy total is null');
  });

  test('the token boundary is intact: a booking reference alone still commands no read', async () => {
    const appointment = bookedAppointments[0];
    // The self-service RPC refuses a readable booking reference and the
    // appointment UUID as a token: neither opens any visit history.
    for (const forged of [appointment.reference, appointment.reference.toLowerCase(), appointment.id]) {
      const denied = await anon.rpc('self_service_get', { p_token: forged });
      assert.ok(denied.error || denied.data.ok === false, `forged self-service token '${forged.slice(0, 8)}…' is refused`);
      if (!denied.error) assert.ok(!denied.data.appointment, 'no appointment data is handed out');
    }
    // History is a staff seam: anonymous and non-staff callers get nothing.
    const anonHistory = await anon.rpc('get_patient_profile', { p_patient_id: legacyPatientRecordId });
    assert.ok(anonHistory.error || anonHistory.data.ok === false, 'anonymous callers cannot read patient history');
    if (!anonHistory.error) assert.equal(anonHistory.data.code, 'forbidden');
    const { error: plainSignIn } = await plain.auth.signInWithPassword({ email: PLAIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(plainSignIn);
    const plainHistory = await plain.rpc('get_patient_profile', { p_patient_id: legacyPatientRecordId });
    assert.ok(plainHistory.error || plainHistory.data.ok === false, 'non-staff callers cannot read patient history');
    if (!plainHistory.error) assert.equal(plainHistory.data.code, 'forbidden');
  });
});

if (!tested) {
  // MISSING ENVIRONMENT MUST FAIL, not skip: a skipped suite could be mistaken
  // for a passing one, and the issue forbids coverage that "passes" via an
  // unconfigured database. Only an isolated local/test stack (`supabase
  // start`, Docker) is supported; a hosted URL is refused above. Never point
  // the variables below at a production project.
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated local Supabase stack (`supabase start`, Docker) plus '
      + 'SUPABASE_TEST_URL (e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack print '
      + 'service_role), SUPABASE_TEST_ANON_KEY (that stack anon key).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set. Nothing connected anywhere.',
      );
    },
  );
}
