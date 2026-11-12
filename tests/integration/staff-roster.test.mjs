// Integration tests for issue #28: the shared staff appointment roster.
//
//   * One database/RPC seam (`staff_appointment_roster`) that filters and
//     pages server-side: the default date window is "today" in Africa/Cairo,
//     a date range / doctor / status filter all combine with one live
//     partial search over the readable Booking ID (issue #26), the readable
//     Patient ID (issue #25), patient name, phone, and e-mail.
//   * Bounded pagination with a stable filtered total (never the full
//     history shipped to the browser), plus date/time ordering in both
//     directions.
//   * Phone search normalizes punctuation and the Egyptian country prefix
//     (+20 <-> 0) and matches partial digit sequences, including middle
//     digits.
//   * Both staff roles (receptionist and administrator) share the roster;
//     anonymous callers cannot use the seam and appointment RLS has not
//     grown broader.
//
// They exercise the public API boundary (anon role), the staff panel APIs
// (authenticated employees), and the exact application binding the pages use
// (src/lib/onlineBooking.ts -> fetchStaffRoster), against an isolated
// Supabase stack.
//
// STATE-PRESERVATION CONTRACT (identical in spirit to the sibling suites):
// the suite snapshots everything it may touch (fixture service rows,
// eligibility, weekly hours) and restores it in `after()`, row-addressed;
// appointments and patient records are scoped to this run's UNIQUE phone
// prefix; auth users live under the per-run clinic-test.local namespace and
// only accounts this process created are deleted.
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

const BOOKING_REFERENCE = /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;

// Skipped run means the suite's fixtures never execute; the missing
// environment is separately reported as a failing test below so the command
// never exits zero on an unconfigured stack.
const describeHelper = tested ? describe : describe.skip;

describeHelper('staff appointment roster (issue #28) on isolated Supabase', () => {
  let service;
  let anon;
  let admin;
  let reception;
  let appServer;
  let appOnlineBooking;
  let appSupabase;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const DOCTOR2 = 'dr-omar-hassan';
  const SERVICE = 'teeth-cleaning';

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Prefix must stay ≤ 12 digits: FIXTURE_PHONE appends a 3-digit suffix and
  // stored phones validate to 10-15 digits in total (contact validation).
  const PHONE_PREFIX =
    `+2011${String(Date.now() % 1_000_000).padStart(6, '0')}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(3, '0')}`;
  const ADMIN_EMAIL = `roster-admin-${RUN_TAG}@clinic-test.local`;
  const RECEPTION_EMAIL = `roster-reception-${RUN_TAG}@clinic-test.local`;

  const createdUserIds = [];
  let patientRecordId = null;
  let patientRecordCode = null;
  let suiteErrors = [];
  let snapshot = null;

  const snapshotState = async () => {
    const [services, elig, weekly] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes').in('slug', [SERVICE]),
      service.from('doctor_services').select('*').in('doctor_slug', [DOCTOR, DOCTOR2]),
      service.from('doctor_weekly_hours').select('*').in('doctor_slug', [DOCTOR, DOCTOR2]),
    ]);
    assert.ifError(services.error);
    assert.ifError(elig.error);
    assert.ifError(weekly.error);
    return {
      services: services.data ?? [],
      eligibility: elig.data ?? [],
      weeklyHours: weekly.data ?? [],
    };
  };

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
    const appt = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(appt.error);
  };

  const cleanupOwnedPatientRecords = async () => {
    const del = await service.from('patient_records').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(del.error);
  };

  const restoreWeeklyHours = async () => {
    const keep = new Set(
      (snapshot?.weeklyHours ?? []).map((r) => `${r.doctor_slug}|${r.weekday}|${r.starts_at_local}|${r.ends_at_local}`),
    );
    const { data: current, error } = await service
      .from('doctor_weekly_hours')
      .select('*')
      .in('doctor_slug', [DOCTOR, DOCTOR2]);
    assert.ifError(error);
    const added = (current ?? []).filter(
      (r) => !keep.has(`${r.doctor_slug}|${r.weekday}|${r.starts_at_local}|${r.ends_at_local}`),
    );
    if (added.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', added.map((r) => r.id));
      assert.ifError(del.error);
    }
  };

  const restoreEligibility = async () => {
    const prior = new Set((snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`));
    const { data: current, error } = await service
      .from('doctor_services')
      .select('*')
      .in('doctor_slug', [DOCTOR, DOCTOR2]);
    assert.ifError(error);
    for (const row of current ?? []) {
      if (!prior.has(`${row.doctor_slug}|${row.service_slug}`)) {
        const del = await service.from('doctor_services')
          .delete()
          .match({ doctor_slug: row.doctor_slug, service_slug: row.service_slug });
        assert.ifError(del.error);
      }
    }
  };

  const restoreService = async () => {
    const original = (snapshot?.services ?? []).find((s) => s.slug === SERVICE);
    const upd = await service.from('services')
      .update({
        duration_minutes: original ? original.duration_minutes : null,
        buffer_minutes: original ? original.buffer_minutes : null,
      })
      .eq('slug', SERVICE);
    assert.ifError(upd.error);
  };

  /**
   * Direct fixture insert (service-role): bypasses the public intake but not
   * the server-owned columns (booking_reference trigger), and not the doctor
   * overlap exclusion constraint either — every fixture below reserves an
   * off-hour block (minutes :15 past the hour, one hour apart on the shared
   * days) on days no sibling suite touches, so repeated runs of the whole
   * integration set on one shared local stack can never collide through
   * `appointments_no_doctor_overlap` (not even with rows left behind by an
   * earlier crashed run).
   */
  const insertFixture = async (fields) => {
    const { data, error } = await service.from('appointments').insert(fields).select('id, booking_reference').single();
    assert.ifError(error);
    return data;
  };

  const createStaffAccount = async (email, role) => {
    const created = await service.auth.admin.createUser({
      email, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: `Roster Test ${role}`, is_active: true, role,
    });
    assert.ifError(roster.error);
    return created.data.user.id;
  };

  const signIn = async (client, email) => {
    const { error } = await client.auth.signInWithPassword({ email, password: STAFF_PASSWORD });
    assert.ifError(error);
  };

  /** Rows returned from the RPC that belong to this run (by phone prefix). */
  const ours = (rows) => rows.filter((r) => (r.phone ?? '').startsWith(PHONE_PREFIX));

  before(async () => {
    process.env.VITE_SUPABASE_URL = URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    appServer = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    appOnlineBooking = await appServer.ssrLoadModule('/src/lib/onlineBooking.ts');

    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    admin = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    reception = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    snapshot = await snapshotState();

    // Per-run accounts live in the per-run namespace; pre-existing accounts
    // from previously crashed runs share exact prefixes and get removed.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^roster-(admin|reception)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    await createStaffAccount(ADMIN_EMAIL, 'administrator');
    await createStaffAccount(RECEPTION_EMAIL, 'receptionist');
    await signIn(admin, ADMIN_EMAIL);
    await signIn(reception, RECEPTION_EMAIL);

    // All app lib modules share one client instance; a staff session makes
    // the roster binding behave exactly like the signed-in staff panel.
    appSupabase = await appServer.ssrLoadModule('/src/lib/supabase.ts');
    {
      const { error: appSignInError } = await appSupabase.supabase.auth.signInWithPassword({
        email: ADMIN_EMAIL, password: STAFF_PASSWORD,
      });
      assert.ifError(appSignInError);
    }

    // Fixture service values (explicit duration AND buffer, never assumed).
    const up = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10 }).eq('slug', SERVICE);
    assert.ifError(up.error);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    const elig2 = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR2, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig2.error);

    for (const doctorSlug of [DOCTOR, DOCTOR2]) {
      for (let weekday = 0; weekday < 7; weekday++) {
        const ins = await service.from('doctor_weekly_hours').upsert(
          { doctor_slug: doctorSlug, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00' },
          { ignoreDuplicates: true, onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' },
        );
        assert.ifError(ins.error);
      }
    }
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
      await track(`service ${SERVICE}`, () => restoreService());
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
      console.error(`[staff-roster tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  test('anonymous callers can never read the roster; the RLS boundary is unchanged', async () => {
    const call = await anon.rpc('staff_appointment_roster', {});
    assert.ok(call.error || call.data.ok === false, 'anonymous RPC access is denied or refused');
    if (!call.error) {
      assert.equal(call.data.code, 'forbidden');
      assert.deepEqual(call.data.rows, []);
      assert.equal(call.data.total, 0);
    }
    const direct = await anon.from('appointments').select('*');
    assert.ok(direct.error || (Array.isArray(direct.data) && direct.data.length === 0),
      'anonymous direct appointment reads stay denied or empty');
  });

  test('the roster defaults to today in Africa/Cairo without client-supplied dates', async () => {
    const today = cairoToday();
    const yesterday = addDays(today, -1);

    const future = await insertFixture({
      full_name: 'Cairo Default Patient', phone: FIXTURE_PHONE(1), email: `cairo-default-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: today, appointment_time: '06:15 PM',
      status: 'confirmed', starts_at: `${today}T16:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    const past = await insertFixture({
      full_name: 'Cairo Yesterday Patient', phone: FIXTURE_PHONE(2), email: null,
      service: SERVICE, doctor: DOCTOR, appointment_date: yesterday, appointment_time: '06:15 PM',
      status: 'confirmed', starts_at: `${yesterday}T16:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });

    const res = await admin.rpc('staff_appointment_roster', { p_limit: 100 });
    assert.ifError(res.error);
    assert.equal(res.data.ok, true);
    assert.equal(String(res.data.date_from), today, 'date_from defaults to Cairo today');
    assert.equal(String(res.data.date_to), today, 'date_to defaults to Cairo today');

    const todayRows = ours(res.data.rows);
    assert.ok(
      todayRows.some((r) => r.id === future.id),
      'today\'s fixture appears in the default (Cairo today) window',
    );
    assert.ok(
      !todayRows.some((r) => r.id === past.id),
      'yesterday\'s fixture is NOT in the default window',
    );

    const widened = await admin.rpc('staff_appointment_roster', { p_all_dates: true, p_limit: 100, p_query: 'Cairo Yesterday Patient' });
    assert.ifError(widened.error);
    assert.ok(
      ours(widened.data.rows).some((r) => r.id === past.id),
      'a caller may explicitly widen the window to all dates',
    );
    assert.equal(widened.data.date_from, null, 'all-dates mode reports no date window');
  });

  test('date range, doctor, status, and search filters combine server-side', async () => {
    const today = cairoToday();
    const tomorrow = addDays(today, 1);

    const a = await insertFixture({
      full_name: 'Combined Ali', phone: FIXTURE_PHONE(10), email: null,
      service: SERVICE, doctor: DOCTOR, appointment_date: today, appointment_time: '08:15 PM',
      status: 'confirmed', starts_at: `${today}T17:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    const b = await insertFixture({
      full_name: 'Combined Sara', phone: FIXTURE_PHONE(11), email: null,
      service: SERVICE, doctor: DOCTOR2, appointment_date: today, appointment_time: '08:15 PM',
      status: 'completed', starts_at: `${today}T17:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    const c = await insertFixture({
      full_name: 'Combined Mona', phone: FIXTURE_PHONE(12), email: `mona-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: tomorrow, appointment_time: '08:15 PM',
      status: 'completed', starts_at: `${tomorrow}T17:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });

    const load = async (params) => {
      // The all-dates grids hold sibling suites' rows on the shared local
      // stack; the fixture name scope keeps every page losslessly ours.
      const res = await admin.rpc('staff_appointment_roster', { p_limit: 100, p_query: 'Combined', ...params });
      assert.ifError(res.error);
      assert.equal(res.data.ok, true);
      return ours(res.data.rows);
    };

    // Doctor filter alone (combined with the default Cairo-today window? no:
    // c is tomorrow, so widen to all dates to see the doctor split cleanly).
    const docRows = await load({ p_all_dates: true, p_doctor: DOCTOR });
    assert.deepEqual(docRows.map((r) => r.id).filter((id) => [a.id, b.id, c.id].includes(id)).sort(), [a.id, c.id].sort());

    // Doctor + status (+ all dates) -> only the matching row combo remains.
    const combo = await load({ p_all_dates: true, p_doctor: DOCTOR, p_status: 'completed' });
    assert.deepEqual(combo.map((r) => r.id), [c.id]);

    // Adding a search query further narrows the same grid: AND semantics.
    const comboQuery = await load({
      p_all_dates: true, p_doctor: DOCTOR, p_status: 'completed', p_query: 'Mona',
    });
    assert.deepEqual(comboQuery.map((r) => r.id), [c.id]);

    // A date range instead of all-dates combined with doctor + status.
    const ranged = await load({ p_date_from: tomorrow, p_date_to: tomorrow, p_doctor: DOCTOR, p_status: 'completed' });
    assert.deepEqual(ranged.map((r) => r.id), [c.id]);

    // Every filter combined; the intersection is empty here (a is confirmed).
    const empty = await load({
      p_all_dates: true, p_doctor: DOCTOR, p_status: 'confirmed', p_query: 'Mona',
    });
    assert.equal(ours(empty).length, 0, 'combined filters can intersect to nothing');

    // Invalid status values are refused rather than silently ignored.
    const bad = await admin.rpc('staff_appointment_roster', { p_status: 'bogus' });
    assert.ifError(bad.error);
    assert.equal(bad.data.ok, false);
    assert.equal(bad.data.code, 'invalid_status');
  });

  test('partial search: booking ID, patient ID, name, e-mail, and middle phone digits', async () => {
    const today = cairoToday();
    const refRow = await insertFixture({
      full_name: 'Searchable Reference Person', phone: FIXTURE_PHONE(20), email: `search-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: today, appointment_time: '09:15 PM',
      status: 'confirmed', starts_at: `${today}T18:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
    });
    assert.match(refRow.booking_reference, BOOKING_REFERENCE);

    const recordRow = await service.from('patient_records')
      .insert({ full_name: 'Roster Patient Record', phone: FIXTURE_PHONE(21), email: `record-${RUN_TAG}@example.test` })
      .select('id, patient_code')
      .single();
    assert.ifError(recordRow.error);
    patientRecordId = recordRow.data.id;
    patientRecordCode = recordRow.data.patient_code;
    const codeRow = await insertFixture({
      full_name: 'Roster Patient Record', phone: FIXTURE_PHONE(21), email: `record-${RUN_TAG}@example.test`,
      service: SERVICE, doctor: DOCTOR, appointment_date: today, appointment_time: '10:15 PM',
      status: 'confirmed', starts_at: `${today}T19:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
      patient_record_id: patientRecordId,
    });

    const find = async (query) => {
      const res = await admin.rpc('staff_appointment_roster', {
        p_all_dates: true, p_query: query, p_limit: 100,
      });
      assert.ifError(res.error);
      assert.equal(res.data.ok, true);
      return ours(res.data.rows);
    };

    // Booking ID (issue #26): middle fragment and case-insensitive prefix.
    const byMiddleRef = await find(refRow.booking_reference.slice(2, 6));
    assert.ok(byMiddleRef.some((r) => r.id === refRow.id), 'a middle fragment of the readable Booking ID matches');
    const byLowerRef = await find(refRow.booking_reference.slice(0, 3).toLowerCase());
    assert.ok(byLowerRef.some((r) => r.id === refRow.id), 'lowercase/partial Booking ID input matches');

    // Patient ID (issue #25): an internal fragment of the readable code.
    assert.match(patientRecordCode, /^P[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$/);
    const byCodeFragment = await find(patientRecordCode.slice(3, 6));
    assert.ok(byCodeFragment.some((r) => r.id === codeRow.id), 'an internal Patient ID fragment matches');
    const byCodeFull = await find(patientRecordCode);
    assert.ok(byCodeFull.some((r) => r.id === codeRow.id), 'the full Patient ID matches');
    assert.ok(byCodeFull.find((r) => r.id === codeRow.id).patient_code === patientRecordCode,
      'roster rows carry the readable Patient ID for display');

    // Patient name + e-mail partials.
    const byName = await find('Reference Person');
    assert.ok(byName.some((r) => r.id === refRow.id), 'a name fragment matches');
    const byEmail = await find(`search-${RUN_TAG}`);
    assert.ok(byEmail.some((r) => r.id === refRow.id), 'a partial e-mail matches');

    // Phone: middle digits and international/local prefix variants alike.
    const phoneDigits = FIXTURE_PHONE(20).replace(/\D/g, '');
    const byMiddlePhone = await find(phoneDigits.slice(3, 8));
    assert.ok(byMiddlePhone.some((r) => r.id === refRow.id), 'middle digit sequences match');
    // A punctuated fragment keeping the country prefix ('+20' -> '0…') must
    // still reach the row: '20 11…' normalizes to '011…', a contained prefix.
    const bySpacedPhone = await find(`20 ${phoneDigits.slice(2, 12)}`);
    assert.ok(bySpacedPhone.some((r) => r.id === refRow.id), 'punctuated +20-prefixed fragments match');
  });

  test('pagination is bounded and ordered by appointment date/time in both directions', async () => {
    const today = cairoToday();
    const keys = [];
    for (let i = 0; i < 5; i++) {
      // One quarantined day per fixture (beyond every sibling suite's
      // booking-horizon fixtures, one hour apart) so the doctor overlap
      // exclusion can never fire, and ordering among ours is total.
      const day = addDays(today, 31 + i);
      const row = await insertFixture({
        full_name: `Paged Person ${i}`, phone: FIXTURE_PHONE(30 + i), email: null,
        service: SERVICE, doctor: DOCTOR, appointment_date: day, appointment_time: '07:15 AM',
        status: 'confirmed', starts_at: `${day}T04:15:00Z`, duration_minutes: 30, buffer_minutes: 10,
      });
      keys.push(row);
    }

    // Every paging call carries the search filter: on the shared local stack
    // the all-dates roster also holds sibling suites' (newer) rows, so only a
    // query-scoped grid can anchor "page 1 holds OUR newest/oldest row".
    const callPage = async (offset, sort) => {
      const res = await admin.rpc('staff_appointment_roster', {
        p_all_dates: true, p_query: 'Paged Person', p_limit: 3, p_offset: offset, p_sort: sort,
      });
      assert.ifError(res.error);
      assert.equal(res.data.ok, true);
      return res.data;
    };

    const first = await callPage(0, 'newest');
    assert.ok(first.total >= 5, `precondition: the total covers this run's 5 rows (got ${first.total})`);

    // Bounded page: at most p_limit rows, never the full history.
    assert.ok(first.rows.length <= 3);

    // Walking pages yields every matching row exactly once.
    const page1 = first.rows;
    const page2 = (await callPage(3, 'newest')).rows;
    const seen = [...page1, ...page2];
    assert.equal(new Set(seen.map((r) => r.id)).size, seen.length, 'pages never repeat rows');
    const ourPageIds = ours(seen).map((r) => r.id);
    assert.deepEqual(ourPageIds.sort(), keys.map((k) => k.id).sort(), 'all five fixtures are paged exactly once');

    // Newest-first puts the latest instant on top of ours; oldest-first
    // flips it. The query keeps sibling suites' rows out of the page, so
    // ours anchors the page ends directly.
    const newestFirst = await callPage(0, 'newest');
    const oldestFirst = await callPage(0, 'oldest');
    const newestOurs = ours(newestFirst.rows)[0];
    const oldestOurs = ours(oldestFirst.rows)[0];
    assert.ok(newestOurs, 'precondition: our newest fixture is on page 1');
    assert.ok(oldestOurs, 'precondition: our oldest fixture is on page 1');
    assert.equal(newestOurs.id, keys[4].id, 'newest ordering starts at the latest instant...');
    assert.equal(oldestOurs.id, keys[0].id, '...and oldest ordering at the earliest');

    // Offsets past the end are benign.
    const past = await callPage(1000, 'newest');
    assert.deepEqual(past.rows, [], 'an offset beyond the end returns an empty page, still with the total');
    assert.ok(past.total >= 5, 'the empty page still reports the exact filtered total');

    // Without any filter the default window stays bounded (nothing here can
    // smuggle the full history to the browser): a client-requested limit of
    // 500 is clamped by the RPC to its document bound of 100.
    const bounded = await admin.rpc('staff_appointment_roster', { p_limit: 500, p_offset: 0 });
    assert.ifError(bounded.error);
    assert.ok(bounded.data.rows.length <= 100, 'the RPC clamps a client-requested page to the documented bound');
  });

  test('receptionist and administrator share the same roster and app binding', async () => {
    const filters = { p_all_dates: true, p_query: 'Paged Person', p_limit: 5 };
    const asAdmin = await admin.rpc('staff_appointment_roster', filters);
    const asReception = await reception.rpc('staff_appointment_roster', filters);
    assert.ifError(asAdmin.error);
    assert.ifError(asReception.error);
    assert.equal(asAdmin.data.ok, true);
    assert.equal(asReception.data.ok, true);
    assert.equal(asAdmin.data.total, asReception.data.total, 'both roles see the same filtered total');
    const adminIds = ours(asAdmin.data.rows).map((r) => r.id);
    const receptionIds = ours(asReception.data.rows).map((r) => r.id);
    assert.deepEqual(adminIds, receptionIds, 'both roles page through the identical roster');
    assert.ok(adminIds.length >= 1, 'precondition: the search reaches the paged fixtures');

    // The exact binding the staff pages use behaves the same way for the
    // signed-in administrator.
    const page = await appOnlineBooking.fetchStaffRoster(
      {
        dateFrom: null, dateTo: null, allDates: true,
        doctor: '', status: 'all', query: 'Paged Person', sort: 'newest',
      },
      0,
      5,
    );
    assert.equal(page.ok, true, JSON.stringify(page));
    const boundIds = ours(page.rows).map((r) => r.id);
    assert.deepEqual(boundIds, adminIds, 'the application binding returns the same grid');
    assert.match(page.rows[0].booking_reference, BOOKING_REFERENCE, 'rows carry the readable Booking ID');

    // The binding through the RECEPTIONIST's session as well: the runtime
    // must authorize this exact application path per the signed-in staff
    // session, not just the raw RPC. The shared app client is switched to
    // the reception session for the call and the administrator session is
    // restored afterwards, so the client keeps its prior auth state.
    const appBindingPage = () => appOnlineBooking.fetchStaffRoster(
      {
        dateFrom: null, dateTo: null, allDates: true,
        doctor: '', status: 'all', query: 'Paged Person', sort: 'newest',
      },
      0,
      5,
    );
    const appSignIn = async (email) => {
      const { error } = await appSupabase.supabase.auth.signInWithPassword({ email, password: STAFF_PASSWORD });
      assert.ifError(error);
    };
    await appSignIn(RECEPTION_EMAIL);
    const receptionPage = await appBindingPage();
    assert.equal(receptionPage.ok, true, JSON.stringify(receptionPage));
    const receptionBoundIds = ours(receptionPage.rows).map((r) => r.id);
    assert.deepEqual(receptionBoundIds, receptionIds,
      'the application binding serves the receptionist the identical roster page');
    assert.match(receptionPage.rows[0].booking_reference, BOOKING_REFERENCE,
      'the receptionist session also receives the readable Booking ID');
    assert.equal(receptionPage.total, asReception.data.total,
      'the bound filtered total matches the receptionist RPC total');
    await appSignIn(ADMIN_EMAIL); // restore the app client's previous session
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
