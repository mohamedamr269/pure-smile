// Integration tests for instant self-service appointment booking (issue #1).
//
// They exercise externally visible behavior through the public booking APIs
// (anon role) and the staff panel APIs (authenticated employees) against an
// isolated Supabase stack with controlled schedule data.
//
// STATE-PRESERVATION CONTRACT (remote-if-linked or local): this suite is
// written to leave the target project as it found it.
//   * It SNAPSHOTS the exact prior values of everything it may touch — the
//     fixture service row (duration/buffer), doctor_services eligibility and
//     doctor_weekly_hours rows for the two fixture doctors, and any
//     schedule_exceptions rows for the fixture doctor — and restores them in
//     `after()`, even when tests fail.
//   * Restoration is row-addressed (primary/composite keys), not
//     pattern-based: only rows the suite itself created are deleted, and no
//     whole table or doctor's configuration is ever wiped.
//   * Appointments/tokens are scoped to this run's UNIQUE fixture phone
//     prefix; auth users are created under this run's UNIQUE e-mail
//     namespace (`clinic-test.local`) and only users created by THIS process
//     are deleted.
//   * Residual limitation: after an abrupt process crash mid-suite, the
//     process cannot finish restoration; leftover fixture rows are made
//     obviously unique (per-run phone prefix / e-mail run tag / reason
//     markers) so an operator can find them, but they are not self-healing.
//     The window between snapshot and restore is kept as short as the
//     behavior under test allows.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL            - e.g. http://127.0.0.1:54321 from `supabase start`
//   SUPABASE_TEST_SERVICE_KEY    - that stack's service key (print service_role)
//   SUPABASE_TEST_ANON_KEY       - that stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD - password for the staff user created by the suite
//
// If the test environment is not configured, every test is skipped with a
// clear prerequisite message; skipped is reported as skipped — never as a
// pass.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const DB_URL = process.env.SUPABASE_TEST_DB_URL;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const tested = Boolean(URL && SERVICE_KEY && ANON_KEY);

// --- Isolated-local-Sql seam (same pattern as the readable-identifiers suite) --
//
// A handful of behaviors cannot be exercised through the RPC/REST surface:
// the *exact* instant boundary of the 3-hour cancellation window (issue #33).
// They run against the project's own local Postgres container via psql, and
// only when the test stack targets loopback; never a remote/hosted project.
const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const dbHost = (() => {
  try {
    return new globalThis.URL(DB_URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const dbLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(dbHost);

/** Pure gate for the isolated-local-SQL seam: both the Supabase API URL and
 * the psql DB URL must target loopback, the API URL must address the
 * configured local project's API port (never a hosted project), and the
 * project id plus both ports must be configured. Pure on purpose so a
 * focused test exercises it without any stack or network. */
const localSqlGate = ({ apiUrl, dbUrl, projectId, apiPort, dbPort }) => {
  const onLoopback = (host) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  const parse = (value, pick) => {
    try {
      return pick(new globalThis.URL(value ?? 'about:blank'));
    } catch {
      return null;
    }
  };
  const apiHost = parse(apiUrl, (u) => u.hostname);
  const apiPortSeen = parse(apiUrl, (u) => String(u.port || ''));
  const dbUrlHost = parse(dbUrl, (u) => u.hostname);
  const dbUrlPortSeen = parse(dbUrl, (u) => String(u.port || ''));
  return Boolean(
    apiUrl && dbUrl
    && onLoopback(apiHost) && onLoopback(dbUrlHost)
    && apiPort && dbPort && projectId
    && apiPortSeen === String(apiPort)
    && dbUrlPortSeen === String(dbPort)
  );
};

// Focused guard test: pure, runs without any configured stack, and documents
// exactly when the local-SQL seam is allowed to exist (loopback-only, on the
// configured local project's API port). The race/boundary tests below are
// additionally gated by `localSqlReady`, so a mixed/misconfigured env (e.g. a
// hosted SUPABASE_TEST_URL with local psql vars) can never reach them.
test('isolated-local-SQL gate refuses non-loopback or non-project targets (issue #33 harness guard)', () => {
  const good = {
    apiUrl: 'http://127.0.0.1:54321',
    dbUrl: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    projectId: 'demo_project-1',
    apiPort: 54321,
    dbPort: 54322,
  };
  assert.equal(localSqlGate(good), true);
  // A hosted/remote API URL is never local-SQL eligible…
  assert.equal(localSqlGate({ ...good, apiUrl: 'https://clinic-hosted.supabase.co' }), false);
  // …even with a loopback-shaped DB URL alongside it.
  assert.equal(localSqlGate({ ...good, apiUrl: 'http://10.0.0.5:54321' }), false);
  // The API URL must address the configured local project's API port.
  assert.equal(localSqlGate({ ...good, apiUrl: 'http://127.0.0.1:54399' }), false);
  // The psql DB URL must target loopback too.
  assert.equal(localSqlGate({ ...good, dbUrl: 'postgresql://postgres:postgres@10.0.0.5:54322/postgres' }), false);
  // Both endpoints must be configured at all.
  assert.equal(localSqlGate({ ...good, dbUrl: null }), false);
  assert.equal(localSqlGate({ ...good, apiUrl: null }), false);
});

const supabaseConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/config.toml');
const supabaseConfig = readFileSync(supabaseConfigPath, 'utf8');
const supabaseProjectId = supabaseConfig.match(/^project_id\s*=\s*"([^"]+)"/m)?.[1];
const configSectionPort = (section) => {
  const sectionStart = supabaseConfig.indexOf(`[${section}]`);
  if (sectionStart < 0) return null;
  const nextSectionStart = supabaseConfig.indexOf('\n[', sectionStart + section.length + 2);
  const sectionText = supabaseConfig.slice(sectionStart, nextSectionStart < 0 ? undefined : nextSectionStart);
  const port = sectionText?.match(/^port\s*=\s*(\d+)/m)?.[1];
  return port ? Number(port) : null;
};
const supabaseApiPort = configSectionPort('api');
const supabaseDbPort = configSectionPort('db');

const localSqlReady = localSqlGate({
  apiUrl: URL,
  dbUrl: DB_URL,
  projectId: supabaseProjectId,
  apiPort: supabaseApiPort,
  dbPort: supabaseDbPort,
});

/** Runs one psql transaction inside the project's own local Postgres container. */
const runLocalSql = (sql) => {
  assert.ok(loopback, 'SUPABASE_TEST_URL must point to a loopback Supabase API');
  assert.equal(new globalThis.URL(URL).port, String(supabaseApiPort), 'SUPABASE_TEST_URL must target this local Supabase project');
  assert.ok(DB_URL && dbLoopback, 'SUPABASE_TEST_DB_URL must point to an isolated loopback Supabase database');
  assert.equal(new globalThis.URL(DB_URL).port, String(supabaseDbPort), 'SUPABASE_TEST_DB_URL must target this local Supabase project');
  assert.ok(supabaseProjectId && /^[A-Za-z0-9_-]+$/.test(supabaseProjectId), 'Supabase local project_id must be configured');
  assert.ok(supabaseApiPort && supabaseDbPort, 'Supabase local API and database ports must be configured');
  try {
    return execFileSync('docker', [
      'exec', '-i', `supabase_db_${supabaseProjectId}`, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
    ], { encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    throw new Error(`Supabase local SQL test command failed: ${String(error.stderr || error.message || '').trim()}`);
  }
};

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

// Render a moment's Cairo wall-clock time (HH:MM) for assertions.
const cairoTime = (isoInstant) => {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(isoInstant)).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute}`;
};

const timeOf = (label) => {
  const [h, m] = label.split(':').map(Number);
  return h * 60 + m;
};

/**
 * Absolute instant whose Africa/Cairo wall clock reads exactly
 * dateStr@hh:mm. Cairo is UTC+2 with UTC+3 DST windows, so both offsets are
 * tried and format-verified against the wall clock (same helper the
 * schedule-to-booking suite uses).
 */
const instantForCairoWall = (dateStr, hh, mm) => {
  const padded = (n) => String(n).padStart(2, '0');
  const matchesCairoWall = (ms) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}` === dateStr
      && Number(parts.hour) === hh && Number(parts.minute) === mm;
  };
  for (const offsetMinutes of [120, 180]) {
    const ms = Date.parse(`${dateStr}T${padded(hh)}:${padded(mm)}:00Z`) - offsetMinutes * 60_000;
    if (matchesCairoWall(ms)) return new Date(ms).toISOString();
  }
  throw new Error(`cannot resolve Cairo wall time ${dateStr} ${padded(hh)}:${padded(mm)}`);
};

const describeHelper = tested ? describe : describe.skip;

describeHelper('online booking (issue #1) against isolated Supabase', () => {
  let service;
  let anon;
  let anon2;
  let staff;
  let appServer;
  let appBooking;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  const DOCTOR = 'dr-mariam-ahmed';
  const QUIET_DOCTOR = 'dr-omar-hassan'; // has no weekly hours: not published
  const SERVICE = 'teeth-cleaning';
  let PRICING_SERVICE = null;
  const touchedPriceServices = new Set([SERVICE]);
  const SPAN = 40; // fixture service duration (30) + fixture buffer (10)

  // Expected ends_at: start + duration + buffer, computed by the
  // appointments_ensure_ends_at trigger (never by the client).
  const expectedEndsAt = (startIso) =>
    new Date(new Date(startIso).getTime() + SPAN * 60_000).toISOString();


  // Per-run unique identifiers: no collisions with pre-existing
  // appointments/accounts, and leftovers after a crash are findable.
  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Digits-only, unique per run: safe against any phone-format validation and
  // trivially attributable to this run after a crash.
  const PHONE_PREFIX = `+2010${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const STORED_PHONE_PREFIX = `0${PHONE_PREFIX.replace(/\D/g, '').slice(2)}`;
  /** Valid 11-digit Egyptian national phone, unique to this isolated test run. */
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const STAFF_EMAIL = `booking-staff-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `booking-plain-${RUN_TAG}@clinic-test.local`;

  // Per-run bookkeeping.
  const createdUserIds = [];
  let suiteErrors = [];
  // Cairo dates the suite inserts schedule exceptions on (cleanup targets).
  const suiteExceptionDates = new Set();

  const tokenFor = () => crypto.randomBytes(32).toString('base64url');
  const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

  // Exact pre-suite state of everything this suite may mutate.
  let snapshot = null;

  const snapshotState = async () => {
    const [svc, prices, elig, weekly, exc] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').eq('slug', SERVICE).maybeSingle(),
      service.from('services').select('slug, price_egp').eq('is_active', true),
      service.from('doctor_services').select('*').in('doctor_slug', [DOCTOR, QUIET_DOCTOR]),
      service.from('doctor_weekly_hours').select('*').in('doctor_slug', [DOCTOR, QUIET_DOCTOR]),
      service.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
    ]);
    assert.ifError(svc.error);
    assert.ifError(elig.error);
    assert.ifError(weekly.error);
    assert.ifError(exc.error);
    return {
      serviceRow: svc.data,
      servicePrices: prices.data ?? [],
      eligibility: elig.data ?? [],
      weeklyHours: weekly.data ?? [],
      exceptions: exc.data ?? [],
    };
  };

  /** Tokens are removed only for appointments owned by this suite's phone prefix. */
  const cleanupOwnedAppointments = async () => {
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
    const appt = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(appt.error);
    const patients = await service.from('patient_records').delete().like('phone', `${STORED_PHONE_PREFIX}%`);
    assert.ifError(patients.error);
  };

  /** Remove only weekly-hours rows (fixture doctors) that the suite created. */
  const restoreWeeklyHours = async () => {
    const keep = new Set((snapshot?.weeklyHours ?? []).map((r) => r.id));
    const { data: current, error: curErr } = await service
      .from('doctor_weekly_hours')
      .select('id')
      .in('doctor_slug', [DOCTOR, QUIET_DOCTOR]);
    assert.ifError(curErr);
    const removeIds = (current ?? []).map((r) => r.id).filter((id) => !keep.has(id));
    if (removeIds.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', removeIds);
      assert.ifError(del.error);
    }
    // Pre-existing rows were never deleted, so re-inserting is only needed
    // when the suite's tests removed them mid-run (they re-create what they
    // delete inside try/finally, but `after` is the last line of defense).
    const existing = new Set((current ?? []).map((r) => r.id));
    const missing = (snapshot?.weeklyHours ?? []).filter((r) => !existing.has(r.id));
    if (missing.length > 0) {
      const ins = await service.from('doctor_weekly_hours').insert(
        missing.map(({ id, ...rest }) => rest),
      );
      assert.ifError(ins.error);
    }
  };

  /** Remove only eligibility pairs (fixture doctors) that the suite created. */
  const restoreEligibility = async () => {
    const prior = new Set(
      (snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`),
    );
    const { data: current, error: curErr } = await service
      .from('doctor_services')
      .select('doctor_slug, service_slug')
      .in('doctor_slug', [DOCTOR, QUIET_DOCTOR]);
    assert.ifError(curErr);
    const toRemove = (current ?? []).filter((r) => !prior.has(`${r.doctor_slug}|${r.service_slug}`));
    for (const pair of toRemove) {
      const del = await service
        .from('doctor_services')
        .delete()
        .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
      assert.ifError(del.error);
    }
    // Pricing tests may change an existing override as well as add an
    // eligibility pair. Restore the original override values exactly.
    for (const priorRow of snapshot?.eligibility ?? []) {
      const restore = await service.from('doctor_services')
        .update({ price_egp: priorRow.price_egp ?? null })
        .match({ doctor_slug: priorRow.doctor_slug, service_slug: priorRow.service_slug });
      assert.ifError(restore.error);
    }
  };

  /**
   * Remove only exceptions at the Cairo dates this suite inserted, and only
   * rows the suite created (pre-existing rows keep their snapshot ids and are
   * never deleted). Never wipes all exceptions for the doctor.
   */
  const restoreExceptions = async (suiteDates) => {
    if (suiteDates.size === 0) return;
    const keep = new Set((snapshot?.exceptions ?? []).map((r) => r.id));
    const { data: current, error: curErr } = await service
      .from('schedule_exceptions')
      .select('id')
      .eq('doctor_slug', DOCTOR)
      .in('exception_date', [...suiteDates]);
    assert.ifError(curErr);
    const removeIds = (current ?? []).map((r) => r.id).filter((id) => !keep.has(id));
    if (removeIds.length > 0) {
      const del = await service.from('schedule_exceptions').delete().in('id', removeIds);
      assert.ifError(del.error);
    }
    // If a pre-existing row guarded a tracked date and a test removed it,
    // restore it from the snapshot.
    const existing = new Set((current ?? []).map((r) => r.id));
    const missing = (snapshot?.exceptions ?? []).filter(
      (r) => suiteDates.has(r.exception_date) && !existing.has(r.id),
    );
    if (missing.length > 0) {
      const ins = await service.from('schedule_exceptions').insert(
        missing.map(({ id, ...rest }) => rest),
      );
      assert.ifError(ins.error);
    }
  };

  before(async () => {
    // Load the production browser bindings through Vite's transform pipeline,
    // pointed only at this isolated local stack. This exercises the exact
    // catalog/slot/booking functions the patient page calls, rather than
    // recreating those requests with a test-only Supabase client.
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

    // Snapshot BEFORE touching anything, so `after()` can restore exactly.
    snapshot = await snapshotState();

    // Pick a second active service for the #85 multi-service quote case. Add
    // it to this fixture doctor only when it is not already offered; the
    // snapshot/restore helpers remove only that test-created pair.
    const secondServiceResult = await service.from('services')
      .select('slug, duration_minutes, buffer_minutes')
      .eq('is_active', true)
      .not('duration_minutes', 'is', null)
      .not('buffer_minutes', 'is', null)
      .neq('slug', SERVICE)
      .limit(1)
      .maybeSingle();
    assert.ifError(secondServiceResult.error);
    PRICING_SERVICE = secondServiceResult.data?.slug ?? null;
    if (PRICING_SERVICE) {
      touchedPriceServices.add(PRICING_SERVICE);
      const addPair = await service.from('doctor_services').upsert(
        { doctor_slug: DOCTOR, service_slug: PRICING_SERVICE },
        { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
      );
      assert.ifError(addPair.error);
    }

    // Sweep only auth users previously created by THIS suite (its own
    // namespace); the current run's e-mails are already unique.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^booking-(staff|plain)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    // Temporary fixture values (explicitly configured duration, buffer, and 0 price for unpriced tests).
    // Install each weekday independently. A single duplicate in a bulk insert
    // would roll back fixture hours for every other weekday.
    const upd = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 0 }).eq('slug', SERVICE);
    assert.ifError(upd.error);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    // The "booking stays disabled until published" test needs QUIET_DOCTOR to
    // pass the doctor/service checks and fail only on the missing weekly
    // hours. Eligibility is a fixture value here and is restored by the
    // snapshot mechanism (restoreEligibility) in `after()`.
    const eligQuiet = await service.from('doctor_services').upsert(
      { doctor_slug: QUIET_DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(eligQuiet.error);

    const rows = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    }));
    for (const row of rows) {
      const alreadyInstalled = (snapshot?.weeklyHours ?? []).some(
        (w) => w.doctor_slug === row.doctor_slug &&
               w.weekday === row.weekday &&
               w.starts_at_local === row.starts_at_local &&
               w.ends_at_local === row.ends_at_local,
      );
      if (!alreadyInstalled) {
        const ins = await service.from('doctor_weekly_hours').insert(row);
        assert.ifError(ins.error);
      }
    }
  });

  after(async () => {
    suiteErrors = [];
    const track = async (name, fn) => {
      try {
        await fn();
      } catch (e) {
        suiteErrors.push(`${name}: ${e?.message ?? e}`);
      }
    };
    if (service) {
      // Order matters: tokens -> appointments -> exceptions -> hours -> eligibility -> service.
      await track('appointments+tokens', () => cleanupOwnedAppointments());
      await track('exceptions', () => restoreExceptions(suiteExceptionDates));
      await track('weekly hours', () => restoreWeeklyHours());
      await track('eligibility', () => restoreEligibility());
      if (snapshot?.serviceRow) {
        await track('service duration/buffer/price', () => service
          .from('services')
          .update({
            duration_minutes: snapshot.serviceRow.duration_minutes,
            buffer_minutes: snapshot.serviceRow.buffer_minutes,
            price_egp: snapshot.serviceRow.price_egp,
          })
          .eq('slug', SERVICE)
          .then((r) => { assert.ifError(r.error); }));
      }
      for (const slug of touchedPriceServices) {
        const previous = (snapshot?.servicePrices ?? []).find((row) => row.slug === slug);
        if (previous) {
          await track(`service price ${slug}`, () => service.from('services')
            .update({ price_egp: previous.price_egp })
            .eq('slug', slug)
            .then((r) => { assert.ifError(r.error); }));
        }
      }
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
      console.error(`[booking tests] restoration problems (fixture values ${PHONE_PREFIX} / ${RUN_TAG}):`,
        suiteErrors);
    }
  });

  test('pricing: base fallback, doctor override, multi-service quote, changed-price reconfirmation, and immutable snapshots (#85)', async (t) => {
    if (!PRICING_SERVICE) {
      t.skip('requires a second active service with explicit duration and buffer for the multi-service quote');
      return;
    }

    const basePrice = 125;
    const secondPrice = 275;
    const overridePrice = 225;
    const doctorPair = (serviceSlug) => service.from('doctor_services')
      .update({ price_egp: null })
      .match({ doctor_slug: DOCTOR, service_slug: serviceSlug });

    const baseUpdate = await service.from('services').update({ price_egp: basePrice }).eq('slug', SERVICE);
    assert.ifError(baseUpdate.error);
    const secondUpdate = await service.from('services').update({ price_egp: secondPrice }).eq('slug', PRICING_SERVICE);
    assert.ifError(secondUpdate.error);
    const clearPrimaryOverride = await doctorPair(SERVICE);
    assert.ifError(clearPrimaryOverride.error);
    const clearSecondOverride = await doctorPair(PRICING_SERVICE);
    assert.ifError(clearSecondOverride.error);

    const fallback = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE] });
    assert.ifError(fallback.error);
    assert.equal(fallback.data.ok, true);
    assert.equal(Number(fallback.data.total_price_egp), basePrice);

    const override = await service.from('doctor_services').update({ price_egp: overridePrice })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(override.error);
    const overridden = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE] });
    assert.ifError(overridden.error);
    assert.equal(Number(overridden.data.total_price_egp), overridePrice);

    const multi = await anon.rpc('booking_price_quote', {
      p_doctor: DOCTOR, p_services: [SERVICE, PRICING_SERVICE],
    });
    assert.ifError(multi.error);
    assert.equal(multi.data.ok, true);
    assert.equal(Number(multi.data.total_price_egp), overridePrice + secondPrice);
    assert.deepEqual(multi.data.items.map((item) => Number(item.price_egp)), [overridePrice, secondPrice]);

    const clearOverrideForUnset = await doctorPair(SERVICE);
    assert.ifError(clearOverrideForUnset.error);
    const unprice = await service.from('services').update({ price_egp: null }).eq('slug', SERVICE);
    assert.ifError(unprice.error);
    const unpricedQuote = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE] });
    assert.ifError(unpricedQuote.error);
    assert.equal(unpricedQuote.data.total_price_egp, null, 'unset price is not treated as free');

    const slotResult = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_day: addDays(cairoToday(), 3),
    });
    assert.ifError(slotResult.error);
    assert.equal(slotResult.data.ok, true);
    assert.ok(slotResult.data.slots.length > 0, 'fixture must expose at least one future slot');
    const start = slotResult.data.slots[0].start;
    const refused = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_start: start,
      p_full_name: 'Pricing Test Patient', p_phone: FIXTURE_PHONE(85),
      p_email: `pricing-${RUN_TAG}@clinic-test.local`, p_notes: null, p_total_price_egp: 0,
    });
    assert.ifError(refused.error);
    assert.equal(refused.data.ok, false);
    assert.equal(refused.data.code, 'price_not_set');

    const restoreBaseForBooking = await service.from('services').update({ price_egp: basePrice }).eq('slug', SERVICE);
    assert.ifError(restoreBaseForBooking.error);
    const changedPrice = await service.from('doctor_services').update({ price_egp: overridePrice })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(changedPrice.error);
    const staleQuote = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_start: start,
      p_full_name: 'Pricing Test Patient', p_phone: FIXTURE_PHONE(85),
      p_email: `pricing-${RUN_TAG}@clinic-test.local`, p_notes: null, p_total_price_egp: basePrice,
    });
    assert.ifError(staleQuote.error);
    assert.equal(staleQuote.data.ok, false);
    assert.equal(staleQuote.data.code, 'price_changed');
    assert.equal(Number(staleQuote.data.total_price_egp), overridePrice);

    const confirmed = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_start: start,
      p_full_name: 'Pricing Test Patient', p_phone: FIXTURE_PHONE(85),
      p_email: `pricing-${RUN_TAG}@clinic-test.local`, p_notes: null, p_total_price_egp: overridePrice,
    });
    assert.ifError(confirmed.error);
    assert.equal(confirmed.data.ok, true);
    assert.equal(Number(confirmed.data.total_price_egp), overridePrice);

    const snapshotBeforeCatalogEdit = await service.from('appointments')
      .select('total_price_egp, appointment_services(price_egp)')
      .eq('id', confirmed.data.id)
      .single();
    assert.ifError(snapshotBeforeCatalogEdit.error);
    assert.equal(Number(snapshotBeforeCatalogEdit.data.total_price_egp), overridePrice);
    assert.deepEqual(snapshotBeforeCatalogEdit.data.appointment_services.map((item) => Number(item.price_egp)), [overridePrice]);

    const changeCatalog = await service.from('services').update({ price_egp: 999 }).eq('slug', SERVICE);
    assert.ifError(changeCatalog.error);
    const snapshotAfterCatalogEdit = await service.from('appointments')
      .select('total_price_egp, appointment_services(price_egp)')
      .eq('id', confirmed.data.id)
      .single();
    assert.ifError(snapshotAfterCatalogEdit.error);
    assert.equal(Number(snapshotAfterCatalogEdit.data.total_price_egp), overridePrice);
    assert.deepEqual(snapshotAfterCatalogEdit.data.appointment_services.map((item) => Number(item.price_egp)), [overridePrice]);

    // Same doctrine for the OVERRIDE: editing doctor_services.price_egp also
    // never rewrites a committed snapshot.
    const changeOverride = await service.from('doctor_services').update({ price_egp: 777 })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(changeOverride.error);
    const snapshotAfterOverrideEdit = await service.from('appointments')
      .select('total_price_egp, appointment_services(price_egp)')
      .eq('id', confirmed.data.id)
      .single();
    assert.ifError(snapshotAfterOverrideEdit.error);
    assert.equal(
      Number(snapshotAfterOverrideEdit.data.total_price_egp), overridePrice,
      'a doctor-override edit never touches committed snapshots',
    );
    assert.deepEqual(
      snapshotAfterOverrideEdit.data.appointment_services.map((item) => Number(item.price_egp)),
      [overridePrice],
    );
  });

  test('a committed admin price edit cannot slip between quote revalidation and the booking write (#85 serialization)', { skip: localSqlReady ? false : 'requires SUPABASE_TEST_DB_URL pointing at the loopback Supabase database' }, async (t) => {
    // Deterministic write race on the isolated loopback Postgres (psql seam).
    // Phase 1 holds an UNCOMMITTED `services.price_egp` edit (999) while a
    // booking with the accepted quote 125 starts: with the catalog lock
    // protocol the booking BLOCKS on that exact row before it reads any
    // price (observed via pg_stat_activity's Lock wait), then confirms at
    // 125 once the holder rolls back. Phase 2 repeats the hold but COMMITS:
    // the blocked booking must re-read the fresh price and refuse with
    // `price_changed` (total 999) and create NO appointment. Under the
    // pre-fix code prices were read with unlocked MVCC reads: the booking
    // never blocked and would confirm silently at the stale 125 in phase 2.
    const day = addDays(cairoToday(), 3);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE], p_day: day,
    });
    assert.ifError(listing.error);
    assert.equal(listing.ok, true);
    if (listing.slots.length < 2) {
      t.skip('needs two future slots, one per phase');
      return;
    }

    // Self-contained pricing state for both phases: base 125, no override.
    const setBase = await service.from('services').update({ price_egp: 125 }).eq('slug', SERVICE);
    assert.ifError(setBase.error);
    const clearOverride = await service.from('doctor_services').update({ price_egp: null })
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE });
    assert.ifError(clearOverride.error);
    const sanity = await anon.rpc('booking_price_quote', { p_doctor: DOCTOR, p_services: [SERVICE] });
    assert.ifError(sanity.error);
    assert.equal(Number(sanity.data.total_price_egp), 125);

    // The catalog-price holder: a loopback psql transaction takes an
    // uncommitted row write on the exact services row the booking must lock.
    // The transaction is held OPEN until the test itself decides the outcome:
    // the terminal statement is written to the holder's still-open stdin only
    // AFTER the blocked booking has been observed, so the observation window
    // is unbounded. (A fixed-duration holder raced the booking's arrival: a
    // slow first REST call could reach Postgres after the holder closed and
    // make the wait fail spuriously — the failure seen at the phase-1 wait.)
    let activeHolder = null;
    const spawnPriceHolder = () => {
      const child = spawn('docker', [
        'exec', '-i', `supabase_db_${supabaseProjectId}`, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      const holderOutput = [];
      const holderClosed = new Promise((resolveClose) => child.on('close', () => resolveClose()));
      const holderLocked = new Promise((resolveReady, rejectReady) => {
        child.stdout.on('data', (chunk) => {
          holderOutput.push(String(chunk));
          if (/PRICE_LOCKED/.test(holderOutput.join(''))) resolveReady();
        });
        child.stderr.on('data', (chunk) => holderOutput.push(String(chunk)));
        child.on('error', rejectReady);
        setTimeout(() => rejectReady(new Error(`price holder never locked the catalog row: ${holderOutput.join('')}`)), 20_000);
      });
      child.stdin.write(
        `begin;\n` +
        `update public.services set price_egp = 999 where slug = '${SERVICE}';\n` +
        `\\echo PRICE_LOCKED\n`,
      );
      // The terminal statement is deliberately NOT sent yet: writing it here
      // would reproduce the release race this protocol removes.
      return {
        child, holderClosed, holderLocked,
        release: (terminal) => {
          child.stdin.write(`${terminal};\n`);
          child.stdin.end();
          return holderClosed;
        },
        abort: () => {
          // Best-effort cleanup on failure paths: release the row lock and
          // end the session even when the test aborts mid-wait.
          try {
            child.stdin.write('rollback;\n');
            child.stdin.end();
          } catch {
            // stdin already gone; killing below is the fallback.
          }
          child.kill();
        },
      };
    };

    // Deterministic sequencing: only proceed once the booking RPC is really
    // parked ON the locked catalog row (wait_event = 'Lock') — proving the
    // lock happens BEFORE any price read — while the holder has not yet
    // released. The PostgREST-side query text is wrapped (the function name
    // is not reliably greppable), so match on the wait event itself: with
    // single-threaded suites no other session can block on a row here. The
    // holder keeps the row locked until AFTER this observation, so the
    // booking cannot slip past it.
    //
    // The wait is ONE bounded server-side loop (50ms in-Postgres polling
    // granularity) instead of repeated `docker exec` probes: spawning a new
    // psql for every poll can itself outrun the booking — the anon SQL role
    // carries `statement_timeout = 3s`, and slow spawn cycles have starved
    // the observation long enough for the parked booking to be canceled
    // (`57014`) mid-wait. Server-side polling removes that latency.
    const waitForBookingBlockedOnCatalog = async () => {
      const out = runLocalSql(
        `do $price_race_waiter$
         declare
           dead timestamptz := clock_timestamp() + interval '19 seconds';
         begin
           loop
             exit when exists (
               select 1
                 from pg_stat_activity
                where state = 'active'
                  and wait_event_type = 'Lock'
                  and wait_event in ('transactionid', 'tuple')
             ) or clock_timestamp() >= dead;
             perform pg_sleep(0.05);
           end loop;
         end;
         $price_race_waiter$;\n` +
        `select 'PRICE_WAITERS=' || count(*)\n` +
        `  from pg_stat_activity\n` +
        ` where state = 'active'\n` +
        `   and wait_event_type = 'Lock'\n` +
        `   and wait_event in ('transactionid', 'tuple');\n`,
      );
      const match = out.match(/PRICE_WAITERS=(\d+)/);
      if (!(match && Number(match[1]) >= 1)) {
        assert.fail('the booking never blocked on the locked catalog price row');
      }
    };

    // Warm the REST path before each phase: the Kong → PostgREST → pool ramp
    // can take seconds on a first call, which must never land inside the
    // held-lock window (again the anon role's 3s statement_timeout). A
    // read-only quote probe warms exactly the route the booking uses and
    // changes nothing about what the race proves.
    const warmRestBookingPath = async () => {
      const res = await fetch(`${URL}/rest/v1/rpc/booking_price_quote`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_doctor: DOCTOR, p_services: [SERVICE] }),
      });
      await res.text();
    };

    const bookingArgs = (start, phone, email) => ({
      p_doctor: DOCTOR, p_services: [SERVICE], p_start: start,
      p_full_name: 'Pricing Race Patient', p_phone: phone,
      p_email: email, p_notes: null, p_total_price_egp: 125,
    });

    // Fire the booking against the raw REST surface via fetch (NOT the SDK
    // wrapper): the request must reach the server immediately so the race
    // sequence is deterministic — supabase-js dispatches its first call on
    // this stack with a multi-second lag under this harness, which would
    // let the holder release before the booking even arrives.
    const bookViaRest = async (args) => {
      const res = await fetch(`${URL}/rest/v1/rpc/book_appointment`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      });
      const text = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`booking RPC returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
      }
      // Business results always carry `ok` (success: true; refusal: false +
      // business code). A parsed body without `ok` is a transport/SQL level
      // error — surface the status and body verbatim for diagnosis.
      if (typeof parsed.ok !== 'boolean') {
        throw new Error(`booking RPC failed at the transport/SQL level (HTTP ${res.status}): ${text.slice(0, 300)}`);
      }
      return parsed;
    };

    try {
      // Phase 1: the holder rolls back — the blocked booking must confirm
      // the still-true 125 quote, with untouched fresh snapshots.
      {
        const holder = spawnPriceHolder();
        activeHolder = holder;
        await holder.holderLocked;
        await warmRestBookingPath();
        const pendingBook = bookViaRest(bookingArgs(
          listing.slots[0].start,
          FIXTURE_PHONE(86),
          `pricing-race-86-${RUN_TAG}@clinic-test.local`,
        ));
        // Yield so the fetch is genuinely dispatched before the blocking
        // server-side wait below: execFileSync pins the event loop, and an
        // undispatched request would trivially never appear as a waiter.
        await new Promise((resolveDispatch) => setTimeout(resolveDispatch, 300));
        await waitForBookingBlockedOnCatalog();
        await holder.release('rollback');
        const booked = await pendingBook;
        assert.equal(booked.ok, true, 'a rolled-back price edit must not disturb the booking');
        assert.equal(Number(booked.total_price_egp), 125);
        const snapshot = await service.from('appointments')
          .select('total_price_egp, appointment_services(price_egp)')
          .eq('id', booked.id)
          .single();
        assert.ifError(snapshot.error);
        assert.equal(Number(snapshot.data.total_price_egp), 125);
        assert.deepEqual(snapshot.data.appointment_services.map((item) => Number(item.price_egp)), [125]);
        activeHolder = null;
      }

      // Phase 2: the holder COMMITS 999 — the blocked booking must answer
      // `price_changed` with the fresh server total and create nothing.
      {
        const holder = spawnPriceHolder();
        activeHolder = holder;
        await holder.holderLocked;
        await warmRestBookingPath();
        const pendingBook = bookViaRest(bookingArgs(
          listing.slots[1].start,
          FIXTURE_PHONE(87),
          `pricing-race-87-${RUN_TAG}@clinic-test.local`,
        ));
        // Same dispatch yield as phase 1 (suffix comment differs to avoid
        // duplicate-collapse tooling confusion).
        await new Promise((resolveDispatch) => setTimeout(resolveDispatch, 300));
        await waitForBookingBlockedOnCatalog();
        await holder.release('commit');
        const refused = await pendingBook;
        assert.equal(refused.ok, false);
        assert.equal(refused.code, 'price_changed', 'a committed price edit must refuse the accepted quote');
        assert.equal(Number(refused.total_price_egp), 999);
        assert.deepEqual((refused.items ?? []).map((item) => Number(item.price_egp)), [999]);
        const phantom = await service.from('appointments').select('id').eq('phone', FIXTURE_PHONE(87));
        assert.ifError(phantom.error);
        assert.equal(phantom.data.length, 0, 'a refused reconfirmation never books');
        const phantomPatients = await service.from('patient_records').select('id').eq('phone', FIXTURE_PHONE(87));
        assert.ifError(phantomPatients.error);
        assert.equal(phantomPatients.data.length, 0, 'the refusal happens before any patient write');
        activeHolder = null;
      }
    } finally {
      if (activeHolder) activeHolder.abort();
      const restore = await service.from('services').update({ price_egp: 125 }).eq('slug', SERVICE);
      assert.ifError(restore.error);
    }
  });

  test('automatic booking stays disabled until the schedule is published', async () => {
    const { data, error } = await anon.rpc('available_slots', {
      p_doctor: QUIET_DOCTOR, p_service: SERVICE, p_day: cairoToday(),
    });
    assert.ifError(error);
    assert.equal(data.ok, false);
    assert.equal(data.code, 'not_published');

    // Booking on the unpublished schedule fails too.
    const start = `${addDays(cairoToday(), 5)}T10:00:00Z`;
    const result = await anon.rpc('book_appointment', {
      p_doctor: QUIET_DOCTOR, p_service: SERVICE, p_start: start,
      p_full_name: 'Test Patient', p_phone: FIXTURE_PHONE(51), p_email: null, p_notes: null,
    });
    assert.ifError(result.error);
    assert.equal(result.data.ok, false);
    assert.equal(result.data.code, 'not_published');
  });

  test('schedule generation: weekly hours, 15-minute starts, Cairo time, horizon and lead', async () => {
    const day0 = cairoToday();

    // 30-day horizon: beyond the boundary is refused.
    {
      const forward = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(day0, 31) });
      assert.equal(forward.data.ok, false);
      assert.equal(forward.data.code, 'out_of_range');
      const backward = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(day0, -1) });
      assert.equal(backward.data.code, 'out_of_range');
    }

    const { data: today1, error: err1 } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day0,
    });
    assert.ifError(err1);
    assert.equal(today1.ok, true);
    for (const slot of today1.slots) {
      assert.match(slot.label, /^(0[0-9]|1[0-9]|2[0-3]):(00|15|30|45)$/, '15-minute grid');
      assert.ok(new Date(slot.start).getTime() >= Date.now() + 2 * 3600_000 - 60_000, '2h lead respected');
      assert.equal(cairoTime(slot.start), slot.label, 'Cairo wall clock matches the advertised label');
    }

    // The fixture window opens at 06:00; tomorrow must first offer its exact
    // window start.
    const { data: tomorrow } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(day0, 1),
    });
    assert.equal(tomorrow.ok, true);
    assert.ok(tomorrow.slots.length > 0);
    assert.equal(tomorrow.slots[0].label, '06:00');
    assert.equal(cairoTime(tomorrow.slots[0].start), '06:00');
  });

  test('date-specific exceptions: full-day closure and partial hours', async () => {
    const day0 = cairoToday();
    const closedDay = addDays(day0, 3);
    const limitedDay = addDays(day0, 5);
    suiteExceptionDates.add(closedDay);
    suiteExceptionDates.add(limitedDay);

    const insClosed = await service.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: closedDay, kind: 'closed',
      reason_ar: 'عطلة اختبار', reason_en: `test closure ${RUN_TAG}`,
    });
    assert.ifError(insClosed.error);
    const insHours = await service.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: limitedDay, kind: 'hours',
      starts_at_local: '08:05:00', ends_at_local: '09:00:00',
      reason_ar: '', reason_en: `adjusted hours ${RUN_TAG}`,
    });
    assert.ifError(insHours.error);

    const { data: closed } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: closedDay,
    });
    assert.equal(closed.ok, false, 'a full-day closure produces no availability');
    assert.equal(closed.code, 'closed');
    assert.equal(closed.slots.length, 0);

    const { data: limited } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: limitedDay,
    });
    assert.equal(limited.ok, true);
    assert.ok(limited.slots.length > 0);
    // The window starts mid-grid (08:05); the first bookable start must snap
    // up onto the 15-minute grid (08:15), never 08:05.
    assert.equal(limited.slots[0].label, '08:15', 'mid-grid window start snaps up to the 15-minute grid');
    for (const slot of limited.slots) {
      const minutes = timeOf(slot.label);
      assert.ok(minutes >= 8 * 60 + 15, 'starts are inside the exception window');
      assert.ok(minutes + SPAN <= 9 * 60, 'duration+buffer fits before the exception ends');
    }
  });

  test('mid-grid weekly window still produces 15-minute-grid starts', async () => {
    const day = addDays(cairoToday(), 9);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();

    // Replace this weekday's on-grid window with one starting at 06:07.
    const del = await service.from('doctor_weekly_hours')
      .delete()
      .eq('doctor_slug', DOCTOR)
      .eq('weekday', weekday)
      .eq('starts_at_local', '06:00:00')
      .eq('ends_at_local', '23:59:00');
    assert.ifError(del.error);
    const ins = await service.from('doctor_weekly_hours').insert({
      doctor_slug: DOCTOR, weekday, starts_at_local: '06:07:00', ends_at_local: '09:00:00',
    });
    assert.ifError(ins.error);

    try {
      const { data: listing, error } = await anon.rpc('available_slots', {
        p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
      });
      assert.ifError(error);
      assert.equal(listing.ok, true);
      assert.equal(listing.slots[0].label, '06:15', 'mid-grid weekly start snaps up to the 15-minute grid');
      for (const slot of listing.slots) {
        assert.match(slot.label, /^(0[0-9]|1[0-9]|2[0-3]):(00|15|30|45)$/, 'all starts stay on the grid');
      }
    } finally {
      const restore = await service.from('doctor_weekly_hours').insert({
        doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
      });
      assert.ifError(restore.error);
    }
  });

  test('staff on-hold (pending) appointments reserve capacity', async () => {
    const day = addDays(cairoToday(), 10);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length > 2);
    const slot = listing.slots[2];

    // Staff inserts a tentative hold: pending, but anchored on the timeline.
    const ins = await service.from('appointments').insert({
      full_name: 'Walk-in Hold', phone: FIXTURE_PHONE(13), service: SERVICE, doctor: DOCTOR,
      appointment_date: day, appointment_time: slot.label,
      status: 'pending', starts_at: slot.start, duration_minutes: 30, buffer_minutes: 10,
    });
    assert.ifError(ins.error);

    const { data: afterHold } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(afterHold.ok, true);
    assert.ok(!afterHold.slots.some((s) => s.start === slot.start), 'pending hold is invisible to the public listing');

    const blocked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: slot.start,
      p_full_name: 'Too Late', p_phone: FIXTURE_PHONE(14), p_email: null, p_notes: null,
    });
    assert.ifError(blocked.error);
    assert.equal(blocked.data.ok, false);
    assert.equal(blocked.data.code, 'conflict', 'a pending hold still wins the slot online');

    // Releasing the hold frees the slot again.
    const release = await service.from('appointments').update({ status: 'cancelled' }).eq('phone', FIXTURE_PHONE(13));
    assert.ifError(release.error);
    const { data: freed } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(freed.ok, true);
    assert.ok(freed.slots.some((s) => s.start === slot.start), 'released hold restores availability');
  });

  test('booking confirms instantly; duration+buffer prevents overlaps', async () => {
    const day = addDays(cairoToday(), 6);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.equal(listing.ok, true);
    assert.equal(listing.code, null, 'no exception on this day');
    assert.ok(listing.slots.length > 0);

    const first = listing.slots[0];
    const insideSpan = listing.slots.find((s) => {
      const delta = timeOf(s.label) - timeOf(first.label);
      return delta >= 15 && delta < SPAN;
    });
    assert.ok(insideSpan, 'a 15-minute step inside the reserved span exists in the listing');

    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: first.start,
      p_full_name: 'First Patient', p_phone: FIXTURE_PHONE(2), p_email: null, p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true, 'instant confirmation, no staff queue');

    // ends_at is computed by the database trigger as start + duration + buffer.
    const firstRow = await service
      .from('appointments')
      .select('starts_at, ends_at, duration_minutes, buffer_minutes')
      .eq('id', booked.data.id)
      .maybeSingle();
    assert.ifError(firstRow.error);
    assert.equal(firstRow.data.duration_minutes, 30);
    assert.equal(firstRow.data.buffer_minutes, 10);
    assert.ok(firstRow.data.ends_at, 'trigger computed ends_at on insert');
    assert.equal(
      new Date(firstRow.data.ends_at).getTime(),
      new Date(expectedEndsAt(firstRow.data.starts_at)).getTime(),
      'ends_at = starts_at + duration + buffer (30 + 10 minutes)',
    );

    const loser = await anon2.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: insideSpan.start,
      p_full_name: 'Second Patient', p_phone: FIXTURE_PHONE(3), p_email: null, p_notes: null,
    });
    assert.ifError(loser.error);
    assert.equal(loser.data.ok, false);
    assert.equal(loser.data.code, 'conflict');

    // After the reserved span (duration + buffer) booking works again.
    const after = listing.slots.find((cand) => timeOf(cand.label) >= timeOf(first.label) + SPAN);
    assert.ok(after);
    const third = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: after.start,
      p_full_name: 'Third Patient', p_phone: FIXTURE_PHONE(4), p_email: null, p_notes: null,
    });
    assert.ifError(third.error);
    assert.equal(third.data.ok, true);
  });

  test('patient application bindings book, report conflict, and use self-service with Supabase', async () => {
    const catalog = await appBooking.fetchBookingCatalog();
    assert.ok(catalog, 'the patient app loads its public catalog');
    assert.ok(catalog.eligibility.doctors.includes(DOCTOR));
    assert.ok(catalog.eligibility.services_by_doctor[DOCTOR].includes(SERVICE));

    const targetDay = addDays(cairoToday(), 7);
    const listing = await appBooking.fetchSlots(DOCTOR, SERVICE, targetDay);
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length > 0);

    const slot = listing.slots[0];
    const booked = await appBooking.bookAppointment({
      doctor: DOCTOR,
      service: SERVICE,
      start: slot.start,
      fullName: 'Application Integration Patient',
      phone: FIXTURE_PHONE(83),
      email: null,
      notes: null,
    });
    assert.equal(booked.ok, true);
    assert.equal(booked.code, null);
    assert.ok(booked.id, 'the app receives the persisted appointment id');

    // Booking-ID lookup is retired from the public surface (issue #32): only
    // the secure e-mailed token resolves an appointment, so the UUID alone
    // fails closed.
    const byUuid = await appBooking.selfServiceGet(booked.id);
    assert.equal(byUuid.ok, false, 'the random booking UUID is not a public self-service key');
    assert.equal(byUuid.code, 'not_found');
    const unknownReference = await appBooking.selfServiceGet('00000000-0000-4000-8000-000000000000');
    assert.equal(unknownReference.ok, false, 'unknown IDs do not disclose appointment details');
    assert.equal(unknownReference.code, 'not_found');

    const persisted = await service
      .from('appointments')
      .select('status, doctor, service, starts_at')
      .eq('id', booked.id)
      .single();
    assert.ifError(persisted.error);
    assert.equal(persisted.data.status, 'confirmed');
    assert.equal(persisted.data.doctor, DOCTOR);
    assert.equal(persisted.data.service, SERVICE);
    assert.equal(new Date(persisted.data.starts_at).toISOString(), new Date(slot.start).toISOString());

    const conflict = await appBooking.bookAppointment({
      doctor: DOCTOR,
      service: SERVICE,
      start: slot.start,
      fullName: 'Conflicting Application Patient',
      phone: FIXTURE_PHONE(84),
      email: null,
      notes: null,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'conflict');
    assert.equal(conflict.id, undefined);

    const token = tokenFor();
    const tokenInsert = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token),
      appointment_id: booked.id,
    });
    assert.ifError(tokenInsert.error);

    // The readable Booking ID alone is likewise no longer a self-service key.
    const byReadableReference = await appBooking.selfServiceGet(booked.booking_reference ?? '');
    assert.equal(byReadableReference.ok, false, 'the readable Booking ID alone cannot open self-service');
    assert.equal(byReadableReference.code, 'not_found');

    const selfService = await appBooking.selfServiceGet(token);
    assert.equal(selfService.ok, true);
    assert.equal(selfService.appointment.status, 'confirmed');
    assert.equal(selfService.appointment.id, booked.id);
    assert.ok(!('phone' in selfService.appointment) && !('notes' in selfService.appointment));

    const distinctSlot = listing.slots.find((cand) => timeOf(cand.label) >= timeOf(slot.label) + SPAN) ??
      listing.slots.find((cand) => cand.start !== slot.start);
    assert.ok(distinctSlot, 'a distinct open slot is available to reschedule into');
    const rescheduled = await appBooking.selfServiceReschedule(token, distinctSlot.start);
    assert.deepEqual(rescheduled, { ok: true, code: null });

    const afterReschedule = await appBooking.selfServiceGet(token);
    assert.equal(afterReschedule.ok, true, 'the secure token still reads the appointment after reschedule');
    assert.equal(afterReschedule.appointment.id, booked.id);
    assert.equal(afterReschedule.appointment.status, 'confirmed');
    assert.equal(
      new Date(afterReschedule.appointment.starts_at).toISOString(),
      new Date(distinctSlot.start).toISOString(),
      'appointment time was updated to the new slot',
    );
    assert.notEqual(
      new Date(afterReschedule.appointment.starts_at).toISOString(),
      new Date(slot.start).toISOString(),
    );

    const persistedAfterReschedule = await service
      .from('appointments')
      .select('status, starts_at')
      .eq('id', booked.id)
      .single();
    assert.ifError(persistedAfterReschedule.error);
    assert.equal(
      new Date(persistedAfterReschedule.data.starts_at).toISOString(),
      new Date(distinctSlot.start).toISOString(),
    );

    const cancelled = await appBooking.selfServiceCancel(token);
    assert.deepEqual(cancelled, { ok: true, code: null });
    // Cancellation deletes the token rows: the link is single-use and a
    // booking ID alone still discloses nothing.
    const afterCancel = await appBooking.selfServiceGet(token);
    assert.equal(afterCancel.ok, false, 'cancellation invalidates the secure token');
    assert.equal(afterCancel.code, 'not_found');
    const cancelledRow = await service.from('appointments').select('status').eq('id', booked.id).single();
    assert.ifError(cancelledRow.error);
    assert.equal(cancelledRow.data.status, 'cancelled');
  });

  test('separate doctors may hold simultaneous reservations', async () => {
    // Issue #2: overlap prevention is per doctor, not per clinic. Enable the
    // second doctor for this service and book the exact same instant twice.
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: QUIET_DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);

    const day = addDays(cairoToday(), 11);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const ins = await service.from('doctor_weekly_hours').insert({
      doctor_slug: QUIET_DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    });
    assert.ifError(ins.error);

    try {
      const { data: listing } = await anon.rpc('available_slots', {
        p_doctor: QUIET_DOCTOR, p_service: SERVICE, p_day: day,
      });
      assert.ok(listing.ok && listing.slots.length > 0, 'second doctor publishes slots once hours exist');
      const slot = listing.slots.at(-1);

      const a = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: slot.start,
        p_full_name: 'Doctor A Patient', p_phone: FIXTURE_PHONE(15), p_email: null, p_notes: null,
      });
      const b = await anon2.rpc('book_appointment', {
        p_doctor: QUIET_DOCTOR, p_service: SERVICE, p_start: slot.start,
        p_full_name: 'Doctor B Patient', p_phone: FIXTURE_PHONE(16), p_email: null, p_notes: null,
      });
      assert.ifError(a.error);
      assert.ifError(b.error);
      assert.equal(a.data.ok, true, 'first doctor books the instant');
      assert.equal(b.data.ok, true, 'a different doctor books the very same instant in parallel');
      assert.notEqual(a.data.id, b.data.id);
    } finally {
      const del = await service.from('doctor_weekly_hours')
        .delete()
        .eq('doctor_slug', QUIET_DOCTOR)
        .eq('weekday', weekday)
        .eq('starts_at_local', '06:00:00')
        .eq('ends_at_local', '23:59:00');
      assert.ifError(del.error);
    }
  });

  test('concurrency: two overlapping requests, exactly one is confirmed', async () => {
    const day = addDays(cairoToday(), 7);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.ok(listing.ok && listing.slots.length > 2);
    const raceSlot = listing.slots[1];

    const [r1, r2] = await Promise.all([
      anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: raceSlot.start,
        p_full_name: 'Racer A', p_phone: FIXTURE_PHONE(5), p_email: null, p_notes: null,
      }),
      anon2.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: raceSlot.start,
        p_full_name: 'Racer B', p_phone: FIXTURE_PHONE(6), p_email: null, p_notes: null,
      }),
    ]);
    assert.ifError(r1.error);
    assert.ifError(r2.error);
    assert.deepEqual([r1.data.ok, r2.data.ok].sort(), [false, true], 'exactly one concurrent reservation wins');
    const loserData = r1.data.ok ? r2.data : r1.data;
    assert.equal(loserData.code, 'conflict');

    const { data: rows, error: err } = await service
      .from('appointments')
      .select('id, starts_at, status')
      .eq('doctor', DOCTOR)
      .eq('status', 'confirmed');
    assert.ifError(err);
    const sameStart = rows.filter((r) => r.starts_at && new Date(r.starts_at).getTime() === new Date(raceSlot.start).getTime());
    assert.equal(sameStart.length, 1);
  });

  test('access tokens: concurrent inserts keep one row per appointment', async () => {
    const day = addDays(cairoToday(), 8);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.ok(listing.ok && listing.slots.length > 0);
    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
      p_full_name: 'Token Race', p_phone: FIXTURE_PHONE(12), p_email: 'token-race@example.com', p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true);

    const [first, second] = await Promise.all([
      service.from('appointment_access_tokens').insert({
        token_hash: hashOf(tokenFor()), appointment_id: booked.data.id,
      }),
      service.from('appointment_access_tokens').insert({
        token_hash: hashOf(tokenFor()), appointment_id: booked.data.id,
      }),
    ]);
    const outcomes = [first, second];
    assert.equal(outcomes.filter((r) => !r.error).length, 1, 'exactly one concurrent token insert is stored');
    const loser = outcomes.find((r) => r.error);
    assert.equal(loser.error.code, '23505');

    const stored = await service.from('appointment_access_tokens').select('token_hash').eq('appointment_id', booked.data.id);
    assert.ifError(stored.error);
    assert.equal(stored.data.length, 1);
  });

  test('privacy: anonymous users cannot insert appointments or read patient data', async () => {
    const { error } = await anon.from('appointments').insert({
      full_name: 'Evil', phone: '123', service: SERVICE, doctor: DOCTOR,
      appointment_date: addDays(cairoToday(), 2), appointment_time: '10:00',
      status: 'confirmed',
    });
    assert.ok(error, 'anonymous direct insert is blocked');

    const reads = await Promise.all([
      anon.from('appointments').select('*'),
      anon.from('doctor_weekly_hours').select('*'),
      anon.from('schedule_exceptions').select('*'),
      anon.from('appointment_access_tokens').select('*'),
      anon.from('staff_members').select('*'),
    ]);
    for (const res of reads) {
      assert.ok(res.error || res.data.length === 0, 'anonymous read is denied or empty');
    }
  });

  test('booking confirms without an e-mail; the data layer mints no token on its own', async () => {
    const day = addDays(cairoToday(), 1);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.equal(listing.ok, true);
    if (listing.slots.length === 0) return; // lead-time edge (early morning runs)
    const result = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots.at(-1).start,
      p_full_name: 'No Email Patient', p_phone: FIXTURE_PHONE(7), p_email: null, p_notes: 'prefers WhatsApp',
    });
    assert.ifError(result.error);
    assert.equal(result.data.ok, true, 'a booking without an email still confirms');

    // Data-layer behavior: nothing here creates a self-service access token
    // (only the deployed booking webhook Edge Function creates tokens, fired
    // from the booking flow — never from the booking RPC itself). The patient
    // manages this data-layer-only booking by contacting the clinic.
    const { data: tokRows, error: tokErr } = await service
      .from('appointment_access_tokens')
      .select('appointment_id')
      .eq('appointment_id', result.data.id);
    assert.ifError(tokErr);
    assert.equal(tokRows.length, 0, 'the booking RPC alone never mints a self-service token');
  });

  test('anon booking free-text caps: schema rejects oversized notes, boundary accepted (#114)', async () => {
    const day = addDays(cairoToday(), 1);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.ok(listing.ok && listing.slots.length > 0, 'fixture must expose at least one future slot');
    const start = listing.slots.at(-1).start;

    // One char beyond the sibling contact_messages.message cap: the RPC
    // minimums pass (notes have no RPC-side rule by design), so the schema
    // CHECK is the enforcing layer. The failed insert persists nothing —
    // proven by the boundary booking below succeeding at the SAME slot.
    const oversizedNotes = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: start,
      p_full_name: 'Cap Probe Patient', p_phone: FIXTURE_PHONE(41),
      p_email: null, p_notes: 'A'.repeat(5001),
    });
    assert.ok(oversizedNotes.error, 'notes beyond the cap must be rejected');
    assert.equal(oversizedNotes.error.code, '23514', 'rejection is the schema CHECK violation, not an RPC code');
    assert.match(oversizedNotes.error.message, /appointments_notes_length/);

    // Boundary: exactly 5000 chars books successfully at the same slot.
    const boundary = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: start,
      p_full_name: 'Boundary Patient', p_phone: FIXTURE_PHONE(42),
      p_email: null, p_notes: 'B'.repeat(5000),
    });
    assert.ifError(boundary.error);
    assert.equal(boundary.data.ok, true, 'notes at exactly the cap are accepted');

    // Sibling name policy (contact_messages.full_name 2–160): 161 chars pass
    // the RPC minimum (≥ 2) and must be rejected by the schema CHECK.
    assert.ok(
      listing.slots.length > 1,
      'fixture must expose at least two future slots so the name-cap half runs unconditionally',
    );
    {
      const start2 = listing.slots[0].start;
      const oversizedName = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: start2,
        p_full_name: 'N'.repeat(161), p_phone: FIXTURE_PHONE(43),
        p_email: null, p_notes: null,
      });
      assert.ok(oversizedName.error, 'names beyond the cap must be rejected');
      assert.equal(oversizedName.error.code, '23514');
      assert.match(oversizedName.error.message, /appointments_full_name_length/);

      const nameBoundary = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: start2,
        p_full_name: 'N'.repeat(160), p_phone: FIXTURE_PHONE(44),
        p_email: null, p_notes: null,
      });
      assert.ifError(nameBoundary.error);
      assert.equal(nameBoundary.data.ok, true, 'names at exactly the cap are accepted');
    }
  });

  test('2-hour lead time is enforced at booking time', async () => {
    const day = addDays(cairoToday(), 1);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.ok(listing.ok && listing.slots.length > 0);
    const hourBeforeFirst = new Date(new Date(listing.slots[0].start).getTime() - 3600_000).toISOString();
    const result = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: hourBeforeFirst,
      p_full_name: 'Too Soon', p_phone: FIXTURE_PHONE(8), p_email: null, p_notes: null,
    });
    assert.ifError(result.error);
    assert.equal(result.data.ok, false);
    assert.match(result.data.code, /too_soon|outside_hours|out_of_range/);
  });

  test('services without a defined duration are not bookable online', async () => {
    const { data: noDuration } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: 'cosmetic-dentistry', p_day: addDays(cairoToday(), 2),
    });
    assert.match(noDuration.code, /no_duration|not_offered/, 'demo services without duration stay unbookable');

    // Eligibility without duration: booking refuses as well.
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: QUIET_DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: 'dental-implants', p_day: addDays(cairoToday(), 2),
    });
    assert.match(listing.code, /not_offered|no_duration/);
  });

  test('staff authorization: employees manage; non-employees denied', async () => {
    const created = await service.auth.admin.createUser({
      email: STAFF_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: 'Test Employee', is_active: true,
      role: 'administrator',
    });
    assert.ifError(roster.error);

    const { error: signInErr } = await staff.auth.signInWithPassword({ email: STAFF_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);

    const { data: visible, error: readErr } = await staff.from('appointments').select('*').eq('doctor', DOCTOR);
    assert.ifError(readErr);
    assert.ok(Array.isArray(visible) && visible.length >= 1, 'staff reads appointments through the panel API');

    // Status management (confirm -> completed) through RLS.
    const target = visible.find((r) => r.status === 'confirmed' && r.phone.startsWith(PHONE_PREFIX));
    assert.ok(target);
    const { error: updErr } = await staff.from('appointments').update({ status: 'completed' }).eq('id', target.id);
    assert.ifError(updErr);
    const after = await service.from('appointments').select('status').eq('id', target.id);
    assert.equal(after.data[0].status, 'completed');

    // Staff reschedules via the conflict-aware RPC.
    const day = addDays(cairoToday(), 8);
    const { data: listing } = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: day });
    assert.ok(listing.ok && listing.slots.length > 0);
    const others = await staff
      .from('appointments')
      .select('id')
      .eq('doctor', DOCTOR)
      .eq('status', 'confirmed')
      .like('phone', `${PHONE_PREFIX}%`)
      .limit(1);
    if (others.data.length) {
      const moved = await staff.rpc('staff_reschedule', { p_id: others.data[0].id, p_start: listing.slots[0].start });
      assert.equal(moved.data.ok, true);

      // The trigger recalculates ends_at on the rescheduled row.
      const movedRow = await service
        .from('appointments')
        .select('starts_at, ends_at')
        .eq('id', others.data[0].id)
        .maybeSingle();
      assert.ifError(movedRow.error);
      assert.equal(
        new Date(movedRow.data.ends_at).getTime(),
        new Date(expectedEndsAt(movedRow.data.starts_at)).getTime(),
        'staff_reschedule recomputes ends_at via the trigger',
      );
    }

    // Tamper-proofness: a staff edit cannot set ends_at directly; the trigger
    // overwrites any hand-supplied value on every INSERT OR UPDATE.
    const tamperTarget = await service
      .from('appointments')
      .select('id, starts_at')
      .like('phone', `${PHONE_PREFIX}%`)
      .not('starts_at', 'is', null)
      .limit(1);
    assert.ifError(tamperTarget.error);
    if (tamperTarget.data.length) {
      const bogus = '2000-01-01T00:00:00Z';
      const tamper = await staff.from('appointments').update({ ends_at: bogus }).eq('id', tamperTarget.data[0].id);
      assert.ifError(tamper.error);
      const reRead = await service
        .from('appointments')
        .select('starts_at, ends_at')
        .eq('id', tamperTarget.data[0].id)
        .maybeSingle();
      assert.ifError(reRead.error);
      assert.notEqual(new Date(reRead.data.ends_at).getTime(), new Date(bogus).getTime(), 'hand-supplied ends_at rejected');
      assert.equal(
        new Date(reRead.data.ends_at).getTime(),
        new Date(expectedEndsAt(reRead.data.starts_at)).getTime(),
        'ends_at recomputed from starts_at after a direct staff edit',
      );
    }


    // Weekly-hours editing through the same RLS (fixture window values only).
    const { error: hoursUpsertErr } = await staff
      .from('doctor_weekly_hours')
      .upsert(
        { doctor_slug: DOCTOR, weekday: 0, starts_at_local: '06:00:00', ends_at_local: '23:59:00' },
        { ignoreDuplicates: true, onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' },
      );
    assert.ifError(hoursUpsertErr);

    // A signed-in user who is not on the staff roster gets nothing.
    const plainCreated = await service.auth.admin.createUser({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(plainCreated.error);
    createdUserIds.push(plainCreated.data.user.id);
    const plain = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const { error: plainSignIn } = await plain.auth.signInWithPassword({ email: PLAIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(plainSignIn);
    const { data: denied, error: deniedErr } = await plain.from('appointments').select('*');
    assert.ok(deniedErr || (Array.isArray(denied) && denied.length === 0), 'non-staff cannot read appointments');
    // RLS-silenced UPDATEs return no error with ZERO affected rows, so the
    // assertion checks the returned rows AND verifies the actual effect.
    const deniedUpdate = await plain
      .from('doctor_weekly_hours')
      .update({ ends_at_local: '12:00:00' })
      .eq('doctor_slug', DOCTOR)
      .eq('starts_at_local', '06:00:00')
      .eq('ends_at_local', '23:59:00')
      .select('id');
    assert.ifError(deniedUpdate.error);
    assert.ok(
      (deniedUpdate.data ?? []).length === 0,
      'non-staff updates zero schedule rows',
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
    const forbiddenRpc = await plain.rpc('staff_reschedule', {
      p_id: '00000000-0000-0000-0000-000000000000',
      p_start: listing.slots[0].start,
    });
    assert.ifError(forbiddenRpc.error);
    assert.equal(forbiddenRpc.data.code, 'forbidden');
  });

  test('self-service link: get, reschedule, cancel, single use', async () => {
    const day0 = cairoToday();
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(day0, 6),
    });
    assert.ok(listing.ok && listing.slots.length >= 2);

    // Appointment beyond every cutoff window.
    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.slots[0].start,
      p_full_name: 'Self Service A', p_phone: FIXTURE_PHONE(9), p_email: 'selfservice@example.com', p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true);

    // Simulate the e-mail delivery exactly as the edge function does.
    const token = tokenFor();
    const insTok = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token), appointment_id: booked.data.id,
    });
    assert.ifError(insTok.error);

    const { data: info } = await anon.rpc('self_service_get', { p_token: token });
    assert.equal(info.ok, true);
    assert.equal(info.appointment.status, 'confirmed');
    assert.equal(info.appointment.editable, true);
    assert.equal(info.appointment.cancellable, true, 'well over 3 hours remain');
    assert.ok(!('phone' in info.appointment) && !('notes' in info.appointment), 'only safe fields are exposed');

    // Reschedule to another available start.
    const target = listing.slots[1];
    const rescheduled = await anon.rpc('self_service_reschedule', { p_token: token, p_start: target.start });
    assert.ifError(rescheduled.error);
    assert.equal(rescheduled.data.ok, true);
    const afterReschedule = await service.from('appointments').select('appointment_time').eq('id', booked.data.id);
    const toAmPm = (label) => {
      const [h, m] = label.split(':').map(Number);
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
    };
    assert.equal(afterReschedule.data[0].appointment_time, toAmPm(target.label));
    // The trigger recomputes ends_at for the new start as well.
    const afterEndsAt = await service
      .from('appointments')
      .select('starts_at, ends_at')
      .eq('id', booked.data.id)
      .maybeSingle();
    assert.ifError(afterEndsAt.error);
    assert.equal(
      new Date(afterEndsAt.data.ends_at).getTime(),
      new Date(expectedEndsAt(target.start)).getTime(),
      'self_service_reschedule recomputes ends_at via the trigger',
    );
    const stillAlive = await anon.rpc('self_service_get', { p_token: token });
    assert.equal(stillAlive.data.ok, true, 'token survives a viewed-but-not-consumed get');

    // The three-hour cancellation windows (before / at / after the boundary)
    // and reschedule-in-the-final-hours are covered deterministically by the
    // anchored-fixture test below.

    // Cancel via the link, then the token dies (single use).
    const cancelled = await anon.rpc('self_service_cancel', { p_token: token });
    assert.equal(cancelled.data.ok, true);
    const row = await service.from('appointments').select('status').eq('id', booked.data.id);
    assert.equal(row.data[0].status, 'cancelled');
    const dead = await anon.rpc('self_service_get', { p_token: token });
    assert.equal(dead.data.ok, false, 'token is single-use');
    // Forged or unknown tokens fail closed.
    const forged = await anon.rpc('self_service_get', { p_token: 'A'.repeat(43) });
    assert.equal(forged.data.ok, false);
    const badShape = await anon.rpc('self_service_get', { p_token: 'short' });
    assert.equal(badShape.data.ok, false);
  });

  test('3-hour cancellation cutoff (issue #33): before/after boundary; reschedule open in the final window', async () => {
    // book_appointment cannot mint starts inside/around the exact 3-hour
    // boundary (grid plus 2-hour lead), so these anchors are written with the
    // service role. They are anchored on the DATABASE clock — a probe row's
    // committed created_at is T0 — because a guest clock may drift against
    // the test host and must never decide the boundary. The EXACT equality
    // case runs in the transactional-SQL test right after this one.
    const HOUR_MS = 3_600_000;
    const cairoParts = (instant) => {
      const d = new Date(instant);
      const date = new Intl.DateTimeFormat('en-CA', {
        timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(d);
      const time = new Intl.DateTimeFormat('en-US', {
        timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hour12: true,
      }).format(d).toUpperCase().replace(/\u202f/g, ' ');
      return { date, time };
    };
    /** Confirmed anchor + token pair exactly like the e-mail flow mints one. */
    const anchoredFixture = async (startsAt, suffix) => {
      const { date, time } = cairoParts(startsAt);
      const ins = await service.from('appointments').insert({
        full_name: `Cutoff Fixture ${suffix}`, phone: FIXTURE_PHONE(suffix),
        service: SERVICE, doctor: DOCTOR,
        appointment_date: date, appointment_time: time,
        status: 'confirmed', starts_at: startsAt, duration_minutes: 30, buffer_minutes: 10,
      }).select('id, created_at').single();
      assert.ifError(ins.error);
      const token = tokenFor();
      const tok = await service.from('appointment_access_tokens').insert({
        token_hash: hashOf(token), appointment_id: ins.data.id,
      });
      assert.ifError(tok.error);
      return { id: ins.data.id, token, created_at: ins.data.created_at };
    };

    const probe = await anchoredFixture(new Date(Date.now() + 5 * HOUR_MS).toISOString(), 90);
    const t0 = Date.parse(probe.created_at);

    // BEFORE the boundary: strictly more than 3 hours remain.
    const early = await anchoredFixture(new Date(t0 + 3 * HOUR_MS + 10 * 60_000).toISOString(), 91);
    const earlyInfo = await anon.rpc('self_service_get', { p_token: early.token });
    assert.equal(earlyInfo.data.appointment.editable, true);
    assert.equal(earlyInfo.data.appointment.cancellable, true);
    const earlyCancel = await anon.rpc('self_service_cancel', { p_token: early.token });
    assert.ifError(earlyCancel.error);
    assert.equal(earlyCancel.data.ok, true, 'cancellation works while >3 hours remain');

    // AFTER the boundary (inside the final window): cancel closed, reschedule open.
    const late = await anchoredFixture(new Date(t0 + 3 * HOUR_MS - 10 * 60_000).toISOString(), 93);
    const lateInfo = await anon.rpc('self_service_get', { p_token: late.token });
    assert.equal(lateInfo.data.appointment.cancellable, false);
    const lateCancel = await anon.rpc('self_service_cancel', { p_token: late.token });
    assert.equal(lateCancel.data.code, 'cutoff');

    // Rescheduling during the final three hours must still succeed: the new
    // slot is reserved before the old one is released (same doctor, free slot).
    const { data: freeListing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(cairoToday(), 6),
    });
    assert.equal(freeListing.ok, true);
    assert.ok(freeListing.slots.length > 0);
    const target = freeListing.slots[freeListing.slots.length - 1];
    const lateMove = await anon.rpc('self_service_reschedule', {
      p_token: late.token, p_start: target.start,
    });
    assert.ifError(lateMove.error);
    assert.equal(lateMove.data.ok, true, 'rescheduling stays available in the last three hours (issue #33)');
    const moved = await service.from('appointments').select('starts_at, ends_at').eq('id', late.id).maybeSingle();
    assert.ifError(moved.error);
    assert.equal(new Date(moved.data.starts_at).getTime(), new Date(target.start).getTime());
    assert.equal(
      new Date(moved.data.ends_at).getTime(),
      new Date(expectedEndsAt(target.start)).getTime(),
      'ends_at is recomputed by the trigger for the reserved new slot',
    );

    // A started/past visit closes both moves for the patient link (staff
    // permissions are unchanged and still operate freely).
    const past = await anchoredFixture(new Date(t0 - 30 * 60_000).toISOString(), 94);
    const pastCancel = await anon.rpc('self_service_cancel', { p_token: past.token });
    assert.equal(pastCancel.data.code, 'cutoff');
    const pastMove = await anon.rpc('self_service_reschedule', {
      p_token: past.token, p_start: target.start,
    });
    assert.equal(pastMove.data.code, 'cutoff');
  });

  test('cancellation is rejected exactly at the 3-hour boundary (issue #33, transactional SQL)', { skip: localSqlReady ? false : 'requires SUPABASE_TEST_DB_URL pointing at the loopback Supabase database' }, () => {
    // Inside one SQL transaction every statement — the fixture insert and
    // both RPC checks — evaluates now() at the very same committed instant
    // (transaction_timestamp()). Anchoring starts_at at exactly
    // `transaction_timestamp() + interval '3 hours'` therefore exercises the
    // equality case EXACTLY: remaining == 3h, with host clocks and network
    // time excluded entirely. Nothing is persisted (rollback), and the calls
    // run under the anon role exactly like the public API surface.
    const token = tokenFor();
    const sql = String.raw`
\set token '${token}'
\set token_hash '${hashOf(token)}'
\set phone '${FIXTURE_PHONE(92)}'
\set full_name 'Cutoff Equal Fixture'
begin;
insert into public.appointments
  (full_name, phone, service, doctor, appointment_date, appointment_time,
   status, starts_at, duration_minutes, buffer_minutes)
values (
  :'full_name', :'phone', 'teeth-cleaning', 'dr-mariam-ahmed',
  ((transaction_timestamp() + interval '3 hours') at time zone 'Africa/Cairo')::date,
  to_char((transaction_timestamp() + interval '3 hours') at time zone 'Africa/Cairo', 'HH12:MI AM'),
  'confirmed', transaction_timestamp() + interval '3 hours', 30, 10)
returning id as appt_id \gset
insert into public.appointment_access_tokens (token_hash, appointment_id)
values (:'token_hash', :'appt_id');
set local role anon;
select
  (self_service_get(:'token') -> 'appointment' ->> 'editable') as editable,
  (self_service_get(:'token') -> 'appointment' ->> 'cancellable') as cancellable
\gset
select self_service_cancel(:'token') ->> 'code' as cancel_code \gset
select format('RESULT editable=%s cancellable=%s cancel_code=%s', :'editable', :'cancellable', :'cancel_code') as result;
rollback;
`;
    const out = runLocalSql(sql);
    const match = out.match(/RESULT editable=(\w+) cancellable=(\w+) cancel_code=(\S*)/);
    assert.ok(match, `the boundary transaction printed no result: ${out.trim()}`);
    assert.equal(match[1], 'true', 'rescheduling must stay possible exactly at the 3-hour boundary');
    assert.equal(match[2], 'false', 'exactly 3 hours remaining must already read as not cancellable');
    assert.equal(match[3], 'cutoff', 'cancellation at exactly 3 hours is rejected server-side');
  });

  test('unanchored appointment (NULL starts_at) fails closed for patient changes (issue #33)', async () => {
    // A legacy/unanchored row has no absolute start, so "more than 3 hours
    // remain" cannot be proven. The patient link must fail closed on both
    // mutations (never invent a window) — only the clinic can manage such a
    // visit. The patient sees both capabilities closed.
    const ins = await service.from('appointments').insert({
      full_name: 'Unanchored Cutoff', phone: FIXTURE_PHONE(96),
      service: SERVICE, doctor: DOCTOR,
      appointment_date: addDays(cairoToday(), 40),
      appointment_time: '10:00 AM',
      status: 'confirmed', starts_at: null, duration_minutes: 30, buffer_minutes: 10,
    }).select('id').single();
    assert.ifError(ins.error);
    const token = tokenFor();
    const tok = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token), appointment_id: ins.data.id,
    });
    assert.ifError(tok.error);

    const info = await anon.rpc('self_service_get', { p_token: token });
    assert.equal(info.data.appointment.editable, false, 'unanchored rows expose no reschedule window');
    assert.equal(info.data.appointment.cancellable, false, 'unanchored rows expose no cancellation window');

    const skipCancel = await anon.rpc('self_service_cancel', { p_token: token });
    assert.equal(skipCancel.data.ok, false);
    assert.equal(skipCancel.data.code, 'cutoff', 'cancellation cannot prove a window and fails closed');
    const row = await service.from('appointments').select('status').eq('id', ins.data.id).maybeSingle();
    assert.equal(row.data.status, 'confirmed', 'the visit itself was left untouched');
    const tokensLeft = await service.from('appointment_access_tokens').select('token_hash').eq('appointment_id', ins.data.id);
    assert.equal((tokensLeft.data ?? []).length, 1, 'the token survives a rejected cancellation');

    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: addDays(cairoToday(), 6),
    });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length > 0);
    const skipMove = await anon.rpc('self_service_reschedule', {
      p_token: token, p_start: listing.slots[0].start,
    });
    assert.equal(skipMove.data.ok, false);
    assert.equal(skipMove.data.code, 'cutoff', 'rescheduling cannot prove a window and fails closed');
  });

  test('a concurrently-cancelled visit is never moved by the patient link (issue #33 write guard)', { skip: localSqlReady ? false : 'requires SUPABASE_TEST_DB_URL pointing at the loopback Supabase database' }, async () => {
    // Deterministic race: a psql transaction performs the patient cancel and
    // holds its row lock for 3 seconds before committing, while the patient
    // reschedule (started mid-transaction) had already validated the old
    // state. Without the write-time guard the reschedule would commit a move
    // on top of (and after) a terminal cancellation; with it, the committed
    // cancel wins deterministically and the reschedule reports the retired
    // state.
    const day = addDays(cairoToday(), 6);
    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length > 0);
    const start = listing.slots[listing.slots.length - 1].start;
    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: start,
      p_full_name: 'Concurrency Patient', p_phone: FIXTURE_PHONE(95), p_email: null, p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true);
    const token = tokenFor();
    const tok = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token), appointment_id: booked.data.id,
    });
    assert.ifError(tok.error);
    const target = listing.slots.find((s) => s.start !== start);

    const holderOutput = [];
    let holderDone = false;
    const holder = spawn('docker', [
      'exec', '-i', `supabase_db_${supabaseProjectId}`, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const holderClosed = new Promise((resolveClose) => holder.on('close', () => { holderDone = true; resolveClose(); }));
    const holderLocked = new Promise((resolveReady, rejectReady) => {
      holder.stdout.on('data', (chunk) => {
        holderOutput.push(String(chunk));
        if (/LOCKED/.test(holderOutput.join(''))) resolveReady();
      });
      holder.stderr.on('data', (chunk) => holderOutput.push(String(chunk)));
      holder.on('error', rejectReady);
      setTimeout(() => rejectReady(new Error(`holder never locked the row: ${holderOutput.join('')}`)), 20_000);
    });
    holder.stdin.write(
      `begin;\n` +
      `select coalesce(public.self_service_cancel('${token}') ->> 'ok', 'null') as holder_cancel_ok;\n` +
      `\\echo LOCKED\n` +
      `select pg_sleep(1.5);\n` +
      `commit;\n`,
    );
    holder.stdin.end();

    try {
      await holderLocked;
      // Started while the cancel holds the row: the reschedule validates the
      // still-confirmed visit, then blocks on the row lock until the cancel
      // commits — and must then refuse the write.
      const move = await anon.rpc('self_service_reschedule', {
        p_token: token, p_start: target.start,
      });
      assert.ifError(move.error);
      assert.equal(move.data.ok, false, 'a cancelled visit cannot be rescheduled by the patient link');
      assert.equal(move.data.code, 'unavailable', 'the write-time guard refuses to overwrite the committed cancel');

      const row = await service.from('appointments').select('status, starts_at').eq('id', booked.data.id).maybeSingle();
      assert.ifError(row.error);
      assert.equal(row.data.status, 'cancelled');
      assert.equal(
        new Date(row.data.starts_at).getTime(),
        new Date(start).getTime(),
        'starts_at was untouched by the losing reschedule',
      );
      const tokensLeft = await service.from('appointment_access_tokens').select('token_hash').eq('appointment_id', booked.data.id);
      assert.equal((tokensLeft.data ?? []).length, 0, 'the winning cancellation still deleted the token rows');
    } finally {
      if (!holderDone) holder.kill();
      const killAfter = new Promise((resolveKill) => setTimeout(() => {
        if (!holderDone) holder.kill();
        resolveKill();
      }, 5_000));
      await Promise.race([holderClosed, killAfter]);
    }
  });

  test('bad input fails closed', async () => {
    const day = addDays(cairoToday(), 4);
    const base = (patch) => ({
      p_doctor: DOCTOR, p_service: SERVICE, p_start: `${day}T12:00:00Z`,
      p_full_name: 'Valid Name', p_phone: FIXTURE_PHONE(12), p_email: null, p_notes: null,
      ...patch,
    });
    const badName = await anon.rpc('book_appointment', base({ p_full_name: 'A' }));
    assert.equal(badName.data.code, 'invalid_name');
    const badEmail = await anon.rpc('book_appointment', base({ p_email: 'not-an-email' }));
    assert.equal(badEmail.data.code, 'invalid_email');
    const badPhone = await anon.rpc('book_appointment', base({ p_phone: 'abc' }));
    assert.equal(badPhone.data.code, 'invalid_phone');
    // One-minute-out grid attempt (the instant is valid otherwise).
    const misaligned = await anon.rpc('book_appointment', base({ p_start: `${day}T12:07:00Z` }));
    assert.match(misaligned.data.code, /misaligned|too_soon|out_of_range/);
  });

  test('book_appointment rejects a midnight-crossing start with outside_hours (weekly and hours-exception branches)', async () => {
    // Regression for the security-audit finding (FD-1): the within-hours gate
    // compared `time + interval` against bare `time` window ends, which wraps
    // at midnight — a 23:30 start whose 40-minute span ends 00:10 satisfied
    // even a 09:00-17:00 window, persisting a confirmed appointment outside
    // published hours. The bounded visit fit (integer minutes of day, the
    // available_slots hotfix technique) must reject such starts instead.
    const daysAhead = [3, 4, 5, 6, 7, 8, 9].map((n) => addDays(cairoToday(), n));
    const exceptions = await service
      .from('schedule_exceptions')
      .select('exception_date')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(exceptions.error);
    const exceptionDates = new Set((exceptions.data ?? []).map((r) => String(r.exception_date)));
    const exceptionFreeDays = daysAhead.filter((d) => !exceptionDates.has(d));
    assert.ok(exceptionFreeDays.length >= 2, 'two exception-free future days exist within the horizon');

    const wrapBooking = (day, phoneSuffix) => anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE,
      p_start: instantForCairoWall(day, 23, 30),
      p_full_name: 'Midnight Wrap', p_phone: FIXTURE_PHONE(phoneSuffix), p_email: null, p_notes: null,
    });
    const noRow = async (phoneSuffix) => {
      const rows = await service.from('appointments').select('id')
        .eq('doctor', DOCTOR)
        .like('phone', `${PHONE_PREFIX}${String(phoneSuffix).padStart(2, '0')}%`);
      assert.ifError(rows.error);
      assert.equal(rows.data.length, 0, 'a rejected booking never persists a row');
    };

    // Weekly branch: exactly one 09:00-17:00 window for the chosen weekday
    // (pre-existing rows come back through the suite's after() restore).
    const weeklyDay = exceptionFreeDays[exceptionFreeDays.length - 1];
    const weekday = new Date(`${weeklyDay}T12:00:00Z`).getUTCDay();
    const existingHours = await service
      .from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR)
      .eq('weekday', weekday);
    assert.ifError(existingHours.error);
    if ((existingHours.data ?? []).length > 0) {
      const del = await service.from('doctor_weekly_hours')
        .delete().in('id', existingHours.data.map((r) => r.id));
      assert.ifError(del.error);
    }
    const installed = await service.from('doctor_weekly_hours').insert([
      { doctor_slug: DOCTOR, weekday, starts_at_local: '09:00:00', ends_at_local: '17:00:00' },
    ]);
    assert.ifError(installed.error);

    const weekly = await wrapBooking(weeklyDay, 21);
    assert.ifError(weekly.error);
    assert.equal(weekly.data.ok, false);
    assert.equal(weekly.data.code, 'outside_hours');
    await noRow(21);

    // Hours-exception branch: the same wrapped span must also fail against a
    // day-specific hours row of identical shape.
    const exceptionDay = exceptionFreeDays[0];
    suiteExceptionDates.add(exceptionDay);
    const insHours = await service.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: exceptionDay, kind: 'hours',
      starts_at_local: '09:00:00', ends_at_local: '17:00:00',
      reason_ar: '', reason_en: `midnight-wrap probe ${RUN_TAG}`,
    });
    assert.ifError(insHours.error);

    const viaException = await wrapBooking(exceptionDay, 22);
    assert.ifError(viaException.error);
    assert.equal(viaException.data.ok, false);
    assert.equal(viaException.data.code, 'outside_hours');
    await noRow(22);
  });

  test('self-service reschedule rejects a midnight-crossing start with outside_hours (start and row unchanged)', async () => {
    // Regression for the security-audit finding (FD-2): a token holder calling
    // the RPC directly could move a confirmed appointment to 23:45 whose
    // 40-minute span wrapped to 00:25, defeating the 06:00-23:59 window (and
    // any published window) because the wrapped end satisfies the comparison.
    const daysAhead = [4, 5, 6, 7, 8, 9].map((n) => addDays(cairoToday(), n));
    const exceptions = await service
      .from('schedule_exceptions')
      .select('exception_date')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(exceptions.error);
    const exceptionDates = new Set((exceptions.data ?? []).map((r) => String(r.exception_date)));
    const day = daysAhead.find((candidate) => !exceptionDates.has(candidate));
    assert.ok(day, 'an exception-free future day exists within the horizon');

    const { data: listing } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.ifError(listing.error);
    assert.equal(listing.ok, true);
    assert.ok(listing.slots.length > 0);

    // Book a confirmed appointment beyond every cutoff window, then mint the
    // e-mailed token exactly as the delivery edge function would.
    let booked = null;
    for (const slot of listing.slots.slice(0, 3)) {
      const attempt = await anon.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE, p_start: slot.start,
        p_full_name: 'Reschedule Wrap', p_phone: FIXTURE_PHONE(23), p_email: null, p_notes: null,
      });
      assert.ifError(attempt.error);
      if (attempt.data.ok) {
        booked = attempt.data;
        break;
      }
      assert.equal(attempt.data.code, 'conflict', 'slots are conflict-free or failing for wrap reasons alone');
    }
    assert.ok(booked, 'a confirmed fixture appointment exists to move');

    const token = tokenFor();
    const insTok = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token), appointment_id: booked.id,
    });
    assert.ifError(insTok.error);

    const before = await service.from('appointments').select('starts_at')
      .eq('id', booked.id).maybeSingle();
    assert.ifError(before.error);

    // 23:45 + (30 duration + 10 buffer) = 00:25 next day — crosses midnight;
    // the bounded fit must refuse it and leave the row untouched.
    const wrapped = await anon.rpc('self_service_reschedule', {
      p_token: token, p_start: instantForCairoWall(day, 23, 45),
    });
    assert.ifError(wrapped.error);
    assert.equal(wrapped.data.ok, false);
    assert.equal(wrapped.data.code, 'outside_hours');

    const afterRow = await service.from('appointments').select('starts_at')
      .eq('id', booked.id).maybeSingle();
    assert.ifError(afterRow.error);
    assert.equal(
      new Date(afterRow.data.starts_at).getTime(),
      new Date(before.data.starts_at).getTime(),
      'a rejected reschedule leaves the appointment row unchanged',
    );
  });

  test('overlapping weekly windows are unioned: every valid start appears exactly once (issue #6)', async () => {
    assert.equal(SPAN, 40, 'the overlap math below assumes fixture duration 30 + buffer 10');

    // Pick a future date WITHOUT a schedule exception (3..9 days ahead) so
    // the union math below is exact; assert one such day exists.
    const exceptions = await service
      .from('schedule_exceptions')
      .select('exception_date')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(exceptions.error);
    const exceptionDates = new Set((exceptions.data ?? []).map((r) => String(r.exception_date)));
    const day = [3, 4, 5, 6, 7, 8, 9]
      .map((n) => addDays(cairoToday(), n))
      .find((candidate) => !exceptionDates.has(candidate));
    assert.ok(day, 'a schedule-exception-free future day exists within the horizon');
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();

    // Issue #6 reproduction schedule: two FULLY overlapping windows for the
    // same weekday (09:00-17:00 + 10:00-22:00, mirroring the live duplicated
    // Sunday rows). The old per-window loop emitted every candidate inside
    // the overlap twice. First remove ONLY this fixture doctor's existing
    // weekly-hours rows for the chosen weekday so the tested schedule is
    // exactly the two windows below (the suite's pre-test snapshot and
    // restoreWeeklyHours() after-hook restore any original rows by ID).
    const existing = await service
      .from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR)
      .eq('weekday', weekday);
    assert.ifError(existing.error);
    if ((existing.data ?? []).length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', existing.data.map((r) => r.id));
      assert.ifError(del.error);
    }
    const overlapping = await service.from('doctor_weekly_hours').insert([
      { doctor_slug: DOCTOR, weekday, starts_at_local: '09:00:00', ends_at_local: '17:00:00' },
      { doctor_slug: DOCTOR, weekday, starts_at_local: '10:00:00', ends_at_local: '22:00:00' },
    ]);
    assert.ifError(overlapping.error);

    const { data, error } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: day,
    });
    assert.ifError(error);
    assert.equal(data.ok, true);
    assert.equal(data.code, null);
    assert.ok(Array.isArray(data.slots));
    assert.ok(data.slots.length > 0);

    // UNION OF AVAILABILITY (duration 30 + buffer 10 = 40-minute span):
    //   window 09:00-17:00 admits starts 09:00..16:15 (start + 40 <= 17:00)
    //   window 10:00-22:00 admits starts 10:00..21:15 (start + 40 <= 22:00)
    //   union admits starts 09:00..21:15 -> 50 distinct labels, contiguous
    //   on the grid; the old double-loop returned 76 rows for those 50
    //   (26 duplicates).
    const admittedStarts = new Set();
    for (const win of [
      { starts: '09:00', ends: '17:00' },
      { starts: '10:00', ends: '22:00' },
    ]) {
      const [sh, sm] = win.starts.split(':').map(Number);
      const [eh, em] = win.ends.split(':').map(Number);
      const startMin = sh * 60 + sm; // 09:00 is exactly on the grid (no snap-up needed)
      const endMin = eh * 60 + em;
      for (let t = startMin; t < 1440 && t + SPAN <= endMin; t += 15) {
        admittedStarts.add(t);
      }
    }

    // The function also spends starts on confirmed/pending bookings. Earlier
    // suite tests may have left live bookings on this fixture doctor, so the
    // mirror subtracts any union start conflicting with one (mirror of the
    // per-slot overlap check: [start, start + span) vs the booking range).
    const bookings = await service
      .from('appointments')
      .select('starts_at, ends_at')
      .eq('doctor', DOCTOR)
      .in('status', ['confirmed', 'pending'])
      .not('starts_at', 'is', null)
      .not('ends_at', 'is', null);
    assert.ifError(bookings.error);
    const dayWindowStart = instantForCairoWall(day, 0, 0);
    const dayWindowEnd = instantForCairoWall(addDays(day, 1), 0, 0);
    const bookedOnDay = (bookings.data ?? []).filter((b) => {
      const [bs, be] = [new Date(b.starts_at), new Date(b.ends_at)];
      return bs < dayWindowEnd && be > dayWindowStart; // half-open [s,e)
    });
    for (const t of [...admittedStarts]) {
      const slotStart = new Date(instantForCairoWall(day, Math.floor(t / 60), t % 60));
      const slotEnd = new Date(slotStart.getTime() + SPAN * 60_000);
      for (const b of bookedOnDay) {
        const [bs, be] = [new Date(b.starts_at), new Date(b.ends_at)];
        if (slotStart < be && slotEnd > bs) {
          // half-open [s,e) overlap, exactly like the SQL tstzrange '[)'
          admittedStarts.delete(t);
          break;
        }
      }
    }

    const expectedLabels = [...admittedStarts]
      .sort((a, b) => a - b)
      .map((t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`);

    const labels = data.slots.map((s) => s.label);
    assert.equal(labels.length, expectedLabels.length, 'one row per distinct union start, not one per window');
    assert.equal(new Set(labels).size, labels.length, 'labels must be unique');
    assert.deepEqual([...labels].sort(), [...expectedLabels].sort(), 'returned labels are exactly the union');

    // Starts available ONLY in one window survive the union, each exactly
    // once. Window 09:00-17:00 admits starts through 16:15; window
    // 10:00-22:00 through 21:15.
    const window1Only = ['09:00', '09:15', '09:45']; // before window 2 opens at 10:00
    const window2Only = ['16:30', '21:15']; // after window 1 stops admitting starts (last: 16:15)
    for (const label of [...window1Only, ...window2Only]) {
      if (!labels.includes(label)) {
        // Only live bookings on this exact day can suppress a start.
        assert.ok(bookedOnDay.length > 0, `${label} must be present in the union when no booking exists`);
        continue;
      }
      assert.equal(labels.filter((l) => l === label).length, 1, `${label} occurs exactly once`);
    }

    // Every label is an on-grid, exact-response-shape slot with a matching
    // UTC `start` instant (same keys the API always returned).
    for (const slot of data.slots) {
      assert.deepEqual(Object.keys(slot).sort(), ['label', 'start']);
      assert.match(slot.label, /^\d{2}:(00|15|30|45)$/);
      assert.match(slot.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      assert.equal(new Date(slot.start).toISOString(), `${slot.start.replace(/Z$/, '.000Z')}`);
      assert.equal(cairoTime(slot.start), slot.label, 'label is the Cairo wall clock of start');
    }

    // The union output itself is contiguous on the 15-minute grid.
    const minutes = labels.map((l) => 60 * Number(l.slice(0, 2)) + Number(l.slice(3)));
    for (let i = 1; i < minutes.length; i++) {
      assert.equal(minutes[i] - minutes[i - 1], 15, 'union availability is contiguous on the 15-min grid');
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
      + 'SUPABASE_TEST_URL (e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack print '
      + 'service_role), SUPABASE_TEST_ANON_KEY (that stack anon key).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set (requires an isolated Supabase stack; Docker daemon '
          + 'appears unavailable in this run). Nothing connected anywhere.',
      );
    },
  );
}
