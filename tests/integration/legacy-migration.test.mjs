// Integration tests for the issue #2 legacy migration contract, exercised at
// the Supabase API boundary against an isolated stack. The migration logic
// under test is `migrate_legacy_appointments()` — the exact RPC the migration
// runs on deploy (service_role-only execution):
//
//   1. Recognized legacy doctor/service display names are mapped to catalog
//      slugs and anchored on the reservation timeline — only when BOTH duration
//      and buffer are explicitly configured (never an assumed zero).
//   2. A legacy row for a known doctor whose time cannot be parsed, or whose
//      service lacks duration/buffer configuration, deterministically closes
//      that doctor's Cairo day instead of risking a double-booking.
//   3. Unrecognized legacy appointments are never deleted, never renamed, and
//      never silently drop out of the staff view; they are flagged via
//      needs_reconciliation for reconciliation.
//   4. Only authorized service-role context may run the migration; anon and
//      authenticated (staff or not) users are denied.
//   5. Re-runs are idempotent.
//
// STATE-PRESERVATION CONTRACT: this suite leaves the target project as it
// found it (see the same contract in booking.test.mjs):
//   * The exact prior service duration/buffer, doctor_services eligibility,
//     doctor_weekly_hours, and schedule_exceptions rows for the fixture
//     doctor are snapshotted before any mutation and restored in `after()`,
//     even when tests fail.
//   * Cleanup is row-addressed: appointments/tokens only via this run's
//     UNIQUE phone prefix; exceptions only at Cairo dates this suite's
//     fixtures sit on, and only rows created by this suite; only auth users
//     created by THIS process are deleted.
//   * Residual limitation: after an abrupt process crash mid-suite,
//     restoration cannot complete; fixture values are made obviously unique
//     (per-run phone prefix / e-mail run tag) so an operator can find them,
//     but they are not self-healing.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL            - e.g. http://127.0.0.1:54321 from `supabase start`
//   SUPABASE_TEST_SERVICE_KEY    - that stack's service key (print service_role)
//   SUPABASE_TEST_ANON_KEY       - that stack's anon key
//
// If the test environment is not configured, every test is skipped with a
// clear prerequisite message; skipped is not reported as a pass and nothing
// ever touches a production project.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;

const tested = Boolean(URL && SERVICE_KEY && ANON_KEY);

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

// Cairo wall-clock (HH:MM) of an ISO instant.
const cairoTime = (isoInstant) => {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(isoInstant)).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute}`;
};

// Cairo date (YYYY-MM-DD) of an ISO instant (DST-safe).
const cairoDate = (isoInstant) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(isoInstant));

const timeOf = (label) => {
  const [h, m] = label.split(':').map(Number);
  return h * 60 + m;
};

const describeHelper = tested ? describe : describe.skip;

describeHelper('legacy appointment migration (issue #2) against isolated Supabase', () => {
  let service;
  let anon;
  let staff;
  let plain;

  const DOCTOR = 'dr-mariam-ahmed';
  const SERVICE = 'teeth-cleaning';
  const STAFF_PASSWORD = 'legacy-staff-password-1';

  // Per-run unique identifiers: no collisions with pre-existing
  // appointments/accounts, and leftovers after a crash are findable.
  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Prefix must stay ≤ 12 digits: FIXTURE_PHONE appends a 3-digit suffix and
  // stored phones validate to 10-15 digits in total (contact validation).
  const PHONE_PREFIX =
    `+2010${String(Date.now() % 1_000_000).padStart(6, '0')}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
  /** Fixture phone for a given integer suffix (all digits). */
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(3, '0')}`;
  const STAFF_EMAIL = `legacy-staff-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `legacy-plain-${RUN_TAG}@clinic-test.local`;

  // Exact pre-suite state of everything this suite may mutate.
  let snapshot = null;
  /** Cairo dates this suite's fixture (and migration-written) rows sit on. */
  const suiteFixtureDates = new Set();
  const fixtureDay = (offset) => {
    const d = addDays(cairoToday(), offset);
    suiteFixtureDates.add(d);
    return d;
  };
  // Auth users created by THIS process run (deleted by id in after()).
  const createdUserIds = [];
  let suiteErrors = [];

  /** Creates the dedicated staff user + roster row and signs in. */
  const ensureStaffReady = async () => {
    const created = await service.auth.admin.createUser({
      email: STAFF_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: 'Legacy Test Employee', is_active: true,
      role: 'administrator',
    });
    assert.ifError(roster.error);
    const { error: signInErr } = await staff.auth
      .signInWithPassword({ email: STAFF_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);
  };

  const snapshotState = async () => {
    const [svc, elig, weekly, exc] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').eq('slug', SERVICE).maybeSingle(),
      service.from('doctor_services').select('*').eq('doctor_slug', DOCTOR),
      service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
      service.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
    ]);
    assert.ifError(svc.error);
    assert.ifError(elig.error);
    assert.ifError(weekly.error);
    assert.ifError(exc.error);
    return {
      serviceRow: svc.data,
      eligibility: elig.data ?? [],
      weeklyHours: weekly.data ?? [],
      exceptions: exc.data ?? [],
    };
  };

  /**
   * Fixture-scoped cleanup + restoration. Touches only:
   *   - this suite's appointments (per-run phone prefix) and their tokens,
   *   - schedule exceptions at this suite's fixture dates created by this
   *     suite (snapshot rows keep their ids and are never deleted),
   *   - weekly hours / eligibility created by this suite for the fixture
   *     doctor (pre-existing snapshot rows restored),
   *   - the exact prior service duration/buffer values.
   * Never deletes a whole table, a doctor's whole configuration, or all
   * reconciliation exceptions.
   */
  const cleanupFixtures = async () => {
    // 1. Appointments + tokens owned by this run's phone prefix.
    const { data: owned, error: ownedErr } = await service
      .from('appointments')
      .select('id')
      .like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(ownedErr);
    const ids = (owned ?? []).map((r) => r.id);
    if (ids.length > 0) {
      const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      assert.ifError(tok.error);
    }
    if (ids.length > 0) {
      const appt = await service.from('appointments').delete().in('id', ids);
      assert.ifError(appt.error);
    }

    // 2. Exceptions: only at this suite's fixture dates, only suite-created rows.
    if (suiteFixtureDates.size > 0) {
      const keep = new Set((snapshot?.exceptions ?? []).map((r) => r.id));
      const { data: current, error: curErr } = await service
        .from('schedule_exceptions')
        .select('id')
        .eq('doctor_slug', DOCTOR)
        .in('exception_date', [...suiteFixtureDates]);
      assert.ifError(curErr);
      const removeIds = (current ?? []).map((r) => r.id).filter((id) => !keep.has(id));
      if (removeIds.length > 0) {
        const del = await service.from('schedule_exceptions').delete().in('id', removeIds);
        assert.ifError(del.error);
      }
      const existing = new Set((current ?? []).map((r) => r.id));
      const missing = (snapshot?.exceptions ?? []).filter(
        (r) => suiteFixtureDates.has(r.exception_date) && !existing.has(r.id),
      );
      if (missing.length > 0) {
        const ins = await service.from('schedule_exceptions').insert(
          missing.map(({ id, ...rest }) => rest),
        );
        assert.ifError(ins.error);
      }
    }

    // 3. Weekly hours: remove suite-created rows only, restore the snapshot.
    const keepHours = new Set((snapshot?.weeklyHours ?? []).map((r) => r.id));
    const { data: currentHours, error: hoursErr } = await service
      .from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(hoursErr);
    const removeHourIds = (currentHours ?? []).map((r) => r.id).filter((id) => !keepHours.has(id));
    if (removeHourIds.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', removeHourIds);
      assert.ifError(del.error);
    }
    const existingHours = new Set((currentHours ?? []).map((r) => r.id));
    const missingHours = (snapshot?.weeklyHours ?? []).filter((r) => !existingHours.has(r.id));
    if (missingHours.length > 0) {
      const ins = await service.from('doctor_weekly_hours').insert(
        missingHours.map(({ id, ...rest }) => rest),
      );
      assert.ifError(ins.error);
    }

    // 4. Eligibility: remove suite-created pairs only (rows carry no mutable data).
    const priorPairs = new Set(
      (snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`),
    );
    const { data: currentPairs, error: pairsErr } = await service
      .from('doctor_services')
      .select('doctor_slug, service_slug')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(pairsErr);
    const removePairs = (currentPairs ?? []).filter((r) => !priorPairs.has(`${r.doctor_slug}|${r.service_slug}`));
    for (const pair of removePairs) {
      const del = await service
        .from('doctor_services')
        .delete()
        .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
      assert.ifError(del.error);
    }

    // 5. Service configuration: exact prior values (even null).
    if (snapshot?.serviceRow) {
      const restore = await service
        .from('services')
        .update({
          duration_minutes: snapshot.serviceRow.duration_minutes,
          buffer_minutes: snapshot.serviceRow.buffer_minutes,
          price_egp: snapshot.serviceRow.price_egp,
        })
        .eq('slug', SERVICE);
      assert.ifError(restore.error);
      // Restore to snapshot values only after any mid-suite null-buffer
      // mutation; other tests needing 30/10 read it explicitly via
      // `seedCatalogDefaults`.
    }
  };

  /** Fixture values for the suite's configured duration+buffer tests. The
   *  effective price is set too: the pricing migration refuses unpriced
   *  bookings and legacy-anchored appointments must be bookable. */
  const seedCatalogDefaults = async () => {
    const upd = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 50 }).eq('slug', SERVICE);
    assert.ifError(upd.error);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
  };

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY);
    staff = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    plain = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    // Snapshot BEFORE touching anything, so `after()` can restore exactly.
    snapshot = await snapshotState();
    await seedCatalogDefaults();

    // Weekly hours so the anchored day behaves like a published schedule
    // (06:00 -> 23:59 every weekday, on-grid). A pre-existing identical
    // window only makes the insert fail with a warning; the pre-existing
    // windows keep the schedule published, and the snapshot is restored
    // in `after()`.
    const rows = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    }));
    const ins = await service.from('doctor_weekly_hours').insert(rows);
    if (ins.error) {
      console.warn(
        `[legacy tests] fixture weekly-hours insert skipped (${ins.error.message}); ` +
        'pre-existing windows keep the schedule published.',
      );
    }

    // Sweep only auth users previously created by THIS suite (its own
    // namespace); the current run's e-mails are already unique.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^legacy-(staff|plain)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    // Dedicated staff user + roster row: staff-facing assertions are always
    // executed, never silently skipped.
    await ensureStaffReady();

    // Dedicated non-staff authenticated user: same role, no roster row.
    const plainCreated = await service.auth.admin.createUser({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(plainCreated.error);
    createdUserIds.push(plainCreated.data.user.id);
    const { error: plainSignIn } = await plain.auth
      .signInWithPassword({ email: PLAIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(plainSignIn);
  });

  after(async () => {
    if (!service) return;
    suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    await track('fixtures', () => cleanupFixtures());
    for (const id of createdUserIds) {
      await track(`auth user ${id}`, () => service.auth.admin.deleteUser(id));
    }
    if (suiteErrors.length > 0) {
      console.error(`[legacy tests] restoration problems (fixture values ${PHONE_PREFIX} / ${RUN_TAG}):`,
        suiteErrors);
    }
  });

  test('only service role may run the migration; anon and authenticated users are denied', async () => {
    // Fixture setup runs through service role (this is how the migration is
    // invoked on deploy) — a direct call must work without error.
    const run = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run.error);

    const anonDenial = await anon.rpc('migrate_legacy_appointments');
    assert.ok(anonDenial.error, 'anonymous invocation is denied (execute not granted)');
    assert.match(anonDenial.error?.message ?? '', /permission denied|not granted|schema cache/i,
      'denial must be an authorization failure, not a silent success');

    // An authenticated user who is not on the staff roster is denied as well.
    const plainDenial = await plain.rpc('migrate_legacy_appointments');
    assert.ok(plainDenial.error, 'authenticated (non-roster) invocation is denied');
    assert.match(plainDenial.error?.message ?? '', /permission denied|not granted|schema cache/i,
      'denial must be an authorization failure, not a silent success');

    // Even a staff-roster member is denied: bulk migration is an operator
    // (service_role) operation, never an in-app capability.
    const staffDenial = await staff.rpc('migrate_legacy_appointments');
    assert.ok(staffDenial.error, 'staff invocation is denied');
    assert.match(staffDenial.error?.message ?? '', /permission denied|not granted|schema cache/i,
      'denial must be an authorization failure, not a silent success');
  });

  test('legacy display names map safely; anchored row consumes real capacity', async () => {
    const day = fixtureDay(3);
    const ins = await service.from('appointments').insert({
      full_name: 'Legacy Maria', phone: FIXTURE_PHONE(1),
      // Pre-migration "display name" spellings from the old enquiry flow.
      doctor: 'Dr. Sarah Mitchell',
      service: 'Teeth Cleaning',
      appointment_date: day,
      appointment_time: '15:30',
      status: 'confirmed',
    }).select('id');
    assert.ifError(ins.error);
    assert.ok(ins.data?.length === 1, 'legacy row inserted and row returned');
    const legacyId = ins.data[0].id;

    const run = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run.error);

    const { data: rows, error } = await service.from('appointments').select('*').eq('id', legacyId);
    assert.ifError(error);
    const a = rows[0];
    assert.equal(a.doctor, DOCTOR, 'recognized legacy doctor name mapped to the catalog slug');
    assert.equal(a.service, SERVICE, 'recognized legacy service name mapped to the catalog slug');
    assert.ok(a.starts_at, 'legacy wall-clock row anchored on the reservation timeline');
    assert.equal(cairoDate(a.starts_at), day, 'anchor is on the legacy Cairo date');
    assert.equal(cairoTime(a.starts_at), '15:30', 'anchor preserves the Cairo wall-clock time');
    assert.equal(a.duration_minutes, 30, 'anchor uses the explicitly configured duration');
    assert.equal(a.buffer_minutes, 10, 'anchor uses the explicitly configured buffer');
    assert.equal(a.needs_reconciliation, false, 'successful anchor clears the reconciliation marker');
    assert.equal(a.appointment_time, '03:30 PM', 'legacy display column kept consistent');
    // The ends_at trigger fires on the migration's own updates too.
    assert.ok(a.ends_at, 'anchored legacy row gets a trigger-computed ends_at');
    assert.equal(
      new Date(a.ends_at).getTime(),
      new Date(new Date(a.starts_at).getTime() + 40 * 60_000).getTime(),
      'legacy anchors adhere to the same ends_at = start + duration + buffer rule',
    );


    // The anchored legacy row blocks the same way a fresh booking would.
    const clash = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: a.starts_at,
      p_full_name: 'Too Late', p_phone: FIXTURE_PHONE(2), p_email: null, p_notes: null,
    });
    assert.ifError(clash.error);
    assert.equal(clash.data.ok, false);
    assert.equal(clash.data.code, 'conflict', 'anchored legacy row wins the slot online');

    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.equal(listing.ok, true);
    for (const slot of listing.slots) {
      const minutes = timeOf(slot.label);
      const start = minutes;
      const end = minutes + 40; // duration + buffer
      // The legacy visit is anchored at 15:30 Cairo (15*60+30), and occupies
      // the 40-minute interval [15:30, 16:10) once buffer is added.
      const busyStart = 15 * 60 + 30;
      const busyEnd = busyStart + 40;
      assert.ok(
        end <= busyStart || start >= busyEnd,
        `slot ${slot.label} must not overlap the anchored legacy visit`,
      );
    }
  });

  test('explicit NULL buffer: migration refuses to anchor and closes the day', async () => {
    const day = fixtureDay(5);
    // Track the date so the suite-owned closure row is removable, irrespective
    // of which reconciliation reason the migration wrote.
    try {
      // Duration configured, buffer deliberately left unset (issue #2: no
      // default buffer may ever be assumed).
      const clear = await service.from('services').update({ buffer_minutes: null }).eq('slug', SERVICE);
      assert.ifError(clear.error);

      const ins = await service.from('appointments').insert({
        full_name: 'Legacy No Buffer', phone: FIXTURE_PHONE(7),
        doctor: DOCTOR, service: SERVICE,
        appointment_date: day,
        appointment_time: '15:30', // parseable; the missing buffer is the blocker
        status: 'confirmed',
      }).select('id');
      assert.ifError(ins.error);
      assert.ok(ins.data?.length === 1, 'legacy row inserted and row returned');
      const id = ins.data[0].id;

      const run = await service.rpc('migrate_legacy_appointments');
      assert.ifError(run.error);

      const { data: kept } = await service.from('appointments')
        .select('starts_at, duration_minutes, buffer_minutes, appointment_time, needs_reconciliation').eq('id', id);
      assert.equal(kept.length, 1);
      assert.equal(kept[0].starts_at, null, 'NULL-buffer legacy visit is NOT anchored with an assumed zero');
      assert.equal(kept[0].duration_minutes, 30,
        'known service duration is preserved on the unanchored flagged row');
      assert.equal(kept[0].buffer_minutes, null, 'no default buffer is invented on the row');
      assert.equal(kept[0].appointment_time, '15:30',
        'legacy display time is untouched while the row stays unanchored');
      assert.equal(kept[0].needs_reconciliation, true,
        'unconfigured-buffer row is persistently flagged for staff reconciliation');

      const { data: listing } = await anon.rpc('available_slots', {
        p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
      });
      // Validating everything explicitly configured (duration AND buffer)
      // comes first in available_slots, so with buffer NULL the listing's
      // deterministic answer is no_duration regardless of the day's closure.
      assert.equal(listing.ok, false, 'online availability is refused while reconciliation is pending');
      assert.equal(listing.code, 'no_duration',
        'an unconfigured-buffer service is never bookable online');
      assert.equal(listing.slots.length, 0);

      const forced = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: `${day}T10:00:00Z`,
        p_full_name: 'Bypass Attempt', p_phone: FIXTURE_PHONE(8), p_email: null, p_notes: null,
      });
      assert.ifError(forced.error);
      assert.equal(forced.data.ok, false);
      assert.equal(forced.data.code, 'no_duration',
        'a crafted start cannot bypass the unconfigured-buffer refusal');

      // The DAY-CLOSED guarantee is asserted independently of the RPC codes:
      // schedule_exceptions must hold a full-day closure for this doctor/date,
      // so no online booking can occur while reconciliation is pending.
      const { data: exRows } = await service.from('schedule_exceptions')
        .select('*').eq('doctor_slug', DOCTOR).eq('exception_date', day);
      assert.equal(exRows.length, 1, 'exactly one closure exception for the day');
      assert.equal(exRows[0].kind, 'closed', "the doctor's Cairo day is deterministically closed");
      assert.equal(exRows[0].starts_at_local, null, 'a closed day has no partial window');
      assert.match(exRows[0].reason_en, /Reconciliation required/);
    } finally {
      // Mid-suite tests still expect 30/10; the snapshot (exact prior
      // values) is restored in `after()`.
      const restore = await service.from('services')
        .update({ duration_minutes: 30, buffer_minutes: 10 }).eq('slug', SERVICE);
      assert.ifError(restore.error);
    }
  });

  test('unparseable legacy time for a known doctor deterministically closes that day', async () => {
    const day = fixtureDay(4);
    const ins = await service.from('appointments').insert({
      full_name: 'Legacy Fuzzy', phone: FIXTURE_PHONE(3),
      doctor: DOCTOR, service: SERVICE,
      appointment_date: day,
      appointment_time: 'sometime after lunch', // deliberately unparseable
      status: 'confirmed',
    });
    assert.ifError(ins.error);

    const run = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run.error);

    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.equal(listing.ok, false);
    assert.equal(listing.code, 'closed', 'reconcile-pending day is closed for online booking');
    assert.equal(listing.slots.length, 0);

    const forced = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: `${day}T10:00:00Z`,
      p_full_name: 'Bypass Attempt', p_phone: FIXTURE_PHONE(4), p_email: null, p_notes: null,
    });
    assert.ifError(forced.error);
    assert.equal(forced.data.ok, false);
    assert.equal(forced.data.code, 'closed', 'the closed day cannot be bypassed with a crafted start');

    const { data: exRows } = await service.from('schedule_exceptions')
      .select('*').eq('doctor_slug', DOCTOR).eq('exception_date', day);
    assert.equal(exRows.length, 1, 'exactly one closure exception for the day');
    assert.equal(exRows[0].kind, 'closed');
    assert.match(exRows[0].reason_en, /Reconciliation required/);

    // The legacy row itself is retained, unanchored, and flagged.
    const { data: kept } = await service.from('appointments')
      .select('*').eq('phone', FIXTURE_PHONE(3));
    assert.equal(kept.length, 1);
    assert.equal(kept[0].starts_at, null);
    assert.equal(kept[0].duration_minutes, 30,
      'known duration is preserved even when the time itself cannot be parsed');
    assert.equal(kept[0].needs_reconciliation, true,
      'unparseable-time row is persistently flagged for staff reconciliation');
  });

  test('unrecognized legacy appointments are never deleted or hidden from staff', async () => {
    fixtureDay(6);
    const ins = await service.from('appointments').insert({
      full_name: 'Legacy Stranger', phone: FIXTURE_PHONE(5),
      doctor: 'Dr. Unknown Legacy Person',
      service: 'Legacy Unknown Service',
      appointment_date: addDays(cairoToday(), 6),
      appointment_time: '11:00',
      status: 'confirmed',
    }).select('id');
    assert.ifError(ins.error);
    assert.ok(ins.data?.length === 1, 'legacy row inserted and row returned');
    const id = ins.data[0].id;

    const run = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run.error);

    const { data: kept } = await service.from('appointments').select('*').eq('id', id);
    assert.equal(kept.length, 1, 'unrecognized legacy row is retained');
    assert.equal(kept[0].doctor, 'Dr. Unknown Legacy Person', 'unmapped doctor name never rewritten');
    assert.equal(kept[0].service, 'Legacy Unknown Service', 'unmapped service name never rewritten');
    assert.equal(kept[0].starts_at, null, 'unmapped row cannot be anchored safely');
    assert.equal(kept[0].needs_reconciliation, true,
      'unrecognized legacy row is persistently flagged for staff reconciliation');

    // Staff (RLS panel view) sees the raw row — verified unconditionally via
    // the dedicated staff account created in `before`.
    const { data: visible, error: readErr } = await staff
      .from('appointments').select('id, doctor, starts_at, needs_reconciliation').eq('id', id);
    assert.ifError(readErr, 'staff read must succeed, not be skipped');
    assert.ok(visible.length === 1 && visible[0].doctor === 'Dr. Unknown Legacy Person',
      'unrecognized legacy row remains visible in the staff panel view with its flag');

    // Anonymous visitors still cannot read or manage it (issue #2).
    const { data: leaked, error: leakErr } = await anon.from('appointments').select('*').eq('id', id);
    assert.ok(leakErr || leaked.length === 0, 'anonymous read of legacy patient rows stays denied');
  });

  test('migration re-runs are idempotent', async () => {
    const run1 = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run1.error);
    const run2 = await service.rpc('migrate_legacy_appointments');
    assert.ifError(run2.error);

    // No duplicated reconciliation exceptions for the doctor/day pairs.
    const { data: exRows, error } = await service.from('schedule_exceptions')
      .select('doctor_slug, exception_date, starts_at_local')
      .in('exception_date', [...suiteFixtureDates]);
    assert.ifError(error);
    const seen = new Set(exRows.map((r) => `${r.doctor_slug}|${r.exception_date}`));
    assert.equal(seen.size, exRows.length, 'no duplicate closure exceptions created by reruns');

    // Anchored fixture keeps exactly one row and keeps its anchor.
    const { data: anchored } = await service.from('appointments')
      .select('starts_at, ends_at, appointment_time, duration_minutes, buffer_minutes, needs_reconciliation')
      .like('phone', FIXTURE_PHONE(1));
    assert.equal(anchored.length, 1);
    assert.equal(cairoTime(anchored[0].starts_at), '15:30');
    assert.equal(anchored[0].buffer_minutes, 10, 'reruns never overwrite the explicitly configured buffer');
    assert.equal(anchored[0].needs_reconciliation, false, 'reruns keep the marker cleared after a successful anchor');
    assert.equal(
      new Date(anchored[0].ends_at).getTime(),
      new Date(new Date(anchored[0].starts_at).getTime() + 40 * 60_000).getTime(),
      'reruns leave ends_at correct and stable',
    );
    assert.equal(anchored[0].appointment_time, '03:30 PM',
      'reruns keep the canonical Cairo wall-clock display consistent with the anchor');

  });

  test('staff roster RLS: own row readable, others and inactive accounts gain nothing', async () => {
    // Active staff member reads ONLY their own roster row (non-recursive
    // least-privilege policy; the staff panel needs nothing more).
    const { data: ownRows, error: ownErr } = await staff.from('staff_members').select('user_id, display_name, is_active');
    assert.ifError(ownErr);
    assert.equal(ownRows.length, 1, 'staff sees exactly their own roster row, not the whole roster');
    assert.equal(ownRows[0].display_name, 'Legacy Test Employee');
    assert.equal(ownRows[0].is_active, true);
    const staffUserId = ownRows[0].user_id;

    // Non-staff authenticated account reads no roster rows at all.
    const { data: noRows, error: noRowsErr } = await plain.from('staff_members').select('*');
    assert.ifError(noRowsErr);
    assert.equal(noRows.length, 0, 'non-staff account cannot enumerate the roster');

    // Register the same account as INACTIVE staff: it still gains nothing.
    const { data: plainUser } = await plain.auth.getUser();
    assert.ok(plainUser?.user?.id);
    const deact = await service.from('staff_members').insert({
      user_id: plainUser.user.id, display_name: 'Deactivated Employee', is_active: false,
      role: 'receptionist',
    });
    assert.ifError(deact.error);
    try {
      const { error: apptErr, data: apptData } = await plain.from('appointments').select('*');
      assert.ok(apptErr || apptData.length === 0, 'inactive roster row grants no appointment access');

      // RLS-silenced UPDATEs return no error with ZERO affected rows — the
      // assertion must check the actual effect: nothing returned, and the
      // fixture hours remain exactly 23:59 (read back by start, not by end).
      const attempted = await plain
        .from('doctor_weekly_hours')
        .update({ ends_at_local: '12:00:00' })
        .eq('doctor_slug', DOCTOR)
        .eq('starts_at_local', '06:00:00')
        .eq('ends_at_local', '23:59:00')
        .select('id');
      assert.ifError(attempted.error);
      assert.ok(
        !attempted.error && (attempted.data ?? []).length === 0,
        'inactive roster row updates zero schedule rows',
      );
      const { data: untouched, error: verifyErr } = await service
        .from('doctor_weekly_hours')
        .select('ends_at_local')
        .eq('doctor_slug', DOCTOR)
        .eq('starts_at_local', '06:00:00');
      assert.ifError(verifyErr);
      assert.ok(untouched.length >= 1, 'fixture schedule rows exist for verification');
      assert.ok(
        untouched.every((r) => r.ends_at_local === '23:59:00'),
        'the unauthorized edit had no actual effect on the schedule',
      );

      // An inactive account can see only its own row, never another user's.
      const { data: inactiveOwn, error: inactiveOwnErr } = await plain.from('staff_members').select('user_id, display_name, is_active');
      assert.ifError(inactiveOwnErr);
      assert.ok(
        inactiveOwn.every((r) => r.user_id === plainUser.user.id),
        'inactive account cannot read another staff row',
      );
      assert.ok(!inactiveOwn.some((r) => r.user_id === staffUserId),
        'inactive account cannot read the active staff row');
    } finally {
      const rm = await service.from('staff_members').delete().eq('user_id', plainUser.user.id);
      assert.ifError(rm.error);
    }
  });
});

if (!tested) {
  // MISSING ENVIRONMENT MUST FAIL, not skip: a skipped suite could be mistaken
  // for a passing one, and issue #3 forbids coverage that "passes" via an
  // unconfigured database. With Docker unavailable the suite is simply
  // UNAVAILABLE — the command must exit non-zero so this is unmistakable.
  // Never point the variables below at a production project: only an isolated
  // local/test stack (`supabase start`, Docker) is supported.
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated local Supabase stack (`supabase start`, Docker) plus '
      + 'SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_KEY, SUPABASE_TEST_ANON_KEY (that stack\'s keys only '
      + '— never production).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set (requires an isolated Supabase stack; Docker daemon '
          + 'appears unavailable in this run). Nothing connected anywhere.',
      );
    },
  );
}
