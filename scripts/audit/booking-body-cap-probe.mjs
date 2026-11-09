#!/usr/bin/env node
/**
 * Automated probe for audit ticket #101 (audit lead 4:
 * `book_appointment/unbounded-patient-text`), spec #96.
 *
 * Proves — on one disposable local Supabase stack — how a single anonymous
 * booking call behaves with progressively sized free-text (`p_notes`),
 * where the handler enforces only minimums (name/phone/email) and stores
 * the trimmed text verbatim into the uncapped `appointments.notes` column,
 * and compares that against the sibling anonymous contact path whose
 * schema caps are 160/5000 (`contact_messages.full_name`/`.message`).
 *
 *   booking:  drives the progressive-body ladder (1 MB, 10 MB, 100 MB) and
 *             stops at the first rejection — a gateway/PostgREST HTTP error
 *             OR a handler business rejection (HTTP 200 with `ok:false` in
 *             the RPC body). For every accepted size it records the
 *             persisted notes-row size read back from `appointments.notes`
 *             (filtered to that size's marker); for the first rejection it
 *             records the rejected status.
 *   contact:  records the sibling caps holding locally (5000 accepted;
 *             5001-char message, 161-char name, and 1 MB message rejected
 *             by the schema check).
 *
 * Run: node scripts/audit/booking-body-cap-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL          - the disposable stack's API URL (loopback)
 *   SUPABASE_TEST_ANON_KEY     - its anon key (visitor path)
 *   SUPABASE_TEST_PROJECT_ID   - its supabase project id (container
 *                                supabase_db_<project_id> provides psql)
 *
 * Probe fixtures (a probe service + eligibility pair + one hours-exception
 * window) and every probe row (bookings, contact messages, patient records)
 * are swept in the always-running cleanup phase. Slot timestamps and the
 * fixture day are derived in SQL (Cairo local time) so the ladder survives
 * DST transitions.
 */

import { execFileSync } from 'node:child_process';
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
  console.error(`booking-body-cap-probe: ${configProblem}.`);
  process.exit(1);
}

const BASE = PROBE_STACK_URL.replace(/\/$/, '');
const container = `supabase_db_${PROJECT_ID}`;
const RPC_PATH = '/rest/v1/rpc/book_appointment';
const CONTACT_PATH = '/rest/v1/contact_messages';
const DOCTOR = 'dr-mariam-ahmed';
const PHONE = '+201012345678';
const EMAIL = 'bodycap-probe@example.invalid';
const NAME_MARKER_PREFIX = 'Bodycap Probe';
const MARKER_PREFIX = 'bodycap-probe';
const SERVICE_PREFIX = 'bodycap';
const RUN_TAG = crypto.randomBytes(4).toString('hex');
const PROBE_SERVICE = `${SERVICE_PREFIX}-${RUN_TAG}`;
const FULL_NAME = `${NAME_MARKER_PREFIX} ${RUN_TAG}`; // every probe row keys on this
const NAME_LIKE = `${NAME_MARKER_PREFIX} %`;
const TIMEZONE = 'Africa/Cairo';
// Sibling schema caps under comparison (contact_messages CHECKs).
const CAP_MESSAGE = 5000;
const CAP_MESSAGE_BREACH = CAP_MESSAGE + 1;
const CAP_NAME = 160;
const CAP_NAME_BREACH = CAP_NAME + 1;
const MB = 1024 * 1024;
const BIG_MESSAGE = 1 * MB;
const REQUEST_TIMEOUT_MS = 120000; // abort a hung gateway call so cleanup runs
const SIZES = [
  ['1 MB', 1 * MB],
  ['10 MB', 10 * MB],
  ['100 MB', 100 * MB],
];
// Distinct booking slots so a filled slot never blocks the next probe call.
const SLOT_HOURS = ['09:00', '10:00', '11:00'];

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const note = (label, detail) => {
  console.log(`NOTE  ${label}${detail ? `  ${detail}` : ''}`);
};

/** psql on the probe stack. */
const psql = (sql) => execFileSync('docker', [
  'exec', '-i', container, 'psql', '-U', 'supabase_admin', '-d', 'postgres',
  '-t', '-A', '-v', 'ON_ERROR_STOP=1',
], { encoding: 'utf8', input: sql });

/**
 * POST a JSON body to the stack with a timeout, so a hung gateway call
 * cannot stall the always-running cleanup.
 */
const postJson = (pathName, bodyBuffer) => new Promise((resolve, reject) => {
  const req = http.request(`${BASE}${pathName}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: ANON_KEY, // visitor path: anon key, no Authorization bearer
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
  req.end(bodyBuffer);
});

/** Parse the RPC's HTTP-200 body; null when not JSON (gateway text etc.). */
const rpcBody = (status, body) => {
  if (status !== 200) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

/** Persisted notes-row size for the given size class (marker-filtered). */
const notesRowSize = (label) => {
  const out = psql(
    `select coalesce(max(octet_length(btrim(notes))), 0)
       from public.appointments
      where notes like '${MARKER_PREFIX}-${RUN_TAG}-${label}-%';`,
  );
  return Number(out.trim());
};

/** Largest persisted probe notes row across all size classes (NOTE only). */
const largestProbeNotesRow = () => {
  const out = psql(
    `select coalesce(max(octet_length(btrim(notes))), 0)
       from public.appointments where notes like '${MARKER_PREFIX}-${RUN_TAG}-%';`,
  );
  return Number(out.trim());
};

/** Delete every probe row (leaked earlier runs included); safe to repeat. */
const sweepProbeRows = () => psql(`begin;
     delete from public.appointment_services
      where appointment_id in (select id from public.appointments where notes like '${MARKER_PREFIX}-%');
     delete from public.appointments where notes like '${MARKER_PREFIX}-%';
     -- patient_records holds the RPC's patient upsert (full_name/phone/email);
     -- schedule the sweep after appointments so the FK never dangles.
     delete from public.patient_records where full_name like '${NAME_LIKE}';
     delete from public.contact_messages where full_name like '${NAME_LIKE}';
     delete from public.doctor_services
      where service_slug = '${PROBE_SERVICE}' or service_slug like '${MARKER_PREFIX}-%';
     delete from public.services
      where slug = '${PROBE_SERVICE}' or slug like '${MARKER_PREFIX}-%';
     delete from public.schedule_exceptions
      where doctor_slug = '${DOCTOR}' and exception_date = date '${dayIso}'
        and starts_at_local = '09:00:00' and ends_at_local = '23:30:00';
     commit;`);

const leakCheck = () => psql(
  `select
    (select count(*) from public.appointments
      where notes like '${MARKER_PREFIX}-%'),
    (select count(*) from public.contact_messages
      where full_name like '${NAME_LIKE}'),
    (select count(*) from public.patient_records
      where full_name like '${NAME_LIKE}'),
    (select count(*) from public.services
      where slug like '${SERVICE_PREFIX}-%');`,
);

// Fixture day + slot timestamptzs derived in SQL (Cairo local) so nothing
// drifts around DST transitions.
const { dayIso, slotStarts } = (() => {
  const out = psql(`
    select to_char(current_date + 20, 'YYYY-MM-DD');
    select string_agg(to_char(((current_date + 20 + s.h) at time zone '${TIMEZONE}'),
                               'YYYY-MM-DD"T"HH24:MI:SSOF'), ',')
      from (values ('09:00'::time), ('10:00'::time), ('11:00'::time)) as s(h);`);
  const [day, slots] = out.trim().split('\n');
  return { dayIso: day, slotStarts: slots.split(',') };
})();

try {
  // Re-runs must be safe: sweep any leaked rows from an earlier run first.
  sweepProbeRows();

  // Fixture: probe service + eligibility pair + one hours-exception window.
  psql(`begin;
   insert into public.services (slug, is_active, duration_minutes, buffer_minutes, price_egp,
                                name_ar, name_en, description_ar, description_en)
   values ('${PROBE_SERVICE}', true, 30, 0, 5.00, 'بروب', 'body probe ${RUN_TAG}', '', '');
   insert into public.doctor_services (doctor_slug, service_slug, price_egp)
   values ('${DOCTOR}', '${PROBE_SERVICE}', 5.00)
   on conflict (doctor_slug, service_slug) do nothing;
   insert into public.schedule_exceptions (doctor_slug, exception_date, kind, starts_at_local, ends_at_local)
   values ('${DOCTOR}', date '${dayIso}', 'hours', '09:00', '23:30')
   on conflict (doctor_slug, exception_date) do nothing;
   commit;`);
  // on conflict do nothing can silently ride over a real same-day row, so
  // assert the fixture window exists before any booking call runs.
  const fixtureWindow = Number(psql(
    `select count(*) from public.schedule_exceptions
      where doctor_slug = '${DOCTOR}' and exception_date = date '${dayIso}'
        and kind = 'hours' and starts_at_local = '09:00:00' and ends_at_local = '23:30:00';`,
  ).trim());
  record(
    'fixture: probe service installed and the hours window actually applied',
    fixtureWindow === 1,
    `hours window rows for ${dayIso}: ${fixtureWindow}`,
  );

  // ---------------- booking: progressive anonymous bodies ------------------
  const sizeFacts = [];
  for (let slotIndex = 0; slotIndex < SIZES.length; slotIndex++) {
    const [label, bytes] = SIZES[slotIndex];
    const notesText = `${MARKER_PREFIX}-${RUN_TAG}-${label}-${'a'.repeat(bytes)}`;
    const payload = JSON.stringify({
      p_doctor: DOCTOR,
      p_services: [PROBE_SERVICE],
      p_start: slotStarts[slotIndex],
      p_full_name: FULL_NAME,
      p_phone: PHONE,
      p_notes: notesText,
    });
    const r = await postJson(RPC_PATH, payload);
    const handlerBody = rpcBody(r.status, r.body);
    const handlerRejected = handlerBody?.ok === false;
    if (r.status === 200 && !handlerRejected) {
      const persisted = notesRowSize(label);
      sizeFacts.push(`${label}: accepted (HTTP ${r.status}), persisted notes row ${persisted} bytes`);
      note(`booking ${label}`, `accepted, persisted ${persisted} bytes`);
      if (persisted < bytes) {
        record(`booking ${label}: persisted row size matches the submitted body`, false, `expected >= ${bytes}, got ${persisted}`);
      } else {
        record(`booking ${label}: accepted and persisted verbatim`, true, `${persisted} bytes stored`);
      }
    } else {
      // First rejection — gateway/PostgREST HTTP error or handler
      // business rejection (ok:false) — stops the ladder per the spec.
      const detail = handlerRejected
        ? `HTTP 200 handler rejection: ${r.body.trim().slice(0, 120)}`
        : `HTTP ${r.status}: ${r.body.trim().slice(0, 120)}`;
      sizeFacts.push(`${label}: REJECTED (${detail})`);
      note(`booking ${label}`, `REJECTED ${detail}`);
      record(`booking ${label}: first rejection recorded`, true, detail);
      break;
    }
  }

  const biggestStored = largestProbeNotesRow();
  record(
    `booking: probe executed with a recorded outcome per size class (sizes tried: ${sizeFacts.length})`,
    sizeFacts.length >= 1,
    sizeFacts.join(' | '),
  );
  if (biggestStored > 0) {
    note('booking: largest persisted probe notes row', `${biggestStored} bytes (approx. ${(biggestStored / MB).toFixed(1)} MB)`);
  } else {
    note('booking: no probe booking row persisted (rejected before persistence)');
  }

  // ---------------- contact: the sibling anonymous path --------------------
  const contactPayload = (name, msgChars) => JSON.stringify({
    full_name: name,
    email: EMAIL,
    message: 'x'.repeat(msgChars),
  });
  const acceptedContact = await postJson(CONTACT_PATH, contactPayload(FULL_NAME, CAP_MESSAGE));
  record(
    `contact sibling: ${CAP_MESSAGE}-character message passes the anonymous path (cap ${CAP_MESSAGE} holds)`,
    acceptedContact.status === 201,
    `HTTP ${acceptedContact.status} ${acceptedContact.body.trim().slice(0, 60)}`,
  );
  const overContact = await postJson(CONTACT_PATH, contactPayload(FULL_NAME, CAP_MESSAGE_BREACH));
  record(
    `contact sibling: ${CAP_MESSAGE_BREACH}-character message rejected by the schema cap`,
    overContact.status === 400 && /check|length|5000/i.test(overContact.body),
    `HTTP ${overContact.status} ${overContact.body.trim().slice(0, 90)}`,
  );
  const overName = await postJson(CONTACT_PATH, contactPayload(`${FULL_NAME} ${'x'.repeat(CAP_NAME)}`, 100));
  record(
    `contact sibling: ${CAP_NAME_BREACH}-character full_name rejected by the schema cap`,
    overName.status === 400 && /check|length|160/i.test(overName.body),
    `HTTP ${overName.status} ${overName.body.trim().slice(0, 90)}`,
  );
  const hugeContact = await postJson(CONTACT_PATH, contactPayload(FULL_NAME, BIG_MESSAGE));
  record(
    'contact sibling: 1 MB message rejected by the schema cap',
    hugeContact.status === 400 && /check|length|5000/i.test(hugeContact.body),
    `HTTP ${hugeContact.status}`,
  );
} finally {
  // ---------------- cleanup (always runs) -----------------------------------
  try {
    sweepProbeRows();
    const leak = leakCheck();
    const clean = leak.trim().split(/[|\n]/).every((c) => Number(c) === 0);
    record('cleanup: no probe fixture rows remain', clean, leak.trim().replace(/\n/g, ', '));
  } catch (error) {
    record('cleanup: no probe fixture rows remain', false, String(error));
  }
}

const passed = results.filter(Boolean).length;
console.log(`\nbooking-body-cap-probe: ${passed}/${results.length} checks passed.`);
process.exitCode = passed === results.length ? 0 : 1;
