#!/usr/bin/env node
/**
 * Automated probe for audit ticket #102 (audit lead 5:
 * `selfservice.toctou.appointment-status-recheck`), spec #96.
 *
 * Settles — on one disposable local Supabase stack — whether a token-holder
 * cancel/reschedule racing a concurrent staff direct-table status flip can
 * silently mutate a non-confirmed appointment row, or aborts safely.
 *
 * Deterministic two-session interleaving (the mutator RPC is atomic, so the
 * "entry snapshot then hold before the update" window is reproduced with a
 * row lock held open in front of it):
 *
 *   session O (flipper):  begin; select ... for update;  <- parks the
 *                         mutator waiting on that row lock
 *   visitor/mutator:      self-service RPC call fires and blocks on the
 *                         appointment row lock (cancel's entry snapshot
 *                         read; reschedule's locked status re-check), so
 *                         the staff flip lands while the mutator is
 *                         parked between its snapshot and its guarded
 *                         UPDATE
 *   session O:            update appointments set status = '<flip>';
 *                         commit;  <- the flip lands while the mutator is
 *                                     parked at its own re-check
 *   result:               record the RPC outcome (ok:false 'unavailable',
 *                         or an abort, or a silent mutation) plus the
 *                         committed row state (status, tokens, schedule)
 *
 * Outcomes are exercised for cancel and reschedule, under the stack's
 * default transaction isolation and again after switching the database
 * default to REPEATABLE READ (restored after the leg). Both commit
 * orderings are recorded: the mutator parked on the row lock while the
 * flip commits (cancel's entry snapshot read IS that lock read; for
 * reschedule it is the locked status re-check after its unlocked entry
 * read), and the reverse ordering where the flip commits first and the
 * mutator runs after it.
 *
 * Run: node scripts/audit/selfservice-status-race-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL          - the disposable stack's API URL (loopback)
 *   SUPABASE_TEST_ANON_KEY     - its anon key (visitor path, HTTP leg)
 *   SUPABASE_TEST_PROJECT_ID   - its supabase project id (container
 *                                supabase_db_<project_id> provides psql)
 *
 * Probe fixtures (probe service + eligibility pair + one hours-exception
 * window, a confirmed appointment per scenario and live token rows) and
 * every probe row (appointments, tokens, webhook event rows) are swept in
 * the always-running cleanup phase. Slot timestamps and the fixture day
 * are derived in SQL (Cairo local time) so the ladder survives DST.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import process from 'node:process';

const PROBE_STACK_URL = process.env.SUPABASE_TEST_URL;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const PROJECT_ID = process.env.SUPABASE_TEST_PROJECT_ID;

const configProblem =
  !PROBE_STACK_URL ? 'SUPABASE_TEST_URL must be set'
    : !ANON_KEY ? 'SUPABASE_TEST_ANON_KEY must be set'
      : !PROJECT_ID ? 'SUPABASE_TEST_PROJECT_ID must be set'
        : !['localhost', '127.0.0.1', '::1'].includes(String(new URL(PROBE_STACK_URL).hostname))
          ? 'SUPABASE_TEST_URL must be loopback'
          : null;
if (configProblem) {
  console.error(`selfservice-status-race-probe: ${configProblem}.`);
  process.exit(1);
}

const BASE = PROBE_STACK_URL.replace(/\/$/, '');
const container = `supabase_db_${PROJECT_ID}`;
const DOCTOR = 'dr-mariam-ahmed';
const PHONE = '+201012345678';
const NAME_MARKER = 'Race Probe';
const SERVICE_MARKER = 'race';
const TIMEZONE = 'Africa/Cairo';
const RUN_TAG = crypto.randomBytes(4).toString('hex');
const PROBE_SERVICE = `${SERVICE_MARKER}-${RUN_TAG}`;
const CANCEL_URL = `${BASE}/rest/v1/rpc/self_service_cancel`;
const RESCHEDULE_URL = `${BASE}/rest/v1/rpc/self_service_reschedule`;
const REQUEST_TIMEOUT_MS = 120000;
const PARK_POLL_MS = 200;
const PARK_POLLS = 40; // 8 s ceiling for block-park detection
const SERIALIZATION_RX = /40001|could not serialize/i;
// Distinct booking slots: anchors 0-5 (one per scenario) and target hours
// 6-7 (reschedule p_start) so the doctor-overlap exclusion never blocks a
// fresh confirmed fixture row and targets never collide with an anchor.
const SLOT_HOURS = ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00'];

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const note = (label, detail) => {
  console.log(`NOTE  ${label}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** psql on the probe stack. */
const psql = (sql) => execFileSync('docker', [
  'exec', '-i', container, 'psql', '-U', 'supabase_admin', '-d', 'postgres',
  '-t', '-A', '-q', '-v', 'ON_ERROR_STOP=1',
], { encoding: 'utf8', input: sql });

// Fixture day + slot timestamptzs derived in SQL (Cairo local) so nothing
// drifts around DST transitions (one slot per output row).
const { dayIso, slotStarts } = (() => {
  const hours = SLOT_HOURS.map((h) => h.slice(0, 2)).join(',');
  const out = psql(`
    select to_char(current_date + 20, 'YYYY-MM-DD');
    select to_char(((current_date + 20 + make_time(h::int, 0, 0)) at time zone '${TIMEZONE}'),
                   'YYYY-MM-DD"T"HH24:MI:SSOF')
      from unnest(string_to_array('${hours}', ',')) as t(h);`);
  const lines = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const [day, ...slots] = lines;
  return { dayIso: day, slotStarts: slots };
})();

/**
 * One psql REPL-style session, for parked multi-statement choreography.
 * Ack-sentinel protocol: a step resolves when its `\echo RACE_ACK_N__`
 * line reaches stdout, or when psql exits (recorded as an error result).
 */
class PsqlSession {
  constructor() {
    this.child = spawn('docker', [
      'exec', '-i', container, 'psql', '-U', 'supabase_admin', '-d', 'postgres',
      '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.seq = 0;
    this.buf = '';
    this.pending = null;
    this.child.stdin.write('\\set VERBOSITY verbose\n\\pset pager off\n');
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.route(chunk, false));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => this.route(chunk, true));
    this.child.on('exit', (code) => {
      this.exitCode = code;
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        pending.resolve({ status: 'exited', text: (this.errText || '').trim().slice(0, 400) });
      }
    });
    this.child.on('error', (error) => {
      this.spawnError = String(error);
    });
    openSessions.push(this);
  }

  route(chunk, isErr) {
    if (isErr) {
      this.errText = (this.errText || '') + chunk;
    }
    this.buf += chunk;
    if (!this.pending) return;
    const ack = `RACE_ACK_${this.pending.seq}__`;
    const at = this.buf.indexOf(ack);
    if (at === -1) return;
    const since = this.buf.slice(this.pending.start, at).trim();
    this.buf = this.buf.slice(at + ack.length);
    const pending = this.pending;
    this.pending = null;
    pending.resolve({ status: 'ok', text: since });
  }

  /** Send SQL and resolve once its sentinel echo arrives (or psql exits). */
  send(sql) {
    const seq = ++this.seq;
    return new Promise((resolve) => {
      this.pending = { seq, start: this.buf.length, resolve };
      this.child.stdin.write(`${sql}\n\\echo RACE_ACK_${seq}__\n`);
    });
  }
}

/** Sessions live for registration; the finally sweep closes them all. */
const openSessions = [];

/** Kill a parked session (abandons its open transaction). */
const closeSession = (session) => {
  try {
    session.child.stdin.destroy();
    session.child.kill();
  } catch {
    /* already gone */
  }
};

/**
 * POST the visitor's RPC call. Anonymous apikey, no bearer — the exact
 * token-holder path the audit lead describes.
 */
const postJson = (url, payload) => new Promise((resolve, reject) => {
  const req = http.request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: ANON_KEY,
    },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({
      status: res.statusCode ?? 0,
      body: Buffer.concat(chunks).toString('utf8').slice(0, 400),
    }));
  });
  req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS} ms`)));
  req.on('error', reject);
  req.end(JSON.stringify(payload));
});

/** sha256 hex token hash, matching extensions.digest(...) in the RPCs. */
const tokenHash = (token) => crypto.createHash('sha256').update(token.trim()).digest('hex');

/**
 * Fixture for one scenario: confirmed appointment on its own slot plus a
 * live access token row; returns the row id and the raw token.
 */
const fixtureAppointment = (slotIndex, fullNameSuffix) => {
  const token = crypto.randomBytes(24).toString('hex');
  const fullName = `${NAME_MARKER} ${RUN_TAG} ${fullNameSuffix}`;
  const appointmentTime = `${SLOT_HOURS[slotIndex]} AM`;
  const id = psql(`
    with ins as (
      insert into public.appointments (full_name, phone, service, doctor,
                                       appointment_date, appointment_time,
                                       status, starts_at, duration_minutes,
                                       buffer_minutes)
      values ('${fullName}', '${PHONE}', '${PROBE_SERVICE}', '${DOCTOR}',
              date '${dayIso}', '${appointmentTime}', 'confirmed',
              '${slotStarts[slotIndex]}', 30, 0)
      returning id
    )
    insert into public.appointment_access_tokens (appointment_id, token_hash)
    select id, '${tokenHash(token)}' from ins
    returning appointment_id;`).trim();
  return { id, token, fullName };
};

/** Committed row state for the mutability verdict. */
const rowState = (id) => {
  const out = psql(`
    select a.status, coalesce(a.reschedule_count, 0), count(t.token_hash),
           to_char(a.starts_at, 'YYYY-MM-DD"T"HH24:MI')
      from public.appointments a
      left join public.appointment_access_tokens t on t.appointment_id = a.id
     where a.id = '${id}'
     group by a.id;`).trim();
  const [status, count, tokens, startsAt] = out.split('|');
  return { status, rescheduleCount: Number(count), tokens: Number(tokens), startsAt };
};

/** Delete the scenario rows only (safe to call before every scenario). */
const sweepRaceRows = () => psql(`
     delete from public.appointment_webhook_events
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %');
     delete from public.appointment_access_tokens
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %');
     delete from public.appointments where full_name like '${NAME_MARKER} %';`);

/** Delete every probe row (leaked earlier runs included); safe to repeat. */
const sweepProbeRows = () => psql(`begin;
     delete from public.appointment_webhook_events
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %');
     delete from public.appointment_access_tokens
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %');
     delete from public.appointments where full_name like '${NAME_MARKER} %';
     delete from public.doctor_services where service_slug like '${SERVICE_MARKER}-%';
     delete from public.services where slug like '${SERVICE_MARKER}-%';
     delete from public.schedule_exceptions
      where doctor_slug = '${DOCTOR}' and exception_date = date '${dayIso}'
        and starts_at_local = '09:00:00' and ends_at_local = '23:30:00';
     commit;`);

const leakCheck = () => psql(
  `select
    (select count(*) from public.appointments
      where full_name like '${NAME_MARKER} %'),
    (select count(*) from public.appointment_access_tokens
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %')),
    (select count(*) from public.appointment_webhook_events
      where appointment_id in (select id from public.appointments
                                where full_name like '${NAME_MARKER} %')),
    (select count(*) from public.services
      where slug like '${SERVICE_MARKER}-%');`,
);

/**
 * Wait until the mutator's own backend is parked on our held lock. Narrow
 * to the mutator's query text so a stray instance waiter cannot satisfy
 * this. Returns true when observed (sharpest interleaving evidence), false
 * if we proceeded to the flip anyway (classification still correct —
 * commit ordering decides).
 */
const waitParked = async () => {
  const check = `select count(*) from pg_stat_activity
                   where wait_event_type = 'Lock'
                     and (query ilike '%self_service_cancel%'
                          or query ilike '%self_service_reschedule%');`;
  for (let attempt = 0; attempt < PARK_POLLS; attempt++) {
    const count = Number(psql(check).trim());
    if (count >= 1) return true;
    await sleep(PARK_POLL_MS);
  }
  return false;
};

/**
 * One race scenario under the current session isolation.
 * flip = the staff direct-table status write; ordering:
 *   'park-first'  - the mutator is parked on the row lock while the flip
 *                   commits (the primary two-window reproduction), or
 *   'flip-first'  - the staff flip commits before the mutator runs
 *                   (reverse commit ordering).
 */
const runRace = async ({ mutator, flip, leg, anchorIndex, targetIndex, ordering = 'park-first' }) => {
  const scenario = `${mutator} vs staff ${flip} flip`;
  const outcomeLabel = ordering === 'park-first' ? 'mutator parked on the lock during the flip' : 'flip committed before the mutator';
  const owner = ordering === 'park-first' ? new PsqlSession() : null;
  let parkedObserved = false;
  let rpcCall = null;
  let rpcSession = null;
  let rpcTimer = null;
  try {
    // Leak-safety: clear any leftover probe rows (a previously failed
    // scenario may leave a confirmed row parked on the anchor slot).
    sweepRaceRows();
    const { id, token } = fixtureAppointment(anchorIndex, `${leg} ${mutator} ${ordering} ${flip}`);

    if (ordering === 'flip-first') {
      // Reverse commit ordering: the staff write lands before the mutator.
      psql(`update public.appointments set status = '${flip}' where id = '${id}';`);
    } else {
      // Park: hold the appointment row lock in an uncommitted transaction.
      const parked = await owner.send(
        `begin; select id from public.appointments where id = '${id}' for update;`,
      );
      if (parked.status !== 'ok') {
        record(`${scenario} (${leg}): park (row lock) acquired`, false, parked.text || 'session exited at park');
        return;
      }
    }

    // Fire the visitor call without awaiting: it must park on the lock.
    if (leg === 'read committed') {
      rpcCall = mutator === 'cancel'
        ? postJson(CANCEL_URL, { p_token: token })
        : postJson(RESCHEDULE_URL, { p_token: token, p_start: slotStarts[targetIndex] });
    } else {
      // REPEATABLE READ leg: an explicit txn whose isolation is what the
      // hosted default would deliver (the owner's Stage 2 record decides).
      rpcSession = new PsqlSession();
      const call = mutator === 'cancel'
        ? `select public.self_service_cancel('${token}');`
        : `select public.self_service_reschedule('${token}', '${slotStarts[targetIndex]}');`;
      rpcCall = Promise.race([
        (async () => {
          const begin = await rpcSession.send('begin transaction isolation level repeatable read;');
          if (begin.status !== 'ok') return { status: 'session-exit', text: begin.text };
          const callStep = await rpcSession.send(call);
          if (callStep.status !== 'ok') {
            // ON_ERROR_STOP exits psql on the 40001 abort; capture it.
            const exited = await new Promise((resolve) => setTimeout(() => resolve({ status: 'exited', text: (rpcSession.errText || '').trim().slice(0, 400) }), 100));
            return exited;
          }
          const commit = await rpcSession.send('commit;');
          return { status: 'ok', text: commit.text.trim() };
        })(),
        new Promise((resolve) => {
          rpcTimer = setTimeout(() => resolve({ status: 'timeout', text: `no outcome in ${REQUEST_TIMEOUT_MS} ms` }), REQUEST_TIMEOUT_MS);
          rpcTimer.unref?.();
        }),
      ]);
    }

    if (ordering === 'park-first') {
      parkedObserved = await waitParked();
      if (!parkedObserved) {
        note('park detection', 'mutator not observed parked on the lock before the flip (proceeding; commit ordering still decides)');
      }

      // Flip the status + release the lock in the same committed transaction.
      const flipStep = await owner.send(
        `update public.appointments set status = '${flip}' where id = '${id}'; commit;`,
      );
      if (flipStep.status !== 'ok') {
        // The parked call is still pending: swallow its eventual rejection
        // (an unhandled rejection would kill the process post-summary).
        rpcCall.catch(() => {});
        record(`${scenario} (${leg}): flip committed while mutator parked`, false, flipStep.text || 'session exited at flip');
        return;
      }
    }

    // The mutator outcome: a rejected HTTP call must record FAIL, not die.
    let outcome;
    try {
      outcome = await rpcCall;
    } catch (error) {
      record(`${scenario} (${leg}): mutator call resolved`, false, String(error).slice(0, 160));
      return;
    }
    const text = (outcome.text ?? '').trim();
    const body = (outcome.body ?? '').trim();
    const status = outcome.status ?? null;
    const aborted = SERIALIZATION_RX.test(text.slice(0, 160));
    const rpcSaysUnavailable = body ? /"ok"\s*:\s*false/i.test(body) : /"ok"\s*:\s*false/i.test(text);
    const rpcSaysOk = body ? /"ok"\s*:\s*true/i.test(body) : /"ok"\s*:\s*true/i.test(text);
    const unresolved = outcome.status === 'timeout' || (!body && !rpcSaysUnavailable && !rpcSaysOk && !aborted);

    const state = rowState(id);
    const silentMutation = rpcSaysOk
      || (mutator === 'reschedule' && state.rescheduleCount !== 0)
      || state.tokens === 0;
    const rowDetail = `final row: status=${state.status} reschedule_count=${state.rescheduleCount} tokens=${state.tokens}`;
    const outcomeText = unresolved
      ? 'outcome UNRESOLVED'
      : aborted ? 'aborted (SQLSTATE 40001)' : `rejected ${rpcSaysUnavailable ? '(ok:false unavailable)' : `(status ${status})`}`;
    const detail = `${leg}: ${leg === 'read committed' ? `HTTP ${status} ${body.slice(0, 160)}` : `${text.slice(0, 160)}`.trim()} | ${rowDetail}`;
    if (silentMutation) {
      record(`${scenario} (${leg}, ${outcomeLabel}): SILENT MUTATION of the non-confirmed row (race confirmed)`, false, detail);
    } else if (unresolved) {
      record(`${scenario} (${leg}, ${outcomeLabel}): non-confirmed row preserved`, false, `${outcomeText} — evidence incomplete, treat as FAIL | ${detail}`);
    } else {
      record(
        `${scenario} (${leg}, ${outcomeLabel}): non-confirmed row preserved`,
        true,
        `${outcomeText}${parkedObserved ? ' | mutator observed parked on the lock during the flip' : ''} | ${detail}`,
      );
    }
  } finally {
    if (owner) closeSession(owner);
    if (rpcSession) closeSession(rpcSession);
  }
};

// One shard of the fixture shared by every scenario: service + eligibility.
const fixtureShared = () => psql(`begin;
  insert into public.services (slug, is_active, duration_minutes, buffer_minutes, price_egp,
                               name_ar, name_en, description_ar, description_en)
  values ('${PROBE_SERVICE}', true, 30, 0, 5.00, 'بروب', 'race probe ${RUN_TAG}', '', '');
  insert into public.doctor_services (doctor_slug, service_slug, price_egp)
  values ('${DOCTOR}', '${PROBE_SERVICE}', 5.00)
  on conflict (doctor_slug, service_slug) do nothing;
  insert into public.schedule_exceptions (doctor_slug, exception_date, kind, starts_at_local, ends_at_local)
  values ('${DOCTOR}', date '${dayIso}', 'hours', '09:00', '23:30')
  on conflict (doctor_slug, exception_date) do nothing;
  commit;`);

// The finally block must be able to restore the isolation default even if
// the leg throws mid-scenario, so the flip flag lives in the outer scope.
let rrFlipped = false;

try {
  // Re-runs must be safe: sweep any leaked rows from an earlier run first.
  sweepProbeRows();
  fixtureShared();
  const windowRows = Number(psql(
    `select count(*) from public.schedule_exceptions
      where doctor_slug = '${DOCTOR}' and exception_date = date '${dayIso}'
        and kind = 'hours' and starts_at_local = '09:00:00' and ends_at_local = '23:30:00';`,
  ).trim());
  record('fixture: probe service installed and the hours window actually applied', windowRows === 1, `days after: ${dayIso}, window rows: ${windowRows}`);

  // ---------------- leg 1: stack default isolation (READ COMMITTED) --------
  const defaultIso = psql('show default_transaction_isolation;').trim();
  note('stack default_transaction_isolation', defaultIso);
  record(
    'leg 1 precondition: default transaction isolation is READ COMMITTED',
    /read committed/i.test(defaultIso),
    defaultIso,
  );

  // cancel vs cancelled flip, mutator parked first (anchor 0)
  await runRace({ mutator: 'cancel', flip: 'cancelled', leg: 'read committed', anchorIndex: 0, targetIndex: 6 });
  // cancel vs completed flip, mutator parked first (anchor 1)
  await runRace({ mutator: 'cancel', flip: 'completed', leg: 'read committed', anchorIndex: 1, targetIndex: 6 });
  // reschedule vs cancelled flip, mutator parked first (anchor 2, target hour 7)
  await runRace({ mutator: 'reschedule', flip: 'cancelled', leg: 'read committed', anchorIndex: 2, targetIndex: 7 });
  // reverse commit ordering: the staff flip commits before the mutator runs
  await runRace({ mutator: 'cancel', flip: 'cancelled', leg: 'read committed', anchorIndex: 3, targetIndex: 6, ordering: 'flip-first' });
  await runRace({ mutator: 'reschedule', flip: 'cancelled', leg: 'read committed', anchorIndex: 4, targetIndex: 7, ordering: 'flip-first' });

  // ---------------- leg 2: switch the database default to REPEATABLE READ --
  try {
    psql(`alter database postgres set default_transaction_isolation = 'repeatable read';`);
    rrFlipped = true;
  } catch (error) {
    record('leg 2 precondition: database default switched to REPEATABLE READ', false, String(error).slice(0, 200));
  }
  if (rrFlipped) {
    const isoAfter = psql('show default_transaction_isolation;').trim();
    record('leg 2 precondition: database default switched to REPEATABLE READ', /repeatable read/i.test(isoAfter), `show default_transaction_isolation: ${isoAfter}`);

    // The mutator leg runs the RPC inside an explicit RR transaction, so the
    // PostgREST pool's stale connection never mutes the tested isolation.
    await runRace({ mutator: 'cancel', flip: 'cancelled', leg: 'repeatable read', anchorIndex: 5, targetIndex: 6 });
    await runRace({ mutator: 'cancel', flip: 'completed', leg: 'repeatable read', anchorIndex: 6, targetIndex: 7 });
    await runRace({ mutator: 'reschedule', flip: 'cancelled', leg: 'repeatable read', anchorIndex: 7, targetIndex: 6 });

    // ---- restore the stack default (never leave the probe leg behind) -----
    psql(`alter database postgres set default_transaction_isolation = DEFAULT;`);
    const isoRestored = psql('show default_transaction_isolation;').trim();
    record('leg 2 teardown: default transaction isolation restored', /read committed/i.test(isoRestored), `show default_transaction_isolation: ${isoRestored}`);
  }
} finally {
  // ---------------- cleanup (always runs) -----------------------------------
  try {
    for (const session of openSessions) closeSession(session);
    openSessions.length = 0;
  } catch { /* already gone */ }
  try {
    sweepProbeRows();
    if (rrFlipped) psql(`alter database postgres set default_transaction_isolation = DEFAULT;`);
    const leak = leakCheck();
    const clean = leak.trim().split(/[|\n]/).every((c) => Number(c) === 0);
    record('cleanup: no probe fixture rows remain', clean, leak.trim().replace(/\n/g, ', '));
  } catch (error) {
    record('cleanup: no probe fixture rows remain', false, String(error));
  }
}

const passed = results.filter(Boolean).length;
console.log(`\nselfservice-status-race-probe: ${passed}/${results.length} checks passed.`);
process.exitCode = passed === results.length ? 0 : 1;
