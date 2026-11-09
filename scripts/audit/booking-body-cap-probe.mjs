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
 *   booking:  records, per size class (1 MB, 10 MB, 100 MB), either the
 *             persisted row size read back from `appointments.notes`, or
 *             the rejection status of the first body rejected by the
 *             gateway/PostgREST layer.
 *   contact:  records the sibling caps holding locally (5000 accepted,
 *             5001 and 1 MB rejected by the schema check).
 *
 * Run: node scripts/audit/booking-body-cap-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL          - the disposable stack's API URL (loopback)
 *   SUPABASE_TEST_ANON_KEY     - its anon key (visitor path)
 *   SUPABASE_TEST_PROJECT_ID   - its supabase project id (container
 *                                supabase_db_<project_id> provides psql)
 *
 * Probe fixtures (a probe service + eligibility pair + one hours-exception
 * window) and every probe row (bookings, contact messages, patients) are
 * swept in the always-running cleanup phase.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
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
const DOCTOR = 'dr-mariam-ahmed';
const PHONE = '+201012345678';
const MARKER_PREFIX = 'bodycap-probe';
const RUN_TAG = crypto.randomBytes(4).toString('hex');
const PROBE_SERVICE = `bodycap-${RUN_TAG}`;
const FULL_NAME = `Bodycap Probe ${RUN_TAG}`; // every probe row keys on this
const SIZES = [
  ['1 MB', 1 * 1024 * 1024],
  ['10 MB', 10 * 1024 * 1024],
  ['100 MB', 100 * 1024 * 1024],
];
// Distinct booking slots so a filled slot never blocks the next probe call.
const SLOT_HOURS = [9, 10, 11];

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

const dayIso = (() => {
  const d = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  return d;
})();

/**
 * POST a JSON body to the stack. bodyText is the raw JSON string (built with
 * a placeholder so progressive-sized bodies can stream without re-stringify).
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
  req.on('error', reject);
  req.end(bodyBuffer);
});

/** Persisted size of the probe's booking notes rows (psql read-back). */
const bookedNotesSizes = () => {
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
     delete from public.contact_messages
      where full_name like 'Bodycap Probe %' or full_name = '${FULL_NAME}';
     -- patients table only exists on stacks past the patient-records era
     do $$ begin
       if to_regclass('public.patients') is not null then
         delete from public.patients where full_name = '${FULL_NAME}';
       end if;
     end $$;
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
      where full_name like 'Bodycap Probe %'),
    (select count(*) from public.services
      where slug like 'bodycap-%');`,
);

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

  // ---------------- booking: progressive anonymous bodies ------------------
  let firstRejection = null;
  const sizeFacts = [];
  for (let slotIndex = 0; slotIndex < SIZES.length; slotIndex++) {
    const [label, bytes] = SIZES[slotIndex];
    const slotHour = String(SLOT_HOURS[slotIndex]).padStart(2, '0');
    const notesText = `${MARKER_PREFIX}-${RUN_TAG}-${label}-${'a'.repeat(bytes)}`;
    const payload = JSON.stringify({
      p_doctor: DOCTOR,
      p_services: [PROBE_SERVICE],
      p_start: `${dayIso}T${slotHour}:00:00+02:00`,
      p_full_name: FULL_NAME,
      p_phone: PHONE,
      p_notes: notesText,
    });
    const r = await postJson('/rest/v1/rpc/book_appointment', payload);
    if (r.status === 200) {
      const persisted = bookedNotesSizes();
      sizeFacts.push(`${label}: accepted (HTTP ${r.status}), persisted notes row max ${persisted} bytes`);
      note(`booking ${label}`, `accepted, persisted ${persisted} bytes`);
      if (persisted < bytes) {
        record(`booking ${label}: persisted row size matches the submitted body`, false, `expected >= ${bytes}, got ${persisted}`);
      } else {
        record(`booking ${label}: accepted and persisted verbatim`, true, `${persisted} bytes stored`);
      }
    } else {
      sizeFacts.push(`${label}: REJECTED (HTTP ${r.status}): ${r.body.trim().slice(0, 120)}`);
      firstRejection = { label, status: r.status, body: r.body };
      note(`booking ${label}`, `REJECTED HTTP ${r.status}: ${r.body.trim().slice(0, 120)}`);
      record(`booking ${label}: first rejection recorded`, true, `HTTP ${r.status}`);
      break;
    }
  }

  const biggestStored = bookedNotesSizes();
  record(
    `booking: probe executed with a recorded outcome per size class (sizes tried: ${sizeFacts.length})`,
    sizeFacts.length >= 1,
    sizeFacts.join(' | '),
  );
  if (biggestStored > 0) {
    note('booking: largest persisted probe notes row', `${biggestStored} bytes (approx. ${(biggestStored / 1024 / 1024).toFixed(1)} MB)`);
  } else {
    note('booking: no probe booking row persisted (rejected at the gateway or behind an overlap)');
  }

  // ---------------- contact: the sibling anonymous path --------------------
  const contactPayload = (msgChars) => JSON.stringify({
    full_name: FULL_NAME.length <= 160 ? FULL_NAME : FULL_NAME.slice(0, 160),
    email: 'bodycap-probe@example.invalid',
    message: 'x'.repeat(msgChars),
  });
  const acceptedContact = await postJson('/rest/v1/contact_messages', contactPayload(5000));
  record(
    'contact sibling: 5000-character message passes the anonymous path (cap 5000 holds)',
    acceptedContact.status === 201,
    `HTTP ${acceptedContact.status} ${acceptedContact.body.trim().slice(0, 60)}`,
  );
  const overContact = await postJson('/rest/v1/contact_messages', contactPayload(5001));
  record(
    'contact sibling: 5001-character message rejected by the schema cap',
    overContact.status === 400 && /check|length|5000/i.test(overContact.body),
    `HTTP ${overContact.status} ${overContact.body.trim().slice(0, 90)}`,
  );
  const hugeContact = await postJson('/rest/v1/contact_messages', contactPayload(1 * 1024 * 1024));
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
