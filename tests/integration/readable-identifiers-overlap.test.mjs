// Integration tests for issues #25, #26, #27.
//
//   * #25 readable staff-facing Patient IDs (patient_code): allocation on
//     every insert path, DB uniqueness, partial-ID live search, staff-only
//     visibility, and anonymity/RLS preservation.
//   * #26 readable booking references (booking_reference): server-side
//     allocation on online + staff bookings, DB uniqueness, stability across
//     reschedule/cancel, and the partial staff appointment-search behavior as
//     a pure helper (unit-tested). Since issue #32 public self-service is
//     restricted to the secure e-mailed token: the readable reference and the
//     UUID are staff-facing identifiers only.
//   * #27 same-patient overlap prevention: DB exclusion constraint across
//     doctors, [start,end) + buffer semantics, cancelled rows never block,
//     concurrency (one confirmed), phone+e-mail repeat identification for
//     online bookings without a selected record, and explicit-selection
//     conflicts surfaced as `conflict` instead of bypassing the constraint.
//
// They exercise externally visible behavior through the public booking APIs
// (anon role) and the staff panel APIs (authenticated employees) against an
// isolated Supabase stack, and the exact application bindings the pages use.
//
// STATE-PRESERVATION CONTRACT (identical in spirit to booking.test.mjs): the
// suite snapshots everything it may touch (fixture service rows, eligibility,
// weekly hours) and restores it in `after()`, row-addressed. Appointments and
// patient records are scoped to this run's UNIQUE phone prefix; auth users
// live under the per-run clinic-test.local namespace and only accounts this
// process created are deleted. An abrupt crash leaves uniquely tagged,
// findable leftovers (not self-healing).
//
// The stack URL must be a loopback host; a hosted or malformed URL fails the
// suite before a single client is created. No remote project is touched.
//
// Configuration:
//   SUPABASE_TEST_URL            e.g. http://127.0.0.1:54321 (`supabase start`)
//   SUPABASE_TEST_SERVICE_KEY    the stack's service key
//   SUPABASE_TEST_ANON_KEY       the stack's anon key
//   SUPABASE_TEST_DB_URL         optional loopback Postgres URL (migration backfill test)
//   SUPABASE_TEST_STAFF_PASSWORD password for the staff user the suite creates
//
// Missing configuration reports skipped tests — never a silent pass.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const DB_URL = process.env.SUPABASE_TEST_DB_URL;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const STACK_HOST = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(STACK_HOST);

const DB_HOST = (() => {
  try {
    return new globalThis.URL(DB_URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const dbLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(DB_HOST);

const supabaseConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/config.toml');
const supabaseConfig = readFileSync(supabaseConfigPath, 'utf8');
// A disposable integration stack runs on non-default ports with its own
// project id; the env file announces it via `SUPABASE_TEST_PROJECT_ID` / `SUPABASE_TEST_API_PORT` /
// `SUPABASE_TEST_DB_PORT`; the config.toml values stay the default target
// when the companion values are absent. The guard's loopback-only rule is
// unchanged either way: a non-loopback host is still refused outright.
const supabaseProjectId = process.env.SUPABASE_TEST_PROJECT_ID
  ?? supabaseConfig.match(/^project_id\s*=\s*"([^"]+)"/m)?.[1];
const configSectionPort = (section) => {
  const sectionStart = supabaseConfig.indexOf(`[${section}]`);
  if (sectionStart < 0) return null;
  const nextSectionStart = supabaseConfig.indexOf('\n[', sectionStart + section.length + 2);
  const sectionText = supabaseConfig.slice(sectionStart, nextSectionStart < 0 ? undefined : nextSectionStart);
  const port = sectionText?.match(/^port\s*=\s*(\d+)/m)?.[1];
  return port ? Number(port) : null;
};
const supabaseApiPort = process.env.SUPABASE_TEST_API_PORT
  ? Number(process.env.SUPABASE_TEST_API_PORT) : configSectionPort('api');
const supabaseDbPort = process.env.SUPABASE_TEST_DB_PORT
  ? Number(process.env.SUPABASE_TEST_DB_PORT) : configSectionPort('db');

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

const cairoTime = (isoInstant) => {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(isoInstant)).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute}`;
};

const toAmPm = (label) => {
  const [h, m] = label.split(':').map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

// The slot listing from the server may format instants with +00:00, so slot
// math compares instants, never raw strings.
const slotAt = (listing, baseStart, minutesAhead) =>
  listing.slots.find((s) => new Date(s.start).getTime() === new Date(baseStart).getTime() + minutesAhead * 60_000);

// Patient IDs (P + 6) and booking references (8) come from this alphabet;
// visually ambiguous characters (O/0, I/1/L) never appear.
const PATIENT_CODE = /^P[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$/;
const BOOKING_REFERENCE = /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const runLocalSql = (sql) => {
  assert.ok(DB_URL && dbLoopback, 'SUPABASE_TEST_DB_URL must point to an isolated loopback Supabase database');
  assert.ok(supabaseProjectId && /^[A-Za-z0-9_-]+$/.test(supabaseProjectId), 'Supabase local project_id must be configured');
  assert.ok(supabaseApiPort && supabaseDbPort, 'Supabase local API and database ports must be configured');
  assert.equal(new globalThis.URL(URL).port, String(supabaseApiPort), 'SUPABASE_TEST_URL must target this local Supabase project');
  assert.equal(new globalThis.URL(DB_URL).port, String(supabaseDbPort), 'SUPABASE_TEST_DB_URL must target this local Supabase project');
  try {
    execFileSync('docker', [
      'exec', '-i', `supabase_db_${supabaseProjectId}`, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
    ], { encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    throw new Error(`Supabase local SQL test command failed: ${String(error.stderr || error.message || '').trim()}`);
  }
};

const runLocalSqlFile = (sqlFile) => {
  assert.ok(DB_URL && dbLoopback, 'SUPABASE_TEST_DB_URL must point to an isolated loopback Supabase database');
  runLocalSql(readFileSync(sqlFile, 'utf8'));
};

const migrationPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations/20261029120000_readable_patient_ids.sql');

const describeHelper = tested ? describe : describe.skip;

describeHelper('readable ids + patient overlap (issues #25/#26/#27) on isolated Supabase', () => {
  let service;
  let anon;
  let anon2;
  let staff;
  let appServer;
  let appBooking;
  let appSupabase;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  // Fixture catalog: teeth-cleaning keeps its 30+10 configuration;
  // cosmetic-dentistry is reconfigured to 30+15 so reservations END on the
  // 15-minute grid, making exact [start,end) boundaries bookable.
  const DOCTOR = 'dr-mariam-ahmed';
  const DOCTOR2 = 'dr-omar-hassan';
  const SERVICE = 'teeth-cleaning';
  const SERVICE2 = 'cosmetic-dentistry';
  const SERVICE2_SPAN = 45; // 30 + 15

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const PHONE_PREFIX = `+2011${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const STORED_PHONE_PREFIX = `0${PHONE_PREFIX.replace(/\D/g, '').slice(2)}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const STAFF_EMAIL = `readable-staff-${RUN_TAG}@clinic-test.local`;

  // Secure self-service tokens: the raw value travels only inside the e-mailed
  // link; the server stores its SHA-256 hash.
  const tokenFor = () => crypto.randomBytes(32).toString('base64url');
  const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

  const createdUserIds = [];
  let suiteErrors = [];
  let snapshot = null;

  const snapshotState = async () => {
    const [services, elig, weekly] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').in('slug', [SERVICE, SERVICE2]),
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

  /** Appointments (and their tokens) are owned by this run's phone prefix. */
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

  /** Records created by this run (bookings, staff panel, direct inserts). */
  const cleanupOwnedPatientRecords = async () => {
    const del = await service.from('patient_records').delete().like('phone', `${STORED_PHONE_PREFIX}%`);
    assert.ifError(del.error);
  };

  /** Delete only weekly-hours rows whose composite identity the run added. */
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
    const pairsToFile = (dto) => `${dto.doctor_slug}|${dto.service_slug}`;
    const { data: current, error } = await service
      .from('doctor_services')
      .select('*')
      .in('doctor_slug', [DOCTOR, DOCTOR2]);
    assert.ifError(error);
    for (const row of current ?? []) {
      if (!prior.has(pairsToFile(row))) {
        const del = await service.from('doctor_services')
          .delete()
          .match({ doctor_slug: row.doctor_slug, service_slug: row.service_slug });
        assert.ifError(del.error);
      }
    }
  };

  const restoreService = async (slug) => {
    const original = (snapshot?.services ?? []).find((s) => s.slug === slug);
    const upd = await service.from('services')
      .update({
        duration_minutes: original ? original.duration_minutes : null,
        buffer_minutes: original ? original.buffer_minutes : null,
        price_egp: original ? original.price_egp : null,
      })
      .eq('slug', slug);
    assert.ifError(upd.error);
  };

  const cancelViaStaff = async (appointmentId) => {
    const result = await staff.rpc('staff_cancel_appointment', { p_id: appointmentId });
    assert.ifError(result.error);
    assert.equal(result.data.ok, true);
  };

  before(async () => {
    process.env.VITE_SUPABASE_URL = URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    appServer = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    appBooking = await appServer.ssrLoadModule('/src/lib/onlineBooking.ts');

    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY);
    anon2 = createClient(URL, ANON_KEY);
    staff = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    snapshot = await snapshotState();

    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^readable-staff-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    const created = await service.auth.admin.createUser({
      email: STAFF_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: 'Readable Test Staff', is_active: true, role: 'administrator',
    });
    assert.ifError(roster.error);
    const { error: signInErr } = await staff.auth.signInWithPassword({ email: STAFF_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);

    // All app lib modules share one client instance; a staff session makes
    // the staff-panel bindings (patient-record creation, roster calls) behave
    // exactly like the signed-in receptionist in the rendered app.
    appSupabase = await appServer.ssrLoadModule('/src/lib/supabase.ts');
    {
      const { error: appSignInError } = await appSupabase.supabase.auth.signInWithPassword({
        email: STAFF_EMAIL, password: STAFF_PASSWORD,
      });
      assert.ifError(appSignInError);
    }

    // Fixture values: explicit durations, buffers, and an effective price
    // (the pricing migration refuses unpriced bookings) — never assumed.
    const up1 = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 50 }).eq('slug', SERVICE);
    assert.ifError(up1.error);
    const up2 = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 15, price_egp: 65 }).eq('slug', SERVICE2);
    assert.ifError(up2.error);

    for (const pair of [
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { doctor_slug: DOCTOR, service_slug: SERVICE2 },
      { doctor_slug: DOCTOR2, service_slug: SERVICE },
      { doctor_slug: DOCTOR2, service_slug: SERVICE2 },
    ]) {
      const res = await service.from('doctor_services').upsert(pair, {
        ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug',
      });
      assert.ifError(res.error);
    }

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
      await track(`service ${SERVICE}`, () => restoreService(SERVICE));
      await track(`service ${SERVICE2}`, () => restoreService(SERVICE2));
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
      console.error(`[readable-ids tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  // ---------------------------------------------------------------------
  // #25 — readable Patient IDs
  // ---------------------------------------------------------------------

  test('every patient record gets a stable readable Patient ID from any insert path', async () => {
    const created = await appBooking.createPatientRecord({
      fullName: 'Readable Patient',
      phone: FIXTURE_PHONE(21),
      email: `readable-${RUN_TAG}@example.com`,
    });
    assert.equal(created.ok, true, 'the staff app creates the record');
    assert.match(created.record.patient_code, PATIENT_CODE, 'staff-created records get a server-generated readable ID');

    const { data: directRow, error: directErr } = await service
      .from('patient_records')
      .insert({ full_name: 'Direct Insert Patient', phone: FIXTURE_PHONE(22), email: null })
      .select('id, patient_code')
      .single();
    assert.ifError(directErr);
    assert.match(directRow.patient_code, PATIENT_CODE, 'operator/direct inserts get codes from the DB trigger, not the client');

    const onlineBook = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: `${addDays(cairoToday(), 21)}T10:00:00Z`,
      p_full_name: 'Online Record Patient', p_phone: FIXTURE_PHONE(23), p_email: null, p_notes: null,
    });
    assert.ifError(onlineBook.error);
    assert.equal(onlineBook.data.ok, true, 'precondition: an online booking exists for identity resolution');
    const linked = await service.from('appointments').select('patient_record_id').eq('id', onlineBook.data.id).single();
    assert.ifError(linked.error);
    const rec = await service.from('patient_records').select('id, patient_code').eq('id', linked.data.patient_record_id).single();
    assert.ifError(rec.error);
    assert.match(rec.data.patient_code, PATIENT_CODE, 'booking-resolved records get readable IDs');

    const codes = new Set([created.record.patient_code, directRow.patient_code, rec.data.patient_code]);
    assert.equal(codes.size, 3, 'allocated Patient IDs are unique');
  });

  test('patient ID migration backfills records that predate the migration', { skip: !DB_URL }, async () => {
    const record = await service.from('patient_records')
      .insert({ full_name: 'Legacy Patient ID Backfill', phone: FIXTURE_PHONE(26), email: null })
      .select('id, patient_code')
      .single();
    assert.ifError(record.error);

    try {
      runLocalSql(`
        ALTER TABLE public.patient_records ALTER COLUMN patient_code DROP NOT NULL;
        DROP TRIGGER IF EXISTS patient_records_patient_code_immutable ON public.patient_records;
        ALTER TABLE public.patient_records DISABLE TRIGGER patient_records_ensure_code;
        UPDATE public.patient_records SET patient_code = NULL WHERE id = '${record.data.id}';
        ALTER TABLE public.patient_records ENABLE TRIGGER patient_records_ensure_code;
      `);

      const legacyState = await service.from('patient_records')
        .select('patient_code')
        .eq('id', record.data.id)
        .single();
      assert.ifError(legacyState.error);
      assert.equal(legacyState.data.patient_code, null, 'fixture is genuinely missing an ID before migration');

      runLocalSqlFile(migrationPath);

      const backfilled = await service.from('patient_records')
        .select('id, patient_code')
        .eq('id', record.data.id)
        .single();
      assert.ifError(backfilled.error);
      assert.match(backfilled.data.patient_code, PATIENT_CODE, 'the migration assigns a valid Patient ID to an existing row');
    } finally {
      runLocalSql(`
        ALTER TABLE public.patient_records DISABLE TRIGGER USER;
        UPDATE public.patient_records
           SET patient_code = COALESCE(patient_code, public.generate_patient_code())
         WHERE id = '${record.data.id}';
        ALTER TABLE public.patient_records ALTER COLUMN patient_code SET NOT NULL;
        ALTER TABLE public.patient_records ENABLE TRIGGER USER;
      `);
      const cleanup = await service.from('patient_records').delete().eq('id', record.data.id);
      assert.ifError(cleanup.error);
    }
  });

  test('staff search finds partial readable Patient IDs with formatting tolerated', async () => {
    // Client values are ignored; identifiers are allocated by the database.
    const created = await service
      .from('patient_records')
      .insert({ full_name: 'Searchable Patient', phone: FIXTURE_PHONE(24), email: null, patient_code: 'PH7K2QX' })
      .select('id, patient_code')
      .single();
    assert.ifError(created.error);
    const code = created.data.patient_code;
    assert.match(code, PATIENT_CODE);
    assert.notEqual(code, 'PH7K2QX', 'the server ignores a caller-supplied Patient ID');

    const byExact = await staff.rpc('search_patient_records', { p_query: code });
    assert.ifError(byExact.error);
    assert.ok(byExact.data.some((r) => r.id === created.data.id), 'exact code search finds the record');

    const dashed = code.slice(0, 4).split('').join('-').toLowerCase();
    const byFormatted = await staff.rpc('search_patient_records', { p_query: dashed });
    assert.ifError(byFormatted.error);
    assert.ok(byFormatted.data.some((r) => r.id === created.data.id), 'lowercase/dashed partial code still matches');

    const internalFragment = code.slice(2, 6);
    const byInternalFragment = await staff.rpc('search_patient_records', { p_query: internalFragment });
    assert.ifError(byInternalFragment.error);
    assert.ok(byInternalFragment.data.some((r) => r.id === created.data.id), 'an internal Patient ID fragment matches');

    const fullRow = byExact.data.find((r) => r.id === created.data.id);
    assert.equal(fullRow.patient_code, code, 'search results return the readable ID for display');

    const phoneDigits = FIXTURE_PHONE(24).replace(/\D/g, '');
    const middlePhoneFragment = phoneDigits.slice(3, 8);
    const byMiddlePhone = await staff.rpc('search_patient_records', { p_query: middlePhoneFragment });
    assert.ifError(byMiddlePhone.error);
    assert.ok(byMiddlePhone.data.some((r) => r.id === created.data.id), 'normalized fragments inside a phone number match');
  });

  test('Patient IDs stay staff-facing: anonymous callers can never read or search them', async () => {
    const reads = await Promise.all([
      anon.from('patient_records').select('*'),
      anon.rpc('search_patient_records', { p_query: 'ReadAble' }),
    ]);
    for (const res of reads) {
      assert.ok(res.error || (Array.isArray(res.data) && res.data.length === 0), 'anonymous access is denied or empty');
    }

    // Self-service never reveals a patient code.
    const bookDay = cairoToday();
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: bookDay });
    if (listing?.ok && listing.slots.length) {
      const booked = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
        p_full_name: 'Privacy Probe', p_phone: FIXTURE_PHONE(25), p_email: null, p_notes: null,
      });
      assert.equal(booked.data.ok, true, 'precondition: a publicly viewable booking exists');
      const token = tokenFor();
      const tokenInsert = await service.from('appointment_access_tokens').insert({
        token_hash: hashOf(token),
        appointment_id: booked.data.id,
      });
      assert.ifError(tokenInsert.error);
      const view = await anon.rpc('self_service_get', { p_token: token });
      assert.equal(view.data.ok, true);
      assert.ok(!('patient_code' in view.data.appointment), 'self-service responses expose no Patient ID');
    }
  });

  // ---------------------------------------------------------------------
  // #26 — readable booking references
  // ---------------------------------------------------------------------

  test('online and staff bookings return and store a unique readable reference', async () => {
    const day = addDays(cairoToday(), 22);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 2, 'precondition: bookable slots exist');

    const online = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
      p_full_name: 'Online Reference Patient', p_phone: FIXTURE_PHONE(31), p_email: null, p_notes: null,
    });
    assert.ifError(online.error);
    assert.equal(online.data.ok, true);
    assert.match(online.data.booking_reference, BOOKING_REFERENCE, 'RPC returns the server-generated readable reference');
    assert.match(online.data.id, UUID_PATTERN, 'the appointment UUID is unchanged');
    assert.notEqual(online.data.booking_reference, online.data.id);

    // Grid starts are 15 minutes apart, but a reservation spans duration+buffer
    // (>= 40 min), so slots[1] would overlap the online hold on the same
    // doctor. Advance a full span plus one grid step for a disjoint slot.
    const staffSlot = slotAt(listing, listing.slots[0].start, SERVICE2_SPAN + 15);
    assert.ok(staffSlot, 'precondition: a disjoint grid slot exists for the staff booking');
    const staffBooking = await staff.rpc('staff_create_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE2, p_start: staffSlot.start,
      p_patient_record_id: null, p_full_name: 'Staff Reference Patient', p_phone: FIXTURE_PHONE(32), p_email: null,
    });
    assert.ifError(staffBooking.error);
    assert.equal(staffBooking.data.ok, true, `staff booking refused: ${JSON.stringify(staffBooking.data)}`);
    assert.match(staffBooking.data.booking_reference, BOOKING_REFERENCE, 'staff bookings get readable references');
    assert.notEqual(online.data.booking_reference, staffBooking.data.booking_reference, 'references are unique');

    const persisted = await service.from('appointments')
      .select('booking_reference')
      .eq('id', online.data.id)
      .single();
    assert.ifError(persisted.error);
    assert.equal(persisted.data.booking_reference, online.data.booking_reference, 'the returned value is the stored value');

    const appStaff = await appBooking.staffCreateAppointment({
      doctor: DOCTOR, service: SERVICE, start: listing.slots.at(-1).start,
      fullName: 'Application Reference Patient', phone: FIXTURE_PHONE(33),
    });
    assert.equal(appStaff.ok, true, 'application bindings surface the readable reference');
    assert.match(appStaff.booking_reference, BOOKING_REFERENCE);
  });

  test('self-service is token-only: readable reference and UUID are not public keys', async () => {
    const day = addDays(cairoToday(), 23);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 1);

    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
      p_full_name: 'Lookup Patient', p_phone: FIXTURE_PHONE(34), p_email: 'lookup@example.com', p_notes: 'private note',
    });
    assert.equal(booked.data.ok, true);
    const ref = booked.data.booking_reference;

    // Issue #32: a readable Booking ID, in any casing, does not look anything
    // up for the anonymous public — staff search owns that reference.
    const byReference = await anon.rpc('self_service_get', { p_token: ref });
    assert.ifError(byReference.error);
    assert.equal(byReference.data.ok, false, 'the readable reference is not a public self-service key');
    assert.equal(byReference.data.code, 'not_found');

    const byLowercase = await anon.rpc('self_service_get', { p_token: ref.toLowerCase() });
    assert.equal(byLowercase.data.ok, false, 'casing does not resurrect a Booking-ID lookup');
    assert.equal(byLowercase.data.code, 'not_found');

    const byUuid = await anon.rpc('self_service_get', { p_token: booked.data.id });
    assert.equal(byUuid.data.ok, false, 'legacy UUID booking IDs are no longer public keys');
    assert.equal(byUuid.data.code, 'not_found');

    const unknown = await anon.rpc('self_service_get', { p_token: 'ZZZZZZZZ' });
    assert.equal(unknown.data.ok, false, 'unknown references disclose nothing');

    // The secure e-mailed token keeps the full contract: minimal response,
    // no private fields.
    const token = tokenFor();
    const tokenInsert = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token),
      appointment_id: booked.data.id,
    });
    assert.ifError(tokenInsert.error);

    const appView = await appBooking.selfServiceGet(token);
    assert.equal(appView.ok, true, 'the secure token link keeps working');
    assert.equal(appView.appointment.id, booked.data.id);
    assert.equal(appView.appointment.booking_reference, ref, 'the minimal response still carries the readable reference');
    assert.ok(!('phone' in appView.appointment) && !('notes' in appView.appointment),
      'the minimal self-service response gains nothing private');
    assert.ok(!('patient_code' in appView.appointment) && !('patient_record_id' in appView.appointment),
      'no patient record data is exposed publicly');

    // Reschedule and cancel by booking ID alone stay closed to the public too.
    const target = listing.slots.find((s) => s.start !== listing.slots[0].start);
    const rescheduleByRef = await anon.rpc('self_service_reschedule', { p_token: ref, p_start: target.start });
    assert.equal(rescheduleByRef.data.code, 'not_found', 'a Booking ID alone cannot reschedule');
    const cancelByUuid = await anon.rpc('self_service_cancel', { p_token: booked.data.id });
    assert.equal(cancelByUuid.data.code, 'not_found', 'an appointment UUID alone cannot cancel');
  });

  test('the readable reference is stable across reschedule and cancel', async () => {
    const day = addDays(cairoToday(), 24);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 2);

    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
      p_full_name: 'Stable Reference Patient', p_phone: FIXTURE_PHONE(35), p_email: null, p_notes: null,
    });
    assert.equal(booked.data.ok, true);

    const target = listing.slots.find((s) => s.start !== listing.slots[0].start);
    const moved = await staff.rpc('staff_reschedule', { p_id: booked.data.id, p_start: target.start });
    assert.ifError(moved.error);
    assert.equal(moved.data.ok, true);

    const afterMove = await service.from('appointments')
      .select('booking_reference, starts_at, status')
      .eq('id', booked.data.id)
      .single();
    assert.ifError(afterMove.error);
    assert.equal(afterMove.data.booking_reference, booked.data.booking_reference, 'reschedule keeps the reference');
    assert.equal(afterMove.data.status, 'confirmed');

    await cancelViaStaff(booked.data.id);
    const afterCancel = await service.from('appointments')
      .select('booking_reference, status')
      .eq('id', booked.data.id)
      .single();
    assert.ifError(afterCancel.error);
    assert.equal(afterCancel.data.booking_reference, booked.data.booking_reference, 'cancel keeps the reference');
    assert.equal(afterCancel.data.status, 'cancelled');

    // Issue #32: the readable reference is never a public self-service key,
    // while a secure token keeps viewing the (now cancelled) row — cancelled
    // bookings stay visible through the unguessable link only.
    const stableViewToken = tokenFor();
    const stableViewInsert = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(stableViewToken),
      appointment_id: booked.data.id,
    });
    assert.ifError(stableViewInsert.error);

    const byReference = await anon.rpc('self_service_get', { p_token: booked.data.booking_reference });
    assert.equal(byReference.data.ok, false, 'a readable reference is not a public self-service key');
    const stableView = await anon.rpc('self_service_get', { p_token: stableViewToken });
    assert.equal(stableView.data.ok, true, 'the secure token still views a cancelled booking');
    assert.equal(stableView.data.appointment.status, 'cancelled');
    assert.equal(stableView.data.appointment.editable, false, 'a cancelled appointment cannot be changed again');
  });

  test('DB boundary: readable identifiers are server-owned, immutable, and unique', async () => {
    const seeded = await service.from('patient_records')
      .insert({ full_name: 'Unique Seed', phone: FIXTURE_PHONE(36), email: null })
      .select('id, patient_code')
      .single();
    assert.ifError(seeded.error);

    const dupPatient = await service.from('patient_records')
      .insert({ full_name: 'Dup Patient', phone: FIXTURE_PHONE(37), email: null, patient_code: seeded.data.patient_code })
      .select('patient_code')
      .single();
    assert.ifError(dupPatient.error);
    assert.notEqual(dupPatient.data.patient_code, seeded.data.patient_code, 'server generation ignores duplicate supplied codes');
    const changedPatientCode = await service.from('patient_records')
      .update({ patient_code: 'PZZZZZZ' }).eq('id', seeded.data.id);
    assert.equal(changedPatientCode.error?.code, '23514', 'Patient IDs cannot be changed after creation');

    const day = addDays(cairoToday(), 25);
    const seededAppt = await service.from('appointments')
      .insert({
        full_name: 'Ref Seed', phone: FIXTURE_PHONE(38), service: SERVICE, doctor: DOCTOR,
        appointment_date: day, appointment_time: '10:00 AM', status: 'confirmed',
        starts_at: `${day}T08:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      })
      .select('id, booking_reference')
      .single();
    assert.ifError(seededAppt.error);
    assert.match(seededAppt.data.booking_reference, BOOKING_REFERENCE, 'direct inserts allocate references');

    const dupRef = await service.from('appointments').insert({
      full_name: 'Dup Ref', phone: FIXTURE_PHONE(39), service: SERVICE, doctor: DOCTOR,
      appointment_date: day, appointment_time: '11:00 AM', status: 'confirmed',
      starts_at: `${day}T09:00:00Z`, duration_minutes: 30, buffer_minutes: 10,
      booking_reference: seededAppt.data.booking_reference,
    }).select('booking_reference').single();
    assert.ifError(dupRef.error);
    assert.notEqual(dupRef.data.booking_reference, seededAppt.data.booking_reference, 'server generation ignores duplicate supplied references');
    const changedReference = await service.from('appointments')
      .update({ booking_reference: 'ZZZZZZZZ' }).eq('id', seededAppt.data.id);
    assert.equal(changedReference.error?.code, '23514', 'Booking IDs cannot be changed after creation');

    const concurrentPatients = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      service.from('patient_records')
        .insert({ full_name: `Concurrent Patient ${i}`, phone: FIXTURE_PHONE(60 + i), email: null })
        .select('patient_code')
        .single()));
    for (const result of concurrentPatients) assert.ifError(result.error);
    const patientCodes = concurrentPatients.map((result) => result.data.patient_code);
    assert.ok(patientCodes.every((code) => PATIENT_CODE.test(code)));
    assert.equal(new Set(patientCodes).size, patientCodes.length, 'concurrent Patient ID allocation stays unique');

    const concurrentAppointments = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      service.from('appointments')
        .insert({
          full_name: `Concurrent Appointment ${i}`, phone: FIXTURE_PHONE(70 + i), service: SERVICE, doctor: DOCTOR,
          appointment_date: addDays(day, i + 1), appointment_time: '10:00 AM', status: 'confirmed',
          starts_at: new Date(Date.parse(`${day}T08:00:00Z`) + (i + 1) * 24 * 60 * 60_000).toISOString(),
          duration_minutes: 30, buffer_minutes: 10,
        })
        .select('booking_reference')
        .single()));
    for (const result of concurrentAppointments) assert.ifError(result.error);
    const bookingReferences = concurrentAppointments.map((result) => result.data.booking_reference);
    assert.ok(bookingReferences.every((reference) => BOOKING_REFERENCE.test(reference)));
    assert.equal(new Set(bookingReferences).size, bookingReferences.length, 'concurrent Booking ID allocation stays unique');
  });

  // ---------------------------------------------------------------------
  // #27 — same-patient overlap prevention
  // ---------------------------------------------------------------------

  test('same patient, different doctors: overlap denied, exact [start,end) boundary and buffer enforced', async () => {
    const day = addDays(cairoToday(), 26);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE2, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 3, 'precondition: the grid yields neighbour slots');
    const first = listing.slots[0];
    const plus30 = slotAt(listing, first.start, 30);
    const plus45 = slotAt(listing, first.start, SERVICE2_SPAN);
    assert.ok(plus30 && plus45, 'grid slots exist at +30/+45 minutes');

    const A = { fullName: 'Overlap Person', phone: FIXTURE_PHONE(41) };
    const one = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE2, p_start: first.start, // reservation [first, first+45)
      p_full_name: A.fullName, p_phone: A.phone, p_email: null, p_notes: null,
    });
    assert.equal(one.data.ok, true);

    // Same person, other doctor, starting inside the buffered reservation.
    const insideWait = await anon2.rpc('book_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: plus30.start,
      p_full_name: A.fullName, p_phone: A.phone, p_email: null, p_notes: null,
    });
    assert.equal(insideWait.data.ok, false, 'overlap is blocked across doctors');
    assert.equal(insideWait.data.code, 'conflict');

    // [start,end) semantics: second starts exactly at first's end -> allowed.
    const adjacent = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: plus45.start,
      p_full_name: A.fullName, p_phone: A.phone, p_email: null, p_notes: null,
    });
    assert.equal(adjacent.data.ok, true, 'half-open [start,end) keeps adjacent reservations allowed');

    // Free the grid again: the subsequent rebooking at +15 must overlap ONLY
    // the cancelled hold, never a still-confirmed neighbour ([t+45,end) holds).
    await cancelViaStaff(adjacent.data.id);

    // Cancelled rows never block: cancel the hold and book inside it again.
    await cancelViaStaff(one.data.id);
    const afterCancel = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: plus30.start,
      p_full_name: A.fullName, p_phone: A.phone, p_email: null, p_notes: null,
    });
    assert.equal(afterCancel.data.ok, true, 'cancelled bookings do not reserve capacity');
  });

  test('staff creation and explicit linking refuse overlaps as `conflict`, and succeed disjoint', async () => {
    // Scan the remaining booking horizon to find a day where both doctors have a free four-slot window
    // (start, +15, +45, +90) regardless of residual fixture appointments from
    // other tests.  Using .find() on slots already ensures only free slots are
    // considered; the outer loop handles cross-run fixture contamination on the
    // default day.
    let day, listing, otherDoctorListing, slotA;
    for (let d = 27; d <= 30; d++) {
      day = addDays(cairoToday(), d);
      const [{ data: l }, { data: o }] = await Promise.all([
        anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE2, p_day: day }),
        anon.rpc('available_slots', { p_doctor: DOCTOR2, p_service: SERVICE2, p_day: day }),
      ]);
      if (!l?.ok || !o?.ok) continue;
      const candidate = l.slots.find((c) =>
        [15, 45, 90].every((offset) => slotAt(l, c.start, offset) && slotAt(o, c.start, offset)));
      if (candidate) { listing = l; otherDoctorListing = o; slotA = candidate; break; }
    }
    assert.ok(slotA, 'both doctors have a free four-slot comparison window');
    const slotB = slotAt(listing, slotA.start, 15);
    const slotC = slotAt(listing, slotA.start, 45);
    const slotD = slotAt(listing, slotA.start, 90);
    assert.ok(slotB && slotC && slotD, 'grid yields the required offsets');

    const person = { fullName: 'Staff Overlap Person', phone: FIXTURE_PHONE(42) };
    const made = await staff.rpc('staff_create_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE2, p_start: slotA.start,
      p_patient_record_id: null, p_full_name: person.fullName, p_phone: person.phone, p_email: null,
    });
    assert.equal(made.data.ok, true);
    const recordRead = await service.from('appointments')
      .select('patient_record_id')
      .eq('id', made.data.id)
      .single();
    assert.ifError(recordRead.error);
    const recordId = recordRead.data.patient_record_id;
    assert.ok(recordId, 'staff creation links the resolved/created patient record');

    // Same record, another doctor, starting inside the record's reservation:
    // the same-patient constraint refuses it (not a raw SQL error).
    const clash = await staff.rpc('staff_create_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: slotB.start,
      p_patient_record_id: recordId, p_full_name: null, p_phone: null, p_email: null,
    });
    assert.equal(clash.data.ok, false, 'staff creation honors the same-patient constraint');
    assert.equal(clash.data.code, 'conflict');

    // A disjoint slot keeps working for the same record.
    const disjoint = await staff.rpc('staff_create_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: slotD.start,
      p_patient_record_id: recordId, p_full_name: null, p_phone: null, p_email: null,
    });
    assert.equal(disjoint.data.ok, true, `a disjoint slot keeps working for the same record: ${JSON.stringify(disjoint.data)}`);

    // Unlinked legacy-style row on the free doctor/portion of the grid,
    // overlapping the first (record) reservation but nothing on DOCTOR2 yet.
    const unlinked = await service.from('appointments').insert({
      full_name: person.fullName, phone: person.phone, service: SERVICE2, doctor: DOCTOR2,
      appointment_date: day, appointment_time: toAmPm(cairoTime(slotB.start)), status: 'confirmed',
      starts_at: slotB.start, duration_minutes: 30, buffer_minutes: 15,
    }).select('id').single();
    assert.ifError(unlinked.error);

    const link = await staff.rpc('link_appointment_to_patient', {
      p_appointment_id: unlinked.data.id, p_patient_record_id: recordId,
    });
    assert.equal(link.data.ok, false, 'linking into an overlapping reservation is refused');
    assert.equal(link.data.code, 'conflict');

    // Move the unlinked row into the record's gap (between the record's
    // reservations), then linking succeeds cleanly.
    const move = await staff.rpc('staff_reschedule', { p_id: unlinked.data.id, p_start: slotC.start });
    assert.equal(move.data.ok, true, 'the gap slot accepts the move', JSON.stringify(move.data));
    const relink = await staff.rpc('link_appointment_to_patient', {
      p_appointment_id: unlinked.data.id, p_patient_record_id: recordId,
    });
    assert.equal(relink.data.ok, true, 'safely disjoint appointments can still be linked explicitly');
  });

  test('concurrency: two same-person attempts yield at most one confirmed appointment', async () => {
    const day = addDays(cairoToday(), 28);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE2, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 1);
    const slot = listing.slots.at(-1);

    const racer = { fullName: 'Repeat Racer', phone: FIXTURE_PHONE(43) };
    const [r1, r2] = await Promise.all([
      anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE2, p_start: slot.start,
        p_full_name: racer.fullName, p_phone: racer.phone, p_email: null, p_notes: null,
      }),
      anon2.rpc('book_appointment', {
        p_doctor: DOCTOR2, p_service: SERVICE2, p_start: slot.start,
        p_full_name: racer.fullName, p_phone: racer.phone, p_email: null, p_notes: null,
      }),
    ]);
    assert.ifError(r1.error);
    assert.ifError(r2.error);
    assert.deepEqual(
      [r1.data.ok, r2.data.ok].sort(),
      [false, true],
      'exactly one same-person reservation wins the instant',
    );
    const loser = r1.data.ok ? r2.data : r1.data;
    assert.equal(loser.code, 'conflict');

    const { data: rows, error } = await service
      .from('appointments')
      .select('id, starts_at, patient_record_id')
      .eq('status', 'confirmed')
      .eq('starts_at', slot.start);
    assert.ifError(error);
    assert.equal(rows.length, 1, 'one confirmed row at that instant');
    assert.ok(rows[0].patient_record_id, 'the winner is linked to the person record');
    const identity = await service.from('patient_records').select('phone,full_name').eq('id', rows[0].patient_record_id).single();
    assert.ifError(identity.error);
    assert.equal(identity.data.phone, `${STORED_PHONE_PREFIX}43`, 'the phone-keyed concurrent identity is persisted once in canonical local form');
  });

  test('phone+e-mail repeats are identified without merging; phone alone never blocks', async () => {
    const day = addDays(cairoToday(), 29);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE2, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length >= 4, 'precondition: enough grid slots');
    const slotA = listing.slots[0];
    const slotA15 = slotAt(listing, slotA.start, 15);
    const isolated = slotAt(listing, slotA.start, SERVICE2_SPAN + 15);
    assert.ok(slotA15 && isolated, 'grid yields the required offsets');

    // Different names, same phone, same e-mail: the records stay distinct and
    // are surfaced for review, but the overlapping same-person repeat is
    // refused before the appointment is stored.
    const sharedEmail = `repeat-${RUN_TAG}@example.com`;
    const firstRepeat = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE2, p_start: slotA.start,
      p_full_name: 'Mustafa Primary', p_phone: FIXTURE_PHONE(44), p_email: sharedEmail, p_notes: null,
    });
    assert.equal(firstRepeat.data.ok, true, 'precondition: the first booking confirms');

    const repeat = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: slotA15.start,
      p_full_name: 'Mustafa Repeat', p_phone: FIXTURE_PHONE(44), p_email: sharedEmail, p_notes: null,
    });
    assert.equal(repeat.data.ok, false, 'same normalized phone AND e-mail blocks the overlapping repeat');
    assert.equal(repeat.data.code, 'conflict');

    // Phone alone: two distinct people, same phone, no e-mail -> both confirm.
    const soloNoEmail = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE2, p_start: isolated.start,
      p_full_name: 'Phone Family B', p_phone: FIXTURE_PHONE(45), p_email: null, p_notes: null,
    });
    assert.equal(soloNoEmail.data.ok, true, 'precondition: the second person books the instant');
    const differentPerson = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR2, p_service: SERVICE2, p_start: isolated.start,
      p_full_name: 'Phone Family A', p_phone: FIXTURE_PHONE(45), p_email: null, p_notes: null,
    });
    assert.equal(differentPerson.data.ok, true, 'a shared phone alone must not block distinct records');

    // The ambiguous "Mustafa" attempt produced two records + a candidate
    // review (never auto-merged), even though the repeat was refused.
    const { data: mustafaRecords, error: mustafaErr } = await service
      .from('patient_records')
      .select('id, full_name, phone')
      .in('full_name', ['Mustafa Primary', 'Mustafa Repeat']);
    assert.ifError(mustafaErr);
    assert.equal(mustafaRecords.length, 2, 'phone repeats stay on distinct records (no merge)');
    assert.equal(new Set(mustafaRecords.map((record) => record.phone)).size, 1, 'phone variants are normalized consistently at storage');
    const names = new Set(mustafaRecords.map((r) => r.full_name));
    assert.ok(names.has('Mustafa Primary') && names.has('Mustafa Repeat'), 'both records persist with their names');

    const { data: reviews, error: reviewsErr } = await service
      .from('patient_candidate_reviews')
      .select('id, patient_record_id, candidate_patient_record_id, status');
    assert.ifError(reviewsErr);
    const related = reviews.filter(
      (r) => mustafaRecords.some((m) => m.id === r.patient_record_id)
          && mustafaRecords.some((m) => m.id === r.candidate_patient_record_id),
    );
    assert.ok(related.length >= 1, 'the ambiguous match still surfaces an explicit review');
  });
});
