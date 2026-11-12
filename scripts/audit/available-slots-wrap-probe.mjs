#!/usr/bin/env node
/**
 * Automated probe for audit ticket #98 (audit lead 1:
 * `available_slots`/midnight-wrap-deployed-parity), spec #96.
 *
 * Proves — on one disposable, fully-migrated local Supabase stack — the
 * hang/termination contrast between the ORIGINAL wrap definition
 * (20261027093000_online_booking.sql, applied on top as the recorded
 * "minus-hotfix" era) and the current bounded definitions, and pins the
 * exact trigger threshold:
 *
 *   wrap era:    window ending 23:30 with total 30 -> terminates (last
 *                offered start 23:00); window ending 23:45 with total 30
 *                -> HANGS (the first non-fitting grid candidate is 23:30,
 *                whose span wraps to 00:00 and re-enters the loop);
 *                23:45 with total 45 hangs the same way.
 *   bounded era: every probed total terminates; last offered start is
 *                exactly window_end - total (inclusive fit).
 *
 * Run: node scripts/audit/available-slots-wrap-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL              - the disposable stack's API URL
 *   SUPABASE_TEST_DB_HOST          - loopback host of its Postgres port
 *   SUPABASE_TEST_DB_PORT          - its Postgres port
 *   SUPABASE_TEST_PROJECT_ID       - its supabase project id (container
 *                                    supabase_db_<project_id> must exist)
 *
 * The script temporarily DEGRADES the single-service available_slots
 * overload to the original wrap body and then restores the three
 * subsequent bounded definitions verbatim, so point it at a stack no other
 * work depends on for the run's duration (a few minutes). Probe fixtures
 * (probe service, eligibility pair, two hours-exceptions) are swept in
 * the always-running cleanup phase.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROBE_STACK_URL = process.env.SUPABASE_TEST_URL;
const DB_HOST = process.env.SUPABASE_TEST_DB_HOST;
const DB_PORT = process.env.SUPABASE_TEST_DB_PORT;
const PROJECT_ID = process.env.SUPABASE_TEST_PROJECT_ID;

const configProblem =
  !PROBE_STACK_URL ? 'SUPABASE_TEST_URL must be set'
    : !DB_HOST ? 'SUPABASE_TEST_DB_HOST must be set'
      : !DB_PORT ? 'SUPABASE_TEST_DB_PORT must be set'
        : !PROJECT_ID ? 'SUPABASE_TEST_PROJECT_ID must be set'
          : !['localhost', '127.0.0.1', '::1'].includes(String(new URL(PROBE_STACK_URL).hostname))
            ? 'SUPABASE_TEST_URL must be loopback'
            : null;
if (configProblem) {
  console.error(`available-slots-wrap-probe: ${configProblem}.`);
  process.exit(1);
}

const RUN_TAG = crypto.randomBytes(4).toString('hex');
const PROBE_SERVICE = `wrap-probe-${RUN_TAG}`;
const DOCTOR = 'dr-mariam-ahmed';
const DAY_A = 20; // window ends 23:30 -> terminates case
const DAY_B = 21; // window ends 23:45 -> hang case
const TIMEOUT = '3s';

const container = `supabase_db_${PROJECT_ID}`;
const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations');

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

/**
 * Run psql on the probe stack. `expect` selects the outcome contract:
 *  - 'succeed': any SQL error throws (probe environment is broken)
 *  - 'may-error': return {failed, out} with the combined stderr/CLI error
 * Output is the process stdout ("-t -A": one row per value).
 */
const psql = (sql, { expect = 'succeed' } = {}) => {
  try {
    const out = execFileSync('docker', [
      'exec', '-i', container, 'psql', '-U', 'supabase_admin', '-d', 'postgres',
      '-t', '-A', '-v', 'ON_ERROR_STOP=1',
    ], { encoding: 'utf8', input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
    return { failed: false, out };
  } catch (error) {
    const out = `${error.stderr ?? ''}\n${error.stdout ?? ''}`;
    if (expect === 'may-error') return { failed: true, out };
    throw new Error(`probe psql failed: ${out.trim()}`);
  }
};

/** Call available_slots inside a hard statement timeout. */
const slotsProbe = (service, daySql) => {
  const r = psql(
    `begin;
     set local statement_timeout = '${TIMEOUT}';
     select public.available_slots('${DOCTOR}', '${service}', ${daySql});
     rollback;`,
    { expect: 'may-error' },
  );
  return {
    timedOut: !r.failed && /statement timeout/i.test(r.out),
    raw: r.out,
  };
};

/**
 * Extract every available_slots definition (up to its revoke line) from a
 * repo migration file.
 */
const definitionsFrom = (file) => {
  const raw = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
  const blocks = [];
  const re = /create or replace function public\.available_slots\(/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const rev = raw.indexOf('revoke execute on function public.available_slots', m.index);
    if (rev < 0) throw new Error(`${file}: available_slots definition has no revoke line`);
    blocks.push(raw.slice(m.index, rev));
  }
  if (blocks.length === 0) throw new Error(`${file}: no available_slots definitions found`);
  return blocks;
};

const orgFunctionBlock = definitionsFrom('20261027093000_online_booking.sql')[0];

// Restoration blocks: the three bounded eras in order. The multi-service
// migration ships TWO definitions (the array form, then the single-service
// delegator), so its file slices twice.
const restoreBlocks = [
  ...definitionsFrom('20261027101500_available_slots_bounded_minutes.sql'),
  ...definitionsFrom('20261028150000_available_slots_dedup_overlapping_windows.sql'),
  ...definitionsFrom('20261102100000_multi_service_appointments.sql'),
];

const definitionState = () => {
  const { out } = psql(
    `select jsonb_object_agg(
       proargtypes::text,
       jsonb_build_object(
         'wrap_loop', prosrc like '%while v_slot_local_time + (v_total_duration%',
         'uses_1440', prosrc like '%1440%'
       )
     )
       from pg_proc
      where proname = 'available_slots' and prokind = 'f';`,
  );
  return JSON.parse(out);
};
const wrapLoopPresent = (state) => Object.values(state).some((s) => s.wrap_loop);

const dayIso = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

/** Last offered slot start for a sweep probe, or null on any parse problem. */
const probeResult = (r) => {
  const jsonLine = r.raw.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{'));
  if (!jsonLine) return { timedOut: /statement timeout/i.test(r.raw), ds: null };
  return { timedOut: /statement timeout/i.test(r.raw), ds: JSON.parse(jsonLine) };
};
const lastSlotStart = (ds, endHHMM, total) => {
  if (!ds || ds.ok !== true || !Array.isArray(ds.slots) || ds.slots.length === 0) return null;
  const last = ds.slots[ds.slots.length - 1].start;
  // Exact-fit boundary the bounded definition must honor: a start is offered
  // iff start + total <= window end (inclusive). Compare in Cairo wall time:
  // the reported instants are UTC (the 23:xx Cairo boundary is 21:xxZ).
  const [h, m] = endHHMM.split(':').map(Number);
  const wantMin = ((h * 60 + m) - total + 1440) % 1440;
  const expectedCairo = `${String(Math.floor(wantMin / 60)).padStart(2, '0')}:${String(wantMin % 60).padStart(2, '0')}`;
  const gotCairo = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(last));
  return { last, expectedCairo, gotCairo, matches: gotCairo === expectedCairo };
};

const sweep = (buffer, endHHMM, offset, label) => {
  psql(`update services set buffer_minutes = ${buffer} where slug = '${PROBE_SERVICE}';`);
  const total = 30 + buffer;
  const r = probeResult(slotsProbe(PROBE_SERVICE, `date '${dayIso(offset)}'`));
  const p = lastSlotStart(r.ds, endHHMM, total);
  record(
    `bounded era: ${label} with total ${total} terminates at the exact fit boundary`,
    !r.timedOut && p !== null && p.matches,
    `last offered Cairo ${p?.gotCairo ?? r.ds?.code}, expected ${p?.expectedCairo}`,
  );
};

try {
  const before = definitionState();
  if (wrapLoopPresent(before)) {
    throw new Error('probe stack already carries a wrap-loop available_slots definition; '
      + 'point the probe at a fully migrated disposable stack.');
  }
  record('precheck: stack is fully migrated (no wrap-loop definition live)', true);

  psql(`begin;
   insert into services (slug, is_active, duration_minutes, buffer_minutes, price_egp,
                         name_ar, name_en, description_ar, description_en)
   values ('${PROBE_SERVICE}', true, 30, 0, 5.00, 'بروب', 'wrap probe ${RUN_TAG}', '', '');
   insert into doctor_services (doctor_slug, service_slug, price_egp)
   values ('${DOCTOR}', '${PROBE_SERVICE}', 5.00);
   insert into schedule_exceptions (doctor_slug, exception_date, kind, starts_at_local, ends_at_local)
   values ('${DOCTOR}', current_date + ${DAY_A}, 'hours', '09:00', '23:30'),
          ('${DOCTOR}', current_date + ${DAY_B}, 'hours', '09:00', '23:45');
   commit;`);

  // ---------------- bounded era: termination at every probed total ----------
  sweep(0, '23:30', DAY_A, 'window ends 23:30');
  sweep(0, '23:45', DAY_B, 'window ends 23:45');
  sweep(15, '23:30', DAY_A, 'window ends 23:30');
  sweep(15, '23:45', DAY_B, 'window ends 23:45');
  sweep(30, '23:30', DAY_A, 'window ends 23:30');
  sweep(30, '23:45', DAY_B, 'window ends 23:45');
  sweep(45, '23:30', DAY_A, 'window ends 23:30');
  sweep(45, '23:45', DAY_B, 'window ends 23:45');

  // ---------------- wrap era: swap in the original definition ---------------
  psql(orgFunctionBlock);
  psql(`revoke execute on function public.available_slots(text, text, date) from public, anon, authenticated;
        grant execute on function public.available_slots(text, text, date) to anon, authenticated;`);
  const wrapState = definitionState();
  record('wrap era: original 20261027093000 definition is live', wrapLoopPresent(wrapState));

  // Threshold case 1: ends 23:30, total 30 -> the first non-fitting grid
  // candidate is 23:15 (span 23:15+30 = 23:45, still unwrapped), so the loop
  // exits cleanly last offering 23:00.
  psql(`update services set buffer_minutes = 0 where slug = '${PROBE_SERVICE}';`);
  const term = probeResult(slotsProbe(PROBE_SERVICE, `date '${dayIso(DAY_A)}'`));
  const termParse = lastSlotStart(term.ds, '23:30', 30);
  record(
    'wrap era: window ends 23:30 with total 30 terminates',
    !term.timedOut && termParse !== null && termParse.matches,
    `last offered Cairo ${termParse?.gotCairo ?? term.ds?.code}, expected ${termParse?.expectedCairo}`,
  );

  // Threshold case 2: ends 23:45, total 30 -> the first non-fitting
  // candidate is 23:30, whose span wraps to 00:00 and satisfies the
  // comparison again -> infinite loop, stopped only by the timeout.
  const hang30 = slotsProbe(PROBE_SERVICE, `date '${dayIso(DAY_B)}'`);
  record(
    'wrap era: window ends 23:45 with total 30 hangs',
    hang30.timedOut || /statement timeout/i.test(hang30.raw),
    hang30.raw.split('\n').find((l) => /statement timeout/i.test(l)) ?? '',
  );

  // Threshold generalizes: 23:45 window with total 45 hangs the same way
  // (first non-fitting candidate 23:15 wraps to 00:00).
  psql(`update services set buffer_minutes = 15 where slug = '${PROBE_SERVICE}';`);
  const hang45 = slotsProbe(PROBE_SERVICE, `date '${dayIso(DAY_B)}'`);
  record(
    'wrap era: window ends 23:45 with total 45 hangs as well',
    hang45.timedOut || /statement timeout/i.test(hang45.raw),
    hang45.raw.split('\n').find((l) => /statement timeout/i.test(l)) ?? '',
  );
} finally {
  // ---------------- restoration + cleanup (always runs) --------------------
  let restoreOk = false;
  try {
    for (const block of restoreBlocks) {
      psql(block);
    }
    psql(`revoke execute on function public.available_slots(text, text, date) from public, anon, authenticated;
          revoke execute on function public.available_slots(text, text[], date) from public, anon, authenticated;
          grant execute on function public.available_slots(text, text, date) to anon, authenticated;
          grant execute on function public.available_slots(text, text[], date) to anon, authenticated;`);
    restoreOk = !wrapLoopPresent(definitionState());
  } catch (error) {
    record('restoration: bounded definitions are live again', false, String(error));
  }
  if (restoreOk) record('restoration: bounded definitions are live again', true);

  try {
    psql(`begin;
     delete from doctor_services
      where doctor_slug = '${DOCTOR}' and service_slug = '${PROBE_SERVICE}';
     delete from services where slug = '${PROBE_SERVICE}';
     delete from schedule_exceptions
      where doctor_slug = '${DOCTOR}'
        and kind = 'hours'
        and starts_at_local = '09:00:00'
        and exception_date >= current_date;
     commit;`);
    const leak = psql(
      `select count(*) from services where slug like 'wrap-probe-%'
       union all
       select count(*) from schedule_exceptions
        where kind = 'hours' and starts_at_local = '09:00:00' and exception_date >= current_date;`,
    );
    const clean = leak.out.split('\n').filter((l) => l.trim() !== '').every((c) => Number(c) === 0);
    record('cleanup: no probe fixture rows remain', clean, leak.out.trim());
  } catch (error) {
    record('cleanup: no probe fixture rows remain', false, String(error));
  }
}

const passed = results.filter(Boolean).length;
console.log(`\nprobe run ${RUN_TAG}: ${passed}/${results.length} checks passed.`);
if (passed !== results.length) {
  process.exitCode = 1;
} else {
  process.exitCode = 0;
}
