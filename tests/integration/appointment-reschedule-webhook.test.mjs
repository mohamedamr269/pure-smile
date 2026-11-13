// Integration tests for issue #166: 12-hour availability labels and the
// self-service links delivered on `appointment.rescheduled` webhook events.
//
// They exercise the DEPLOYED HTTP surface against an ISOLATED local Supabase
// stack: the `public-clinic-api` availability/booking/self-service routes and
// the real `appointment-webhook` Edge Function, which POSTs every delivered
// event to a loopback HTTP sink started by this suite (the sink URL is the
// stack's configured `APPOINTMENT_WEBHOOK_URL`, so the delivered bytes are
// observed exactly as the clinic's workflow would receive them).
//
// What is asserted:
//   - availability labels are Cairo-local 12-hour display strings
//     (`h:mm AM/PM`) while `start` stays the exact UTC instant;
//   - the booking's `appointment.created` event carries the usable
//     self-service URL + cutoffs and the `Idempotency-Key` identity;
//   - a patient link-driven reschedule delivers a `appointment.rescheduled`
//     event that reuses the SAME live token (no rotation) with the cutoffs;
//   - a session-driven reschedule rotates to a FRESH token whose delivered
//     URL actually works while the old token is dead;
//   - the QUEUED payload in `appointment_webhook_events` never contains the
//     raw credential or a `self_service` section;
//   - a booking reference alone authorizes neither lookup nor delivery.
//
// STATE-PRESERVATION CONTRACT (same pattern as the other API suites): fixture
// schedule values it may change (service duration/buffer/price, doctor
// eligibility, weekly hours, schedule exceptions) are SNAPSHOTTED before and
// restored after — row-addressed, never bulk wipes. Appointments, patient
// records, tokens, and queued webhook events it creates are per-run tagged
// (unique phone prefix / run tag) and REMOVED in `after()`; token and event
// rows cascade with their appointments.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL                      - e.g. http://127.0.0.1:54321 (`supabase start`)
//   SUPABASE_TEST_SERVICE_KEY              - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY                 - that stack's anon key
//   SUPABASE_TEST_APPOINTMENT_WEBHOOK_URL  - the loopback sink URL configured
//     as the stack's appointment-webhook APPOINTMENT_WEBHOOK_URL secret,
//     e.g. http://127.0.0.1:54395/webhook/test
//   SUPABASE_TEST_PUBLIC_APP_URL           - the PUBLIC_APP_URL secret
//     configured on the stack's appointment-webhook function (loopback),
//     e.g. http://127.0.0.1:54396
//
// The two webhook env values mirror the stack's function secrets the way the
// admin suite mirrors ADMIN_API_AUDIENCE: set them for the edge runtime
// BEFORE running this suite (e.g. via `supabase secrets set` on a hosted
// project — never — or the local edge runtime's env file), restarting
// `supabase start` afterwards so the function picks them up.
//
// If not configured, this test file fails at load time. It never reports the
// integration coverage as skipped or passed. Every configured URL must be
// loopback; hosted projects are never driven by these tests.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import http from 'node:http';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const SINK_URL = process.env.SUPABASE_TEST_APPOINTMENT_WEBHOOK_URL;
const PUBLIC_APP_URL = process.env.SUPABASE_TEST_PUBLIC_APP_URL;

const isLoopbackHost = (hostname) =>
  ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);

const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopbackStack = isLoopbackHost(stackHost);

// The sink and public-app URLs must be loopback http URLs the local edge
// runtime can actually reach (its local-delivery guard allows http only for
// loopback development hosts).
const parseLoopbackHttpUrl = (raw) => {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
};
const sinkUrl = parseLoopbackHttpUrl(SINK_URL);
const publicAppUrl = parseLoopbackHttpUrl(PUBLIC_APP_URL);

const tested = Boolean(URL && SERVICE_KEY && ANON_KEY && sinkUrl && publicAppUrl) && loopbackStack;

if (!tested) {
  const allSet = [URL, SERVICE_KEY, ANON_KEY, SINK_URL, PUBLIC_APP_URL].every((v) => Boolean(v));
  const reason = !allSet
    ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY '
      + '/ SUPABASE_TEST_APPOINTMENT_WEBHOOK_URL / SUPABASE_TEST_PUBLIC_APP_URL are not set'
    : 'the configured URLs are not all loopback http URLs; hosted projects are never driven';
  throw new Error(`Integration environment unavailable: ${reason}.`);
}

const RUN_TAG = crypto.randomBytes(6).toString('hex');
const FUNCTION_BASE = `${URL}/functions/v1/public-clinic-api/v1`;

const DOCTOR = 'dr-mariam-ahmed';
const SERVICE = 'teeth-cleaning';

const digitsOnly = (hexish) => [...hexish].map((character) => {
  const parsed = Number.parseInt(character, 16);
  return Number.isFinite(parsed) ? String(parsed % 10) : '9';
}).join('');
const PHONE_PREFIX = `+20100${digitsOnly(RUN_TAG.slice(0, 6))}`;
const phoneFor = (n) => `${PHONE_PREFIX}${digitsOnly(n)}`;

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

/** POST (or GET) against the deployed public API with the stack's anon key. */
const apiCall = async (pathSuffix, { method = 'POST', body, headers = {} } = {}) => {
  const response = await globalThis.fetch(`${FUNCTION_BASE}${pathSuffix}`, {
    method,
    headers: {
      authorization: `Bearer ${ANON_KEY}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { __raw: text }; }
  return { status: response.status, headers: response.headers, body: parsed };
};

/** Direct call against the deployed appointment-webhook function (the same
 *  surface the other edge functions dispatch to internally). */
const webhookCall = async (body) => {
  const response = await globalThis.fetch(`${URL}/functions/v1/appointment-webhook`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      authorization: `Bearer ${ANON_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { __raw: text }; }
  return { status: response.status, body: parsed };
};

const availabilityWithPatience = async (path) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await apiCall(path, { method: 'GET' });
    if (res.status !== 429) return res;
    await new Promise((r) => setTimeout(r, 1200));
  }
  return apiCall(path, { method: 'GET' });
};

// ---------------------------------------------------------------------------
// The loopback webhook sink: the receiving end of every delivered event.
// ---------------------------------------------------------------------------

const captured = []; // { id, headers, body, at } — every POST the sink accepts
let sinkServer = null;
let sinkReady = Promise.resolve();

const startSink = () => {
  sinkReady = new Promise((resolve, reject) => {
    sinkServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== sinkUrl.pathname) {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body;
        try { body = JSON.parse(raw); } catch { body = { __raw: raw }; }
        captured.push({ headers: req.headers, body, at: Date.now() });
        res.writeHead(204);
        res.end();
      });
    });
    sinkServer.once('error', reject);
    sinkServer.listen(Number(sinkUrl.port), '127.0.0.1', () => resolve());
  });
  return sinkReady;
};

const stopSink = () =>
  new Promise((resolve) => (sinkServer ? sinkServer.close(() => resolve()) : resolve()));

/** Wait until the sink captured an event matching the predicate. */
const waitForEvent = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = captured.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.fail(
    `no ${label} event arrived at the loopback sink within ${timeoutMs}ms — is the `
    + `stack's appointment-webhook function configured with APPOINTMENT_WEBHOOK_URL `
    + `${SINK_URL} and PUBLIC_APP_URL ${PUBLIC_APP_URL}?`,
  );
};

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

const tokenFromUrl = (selfServiceUrl) => {
  const prefix = `${PUBLIC_APP_URL.replace(/\/+$/, '')}/appointment/`;
  assert.ok(
    typeof selfServiceUrl === 'string' && selfServiceUrl.startsWith(prefix),
    `self_service.url must be built from the configured PUBLIC_APP_URL (got ${JSON.stringify(selfServiceUrl)})`,
  );
  const token = selfServiceUrl.slice(prefix.length);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, 'the delivered one-use token');
  return token;
};

// ---------------------------------------------------------------------------
// Fixtures (snapshot → install → restore), mirroring the other API suites.
// ---------------------------------------------------------------------------

let service; // service-role client: snapshot/restore + this suite's own rows only
let snapshot = null;
const createdAppointmentIds = [];
const createdPatientIds = [];

const snapshotState = async () => {
  const [svc, doctors, elig, weekly, exc] = await Promise.all([
    service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').eq('slug', SERVICE).maybeSingle(),
    service.from('doctors').select('slug').eq('slug', DOCTOR).maybeSingle(),
    service.from('doctor_services').select('*').eq('doctor_slug', DOCTOR),
    service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
    service.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
  ]);
  for (const r of [svc, doctors, elig, weekly, exc]) assert.ifError(r.error);
  return {
    serviceRow: svc.data,
    doctorRow: doctors.data,
    eligibility: elig.data ?? [],
    weeklyHours: weekly.data ?? [],
    exceptions: exc.data ?? [],
  };
};

const resetRateLimits = async () => {
  const del = await service.from('public_api_rate_limits').delete().not('client_key', 'is', null);
  assert.ifError(del.error);
};

/** Track the created rows so after() can remove them (tokens, idempotency
 *  claims and queued webhook events cascade with the appointment). */
const trackCreatedRows = async (bookingReference) => {
  const row = await service.from('appointments').select('id, patient_record_id, starts_at, status')
    .eq('booking_reference', bookingReference).maybeSingle();
  assert.ifError(row.error);
  assert.ok(row.data, `appointment ${bookingReference} must exist`);
  createdAppointmentIds.push(row.data.id);
  if (row.data.patient_record_id) createdPatientIds.push(row.data.patient_record_id);
  return row.data;
};

const bookViaApi = async (payload, idempotencyKey) =>
  apiCall('/appointments/booking', {
    body: payload,
    headers: { 'idempotency-key': idempotencyKey },
  });

/** Fixture verification codes are minted hash-first (codes are stored
 *  hash-only), so the suite knows the code it can confirm with. */
const mintCode = async (appointmentId, code, expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()) => {
  const ins = await service.from('appointment_verifications').insert({
    appointment_id: appointmentId,
    code_hash: sha256Hex(code),
    expires_at: expiresAt,
  });
  assert.ifError(ins.error);
};

// Shared slot plan: four future instants, mutually spaced (the exclusion
// constraint needs more than duration+buffer, so spacing of one hour is used).
let availability = null;
const lateSlots = [];
const spacedPick = (exclude) => {
  for (let i = lateSlots.length - 1; i >= 0; i--) {
    const t = Date.parse(lateSlots[i]);
    if (exclude.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)) return lateSlots[i];
  }
  return null;
};

// State carried from earlier tests into later ones (registered sequentially,
// run with --test-concurrency=1 like every other suite).
let bookingA = null; // the link-driven fixture's appointment row
let createdTokenA = null; // the raw token the created event delivered for A
let slotA0 = null;
let slotA1 = null; // booking A's post-reschedule start

describe(`appointment reschedule webhook & 12-hour labels (issue #166, isolated Supabase; run ${RUN_TAG})`, () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    await resetRateLimits();
    snapshot = await snapshotState();
    if (!snapshot.doctorRow) {
      throw new Error(`fixture doctor '${DOCTOR}' missing on the local stack`);
    }

    // Fixture schedule: explicit duration/buffer/price, eligibility for the
    // fixture doctor, and a full-day weekly window on every weekday.
    const upd = await service.from('services')
      .update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 50 }).eq('slug', SERVICE);
    assert.ifError(upd.error);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    const weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00',
    }));
    for (const row of weekly) {
      const alreadyInstalled = (snapshot?.weeklyHours ?? []).some(
        (w) => w.doctor_slug === row.doctor_slug && w.weekday === row.weekday
          && w.starts_at_local === row.starts_at_local && w.ends_at_local === row.ends_at_local,
      );
      if (!alreadyInstalled) {
        const ins = await service.from('doctor_weekly_hours').insert(row);
        assert.ifError(ins.error);
      }
    }

    // Real, strictly-future bookable starts through the availability route.
    const from = addDays(cairoToday(), 1);
    const to = addDays(cairoToday(), 7);
    availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000; // booking lead is 2h; keep 3h of margin
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) lateSlots.push(slot.start);
      }
    }
    assert.ok(lateSlots.length >= 8, 'the fixture schedule must offer enough bookable slots');

    await startSink();
  });

  after(async () => {
    const suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('suite appointments/patients', async () => {
        if (createdAppointmentIds.length > 0) {
          // appointment_access_tokens, appointment_webhook_events and booking
          // idempotency rows cascade with their appointments.
          const del = await service.from('appointments').delete().in('id', createdAppointmentIds);
          assert.ifError(del.error);
        }
        if (createdPatientIds.length > 0) {
          const del = await service.from('patient_records').delete().in('id', createdPatientIds);
          assert.ifError(del.error);
        }
      });
      await track('weekly hours', async () => {
        const keep = new Set((snapshot?.weeklyHours ?? []).map((r) => r.id));
        const current = await service.from('doctor_weekly_hours').select('id').eq('doctor_slug', DOCTOR);
        assert.ifError(current.error);
        const removeIds = (current.data ?? []).map((r) => r.id).filter((id) => !keep.has(id));
        if (removeIds.length > 0) {
          const del = await service.from('doctor_weekly_hours').delete().in('id', removeIds);
          assert.ifError(del.error);
        }
      });
      await track('eligibility', async () => {
        const prior = new Set((snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`));
        const current = await service.from('doctor_services').select('doctor_slug, service_slug').eq('doctor_slug', DOCTOR);
        assert.ifError(current.error);
        const toRemove = (current.data ?? []).filter((r) => !prior.has(`${r.doctor_slug}|${r.service_slug}`));
        for (const pair of toRemove) {
          const del = await service.from('doctor_services').delete()
            .match({ doctor_slug: pair.doctor_slug, service_slug: pair.service_slug });
          assert.ifError(del.error);
        }
      });
      await track('service row', async () => {
        if (!snapshot?.serviceRow) return;
        const res = await service.from('services').update({
          duration_minutes: snapshot.serviceRow.duration_minutes,
          buffer_minutes: snapshot.serviceRow.buffer_minutes,
          price_egp: snapshot.serviceRow.price_egp,
        }).eq('slug', SERVICE);
        assert.ifError(res.error);
      });
    }
    await track('sink', () => stopSink());
    if (suiteErrors.length > 0) {
      assert.fail(`cleanup failed (state may be left behind): ${suiteErrors.join(' | ')}`);
    }
  });

  test('GET /v1/availability: labels are 12-hour Cairo-local strings, starts stay exact UTC (issue #166)', async () => {
    assert.ok(availability.body.ok, JSON.stringify(availability.body).slice(0, 200));
    const labelPattern = /^([1-9]|1[0-2]):(00|15|30|45) (AM|PM)$/;
    let checked = 0;
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        assert.deepEqual(Object.keys(slot), ['start', 'label'], 'slots expose start + label only');
        assert.match(slot.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'start stays an exact UTC instant');
        assert.match(slot.label, labelPattern, `the 12-hour label (got ${JSON.stringify(slot.label)})`);
        // Cross-check: the label's hour is the slot's Cairo-local hour.
        const labelHour = Number.parseInt(slot.label, 10);
        const cairoHour = Number(new Intl.DateTimeFormat('en-US', {
          timeZone: CAIRO_TZ, hour: 'numeric', hour12: true,
        }).format(new Date(slot.start)));
        assert.equal(labelHour, cairoHour, `label hour must match the Cairo hour of ${slot.start}`);
        checked += 1;
      }
    }
    assert.ok(checked >= 8, 'the fixture schedule must expose slots to label-check');
  });

  test('labels are display-only: a 12-hour label is never accepted as a booking input', async () => {
    // Booking: every field valid EXCEPT start = the API's own label value.
    const labelStart = availability.body.data.days
      .flatMap((day) => day.slots ?? [])
      .find((slot) => slot.label)?.label;
    assert.ok(labelStart, 'the fixture schedule must expose a label to test');
    const booking = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: labelStart,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('c'),
    }, `it-${RUN_TAG}-label`);
    assert.equal(booking.status, 400, JSON.stringify(booking.body));
    assert.equal(booking.body.code, 'invalid_input');

    // Reschedule: the same rule under a valid patient credential.
    const reschedule = await apiCall('/appointments/reschedule', {
      body: { token: createdTokenA, start: labelStart },
    });
    assert.equal(reschedule.status, 400, JSON.stringify(reschedule.body));
    assert.equal(reschedule.body.code, 'invalid_input');
  });

  test('appointment.created is delivered to the clinic sink with the usable self-service link + cutoffs', async () => {
    const slotA0Picked = spacedPick([]);
    assert.ok(slotA0Picked, 'the fixture schedule must offer a free spaced slot');
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: slotA0Picked,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('a'),
      email: `pt-a-${RUN_TAG}@clinic-test.local`,
    }, `it-${RUN_TAG}-1`);
    assert.equal(status, 200, `booking must confirm: ${JSON.stringify(body)}`);
    const bookingARow = await trackCreatedRows(body.data.booking_reference);

    const created = await waitForEvent(
      (entry) => entry.body?.event === 'appointment.created'
        && entry.body?.booking_reference === bookingARow.booking_reference,
      'appointment.created',
    );
    const event = created.body;
    assert.equal(created.headers['idempotency-key'], event.event_id,
      'the stable event identity doubles as the Idempotency-Key');
    assert.equal(event.status, 'confirmed');
    assert.equal(event.schedule.starts_at, new Date(bookingARow.starts_at).toISOString());
    assert.equal(event.schedule.timezone, 'Africa/Cairo');
    assert.equal(event.self_service.reschedule_until, 'visit start (Africa/Cairo)');
    assert.equal(event.self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');
    createdTokenA = tokenFromUrl(event.self_service.url);
    bookingA = bookingARow;
    slotA0 = slotA0Picked;

    // The delivered link is live server-side: exactly one hash-only row.
    const tokens = await service.from('appointment_access_tokens')
      .select('token_hash').eq('appointment_id', bookingA.id);
    assert.ifError(tokens.error);
    assert.equal(tokens.data.length, 1, 'exactly one live link token');
    assert.equal(tokens.data[0].token_hash, sha256Hex(createdTokenA),
      'only the SHA-256 hash is persisted');
  });

  test('link-driven reschedule: the delivered event reuses the SAME live token with the cutoffs', async () => {
    slotA1 = spacedPick([Date.parse(bookingA.starts_at)]);
    assert.ok(slotA1, 'the fixture schedule must offer another spaced free slot');
    const reschedule = await apiCall('/appointments/reschedule', {
      body: { token: createdTokenA, start: slotA1 },
    });
    assert.equal(reschedule.status, 200, JSON.stringify(reschedule.body));
    assert.deepEqual(reschedule.body, { ok: true, code: null, data: { rescheduled: true } });

    const delivered = await waitForEvent(
      (entry) => entry.body?.event === 'appointment.rescheduled'
        && entry.body?.booking_reference === bookingA.booking_reference,
      'appointment.rescheduled',
    );
    const event = delivered.body;
    assert.equal(delivered.headers['idempotency-key'], event.event_id);
    assert.equal(event.previous_schedule.starts_at, new Date(bookingA.starts_at).toISOString());
    assert.equal(event.schedule.starts_at, new Date(slotA1).toISOString());
    assert.equal(event.status, 'confirmed');
    assert.equal(event.self_service.reschedule_until, 'visit start (Africa/Cairo)');
    assert.equal(event.self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');

    // Link-driven delivery never rotates: the delivered link is the SAME
    // token the patient already holds, and it still opens the self-service.
    const deliveredToken = tokenFromUrl(event.self_service.url);
    assert.equal(deliveredToken, createdTokenA, 'no rotation under the patient link credential');
    const lookup = await apiCall('/appointments/lookup', { body: { token: deliveredToken } });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
    assert.equal(lookup.body.data.appointment.booking_reference, bookingA.booking_reference);

    // Exactly one live token row, still the same hash.
    const tokens = await service.from('appointment_access_tokens')
      .select('token_hash').eq('appointment_id', bookingA.id);
    assert.ifError(tokens.error);
    assert.equal(tokens.data.length, 1);
    assert.equal(tokens.data[0].token_hash, sha256Hex(createdTokenA));

    // The QUEUED payload never carries the credential: no self_service
    // section, and the raw token appears nowhere in the persisted JSON.
    const queued = await service.from('appointment_webhook_events')
      .select('payload').eq('appointment_id', bookingA.id);
    assert.ifError(queued.error);
    const rescheduleRows = queued.data.filter((r) => r.payload?.event === 'appointment.rescheduled');
    assert.equal(rescheduleRows.length, 1, 'exactly one queued reschedule event');
    const queuedJson = JSON.stringify(rescheduleRows[0].payload);
    assert.equal(queuedJson.includes('self_service'), false, 'no self_service in the queued payload');
    assert.equal(queuedJson.includes(createdTokenA), false, 'the raw token never sits in a table');
    assert.deepEqual(rescheduleRows[0].payload.previous_schedule.starts_at,
      new Date(bookingA.starts_at).toISOString());
  });

  test('session-driven reschedule: delivery rotates to a FRESH token; the old one is dead', async () => {
    const slotB0 = spacedPick([Date.parse(bookingA.starts_at), Date.parse(slotA1), Date.parse(slotA0)]);
    assert.ok(slotB0, 'the fixture schedule must offer a spaced free slot');
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: slotB0,
      full_name: `مريض جلسة ${RUN_TAG}`,
      phone: phoneFor('b'),
    }, `it-${RUN_TAG}-2`);
    assert.equal(status, 200, JSON.stringify(body));
    const bookingB = await trackCreatedRows(body.data.booking_reference);

    const created = await waitForEvent(
      (entry) => entry.body?.event === 'appointment.created'
        && entry.body?.booking_reference === bookingB.booking_reference,
      'appointment.created',
    );
    const oldToken = tokenFromUrl(created.body.self_service.url);

    // A session for exactly booking B (the #123/#124 flow: fixture code
    // minted hash-first, then confirm exchanges it for the session token).
    await mintCode(bookingB.id, '166201');
    const confirm = await apiCall('/appointments/verification/confirm', {
      body: { booking_reference: bookingB.booking_reference, code: '166201' },
    });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const session = confirm.body.session_token;
    assert.match(session, /^[A-Za-z0-9_-]{43}$/, 'the 15-minute session credential');

    const slotB1 = spacedPick([
      Date.parse(bookingA.starts_at), Date.parse(slotA0), Date.parse(slotA1), Date.parse(slotB0),
    ]);
    assert.ok(slotB1, 'the fixture schedule must offer one more spaced free slot');
    const reschedule = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: slotB1 },
    });
    assert.equal(reschedule.status, 200, JSON.stringify(reschedule.body));

    const delivered = await waitForEvent(
      (entry) => entry.body?.event === 'appointment.rescheduled'
        && entry.body?.booking_reference === bookingB.booking_reference,
      'appointment.rescheduled',
    );
    const event = delivered.body;
    assert.equal(delivered.headers['idempotency-key'], event.event_id);
    assert.equal(event.schedule.starts_at, new Date(slotB1).toISOString());
    assert.equal(event.self_service.reschedule_until, 'visit start (Africa/Cairo)');
    assert.equal(event.self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');

    // The delivered link is a FRESH, working token; the old link is dead.
    const freshToken = tokenFromUrl(event.self_service.url);
    assert.notEqual(freshToken, oldToken, 'session-driven delivery rotates the link');
    const lookupFresh = await apiCall('/appointments/lookup', { body: { token: freshToken } });
    assert.equal(lookupFresh.status, 200, 'the delivered URL must actually work');
    assert.equal(lookupFresh.body.data.appointment.booking_reference, bookingB.booking_reference);
    const lookupOld = await apiCall('/appointments/lookup', { body: { token: oldToken } });
    assert.equal(lookupOld.status, 404, 'the old link token is dead after rotation');

    const tokens = await service.from('appointment_access_tokens')
      .select('token_hash').eq('appointment_id', bookingB.id);
    assert.ifError(tokens.error);
    assert.equal(tokens.data.length, 1, 'exactly one live token row after rotation');
    assert.equal(tokens.data[0].token_hash, sha256Hex(freshToken));

    const queued = await service.from('appointment_webhook_events')
      .select('payload').eq('appointment_id', bookingB.id);
    assert.ifError(queued.error);
    for (const row of queued.data) {
      const queuedJson = JSON.stringify(row.payload);
      assert.equal(queuedJson.includes('self_service'), false, 'no self_service in any queued payload');
      assert.equal(queuedJson.includes(oldToken), false);
      assert.equal(queuedJson.includes(freshToken), false);
    }
  });

  test('a booking reference alone authorizes nothing: no lookup, no webhook delivery', async () => {
    const reference = bookingA.booking_reference;
    const viaReference = await apiCall('/appointments/lookup', { body: { token: reference } });
    assert.equal(viaReference.status, 400, 'the reference fails the token shape');
    assert.equal(viaReference.body.code, 'invalid_input');

    // Direct webhook call with the reference as the "patient credential":
    // too short for the token branch and no staff bearer → unauthorized.
    const delivery = await webhookCall({ delivery: 'changes', token: reference });
    assert.equal(delivery.status, 401, JSON.stringify(delivery.body));
    assert.deepEqual(delivery.body, { sent: false, reason: 'unauthorized' });
    // Nothing was delivered to the sink for this unauthorized attempt.
    const leaked = captured.find(
      (entry) => entry.body?.booking_reference === reference
        && entry.body?.event === 'appointment.rescheduled'
        && entry.body?.schedule?.starts_at === undefined,
    );
    assert.equal(leaked, undefined, 'an unauthorized delivery attempt posts nothing');
  });
});
