// API-boundary integration tests for the patient booking & secure
// self-service Edge Function routes (issue #65).
//
// They exercise the DEPLOYED HTTP surface of `public-clinic-api`
// (POST /functions/v1/public-clinic-api/v1/appointments/{booking,lookup,
// cancel,reschedule}) against an ISOLATED local Supabase stack with the real
// Postgres rules: the idempotent booking RPC on top of the UNCHANGED atomic
// availability seam, the self-service token-only RPCs, and their
// server-side cutoffs.
//
// STATE-PRESERVATION CONTRACT (same pattern as the public clinic API and
// booking suites): fixture schedule values it may change (service
// duration/buffer, doctor eligibility, weekly hours, schedule exceptions)
// are SNAPSHOTTED before and restored after — row-addressed, never bulk
// wipes. Appointments, patient records, tokens, and the idempotency claims
// it creates are per-run tagged (unique phone prefix / run tag) and REMOVED
// in `after()`; the idempotency rows cascade with their appointments.
//
// Configuration (environment variables):
//   SUPABASE_TEST_URL          - e.g. http://127.0.0.1:54321 (from `supabase start`)
//   SUPABASE_TEST_SERVICE_KEY  - that stack's service_role key
//   SUPABASE_TEST_ANON_KEY     - that stack's anon key
//
// If not configured, every test is SKIPPED (reported as skipped, never a
// pass) plus one explicit unavailability failure at the end, mirroring the
// other suites' honest-reporting contract. The Supabase API URL must be
// loopback; a hosted project is never driven by these tests.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { makeHandler as makeAppointmentWebhookHandler } from '../../supabase/functions/appointment-webhook/handler.js';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;

const stackHost = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
// Guard: this suite only drives the ISOLATED local stack, never a hosted one.
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(stackHost);
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY) && loopback;

const describeHelper = tested ? describe : describe.skip;

const RUN_TAG = crypto.randomBytes(6).toString('hex');
const FUNCTION_BASE = `${URL}/functions/v1/public-clinic-api/v1`;

const DOCTOR = 'dr-mariam-ahmed';
const SERVICE = 'teeth-cleaning';

// Per-run unique patient identities: the run-tagged phone prefix means the
// patient records this suite creates (through the real booking RPC) are
// trivially its own and are removed in after(). RUN_TAG and the identity
// tags are hexadecimal while the booking contact validator only accepts
// 10-15 digits, so map both into per-run digit-only values.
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
const cairoDateOf = (instant) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(instant));

const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().split('T')[0];
};

/** POST (or GET) against the deployed function with the stack's anon key
 *  sent the way the gateway expects (Bearer). */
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

const bookViaApi = async (payload, idempotencyKey) =>
  apiCall('/appointments/booking', {
    body: payload,
    headers: { 'idempotency-key': idempotencyKey },
  });

let service; // service-role client: snapshot/restore + this suite's own rows only

// Exact pre-suite state of everything the fixtures may touch.
let snapshot = null;
const suiteExceptionDates = new Set();
const createdAppointmentIds = [];
const createdPatientIds = [];
const suiteFixtureServiceSlugs = [];

const snapshotState = async () => {
  const [svc, doctors, elig, weekly, exc] = await Promise.all([
    service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp, deposit_percentage').eq('slug', SERVICE).maybeSingle(),
    service.from('doctors').select('slug').eq('slug', DOCTOR).maybeSingle(),
    service.from('doctor_services').select('*').eq('doctor_slug', DOCTOR),
    service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
    service.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
  ]);
  for (const r of [svc, doctors, elig, weekly, exc]) assert.ifError(r.error);
  const payment = await service.from('clinic_info')
    .select('payment_method_name, payment_method_account, payment_instructions_ar, payment_instructions_en')
    .eq('id', 1).maybeSingle();
  assert.ifError(payment.error);
  return {
    serviceRow: svc.data,
    doctorRow: doctors.data,
    eligibility: elig.data ?? [],
    weeklyHours: weekly.data ?? [],
    exceptions: exc.data ?? [],
    paymentSettings: payment.data,
  };
};

let bookingSlot = null; // chosen available instant string (Z ISO)
let selfServiceBookingSlot = null;
let bookingDay = null;
const IDEM_KEY = `it-${RUN_TAG}-1`;

/** A shared, still-open rate-limit window from earlier requests in the run
 *  is waited out with bounded patience, never bypassed. */
const availabilityWithPatience = async (path) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await apiCall(path, { method: 'GET' });
    if (res.status !== 429) return res;
    await new Promise((r) => setTimeout(r, 1200));
  }
  return apiCall(path, { method: 'GET' });
};

describeHelper('patient booking & self-service API (issue #65, isolated Supabase)', () => {
  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    await resetRateLimits();
    snapshot = await snapshotState();
    if (!snapshot.doctorRow) {
      // The fixture doctor is not part of this suite's contract to create
      // (it belongs to the project seed); without it the suite cannot be
      // faithful to the deployed surface.
      throw new Error(`fixture doctor '${DOCTOR}' missing on the local stack`);
    }

    // Fixture schedule: explicitly configured duration, buffer AND effective
    // price (the pricing migration refuses unpriced selections), eligibility
    // for the fixture doctor, and a full-day weekly window on every weekday.
    const upd = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 50, deposit_percentage: 0 }).eq('slug', SERVICE);
    assert.ifError(upd.error);
    suiteFixtureServiceSlugs.push(SERVICE);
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

    // Pick a real, strictly-future bookable start through the availability
    // route itself: the booking tests anchor on server-authoritative slots.
    const from = addDays(cairoToday(), 1);
    const to = addDays(cairoToday(), 3);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, 'the availability route must serve the fixture');
    const minInstant = Date.now() + 3 * 60 * 60 * 1000; // booking lead is 2h; keep 3h of margin
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) {
          if (!bookingSlot) {
            bookingSlot = slot.start;
            bookingDay = day.date;
          }
          else if (day.date !== bookingDay) {
            selfServiceBookingSlot = slot.start;
            break;
          }
        }
      }
      if (selfServiceBookingSlot) break;
    }
    assert.ok(bookingSlot, 'the fixture schedule must offer a bookable future slot');
    assert.ok(selfServiceBookingSlot, 'the fixture schedule must offer another day for self-service');
  });

  after(async () => {
    const suiteErrors = [];
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      // Order: suite rows first (tokens cascade with appointments), then
      // schedule/snapshot restoration, then schedule exceptions.
      await track('suite appointments/patients', async () => {
        if (createdAppointmentIds.length > 0) {
          // appointment_access_tokens and booking idempotency rows cascade.
          const del = await service.from('appointments').delete().in('id', createdAppointmentIds);
          assert.ifError(del.error);
        }
        if (createdPatientIds.length > 0) {
          const del = await service.from('patient_records').delete().in('id', createdPatientIds);
          assert.ifError(del.error);
        }
      });
      await track('exceptions', async () => {
        // Only close-critical suite-created exceptions (not expected to exist).
        if (suiteExceptionDates.size === 0) return;
        const keep = new Set((snapshot?.exceptions ?? []).map((r) => r.id));
        const current = await service.from('schedule_exceptions').select('id')
          .eq('doctor_slug', DOCTOR).in('exception_date', [...suiteExceptionDates]);
        assert.ifError(current.error);
        const removeIds = (current.data ?? []).map((r) => r.id).filter((id) => !keep.has(id));
        if (removeIds.length > 0) {
          const del = await service.from('schedule_exceptions').delete().in('id', removeIds);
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
        const existing = new Set((current.data ?? []).map((r) => r.id));
        const missing = (snapshot?.weeklyHours ?? []).filter((r) => keep.has(r.id) && !existing.has(r.id));
        if (missing.length > 0) {
          const ins = await service.from('doctor_weekly_hours').insert(missing.map(({ id, ...rest }) => rest));
          assert.ifError(ins.error);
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
        // Retained pre-existing pairs keep their exact prior price override.
        for (const prior of snapshot?.eligibility ?? []) {
          if (prior.price_egp === null || prior.price_egp === undefined) continue;
          const upd = await service.from('doctor_services').update({ price_egp: prior.price_egp })
            .match({ doctor_slug: prior.doctor_slug, service_slug: prior.service_slug });
          assert.ifError(upd.error);
        }
      });
      await track('fixture services', () => service
        .from('services')
        .delete()
        .in('slug', suiteFixtureServiceSlugs.filter((s) => s !== SERVICE))
        .then((r) => { assert.ifError(r.error); }));
      if (snapshot?.serviceRow) {
        await track('service duration/buffer/price', () => service
          .from('services')
          .update({
            duration_minutes: snapshot.serviceRow.duration_minutes,
            buffer_minutes: snapshot.serviceRow.buffer_minutes,
            price_egp: snapshot.serviceRow.price_egp,
            deposit_percentage: snapshot.serviceRow.deposit_percentage,
          })
          .eq('slug', SERVICE)
          .then((r) => { assert.ifError(r.error); }));
      }
      if (snapshot?.paymentSettings) {
        await track('clinic payment settings', () => service.from('clinic_info').update(snapshot.paymentSettings)
          .eq('id', 1).then((r) => { assert.ifError(r.error); }));
      }
    }
    if (suiteErrors.length > 0) {
      console.error(`[patient booking api tests] restoration problems (run tag ${RUN_TAG}):`, suiteErrors);
    }
  });

  const trackCreatedRows = async (bookingReference) => {
    const row = await service.from('appointments').select('id, patient_record_id, booking_reference, doctor, status')
      .eq('booking_reference', bookingReference).maybeSingle();
    assert.ifError(row.error);
    assert.ok(row.data, `appointment ${bookingReference} must exist`);
    createdAppointmentIds.push(row.data.id);
    if (row.data.patient_record_id) createdPatientIds.push(row.data.patient_record_id);
    return row.data;
  };

  /** Fixture boundary for the call-heavy self-service tests: the shared
   *  degraded per-client bucket holds 60 hits per window, and several
   *  suites' worth of calls would tip it mid-test through no fault of the
   *  behaviour under test (the real exhaustion is exercised genuinely by
   *  the two rate-limit tests at the very end). Same reset as before(). */
  const resetRateLimits = async () => {
    const del = await service.from('public_api_rate_limits').delete().not('client_key', 'is', null);
    assert.ifError(del.error);
  };

  test('the edge function is served by the isolated stack', async () => {
    const res = await apiCall('/services', { method: 'GET' });
    if (res.status === 404 && res.body?.message) {
      assert.fail(`public-clinic-api must be served by the local edge runtime (got ${JSON.stringify(res.body).slice(0, 200)}). Restart "supabase start" so the project sweep serves it`);
    }
    assert.ok([200, 503].includes(res.status), `unexpected first-response status ${res.status}`);
  });

  test('POST /v1/appointments/booking: confirms an available slot and returns the readable Booking ID', async () => {
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: bookingSlot,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('a'),
      email: `pt-a-${RUN_TAG}@clinic-test.local`,
    }, IDEM_KEY);
    assert.equal(status, 200, `booking must confirm: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true);
    assert.equal(body.code, null);
    assert.match(body.data.booking_reference, /^[A-Z2-9]{8}$/, 'the readable Booking ID');
    assert.equal(body.data.replayed, false);
    // The appointment UUID is an internal identifier: it must never cross
    // the public boundary.
    assert.equal('id' in body.data, false);
    const tracked = await trackCreatedRows(body.data.booking_reference);
    assert.equal(tracked.doctor, DOCTOR);
    assert.equal(tracked.status, 'confirmed');
  });

  test('Idempotency-Key retry: same key + same payload replays the committed booking, no duplicate', async () => {
    // Second identical attempt under the same key (simulating a network
    // retry that never received the first response).
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: bookingSlot,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('a'),
      email: `pt-a-${RUN_TAG}@clinic-test.local`,
    }, IDEM_KEY);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.data.replayed, true, 'the retry replays the committed answer');
    const dupCheck = await service.from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('patient_record_id', createdPatientIds[0] ?? '00000000-0000-0000-0000-000000000000');
    assert.ifError(dupCheck.error);
    assert.equal(dupCheck.count, 1,
      'exactly one appointment exists for the retried booking');
  });

  test('Idempotency-Key reuse with a DIFFERENT payload is refused, no second appointment', async () => {
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: bookingSlot,
      full_name: `سارة ${RUN_TAG}`,
      phone: phoneFor('b'),
    }, IDEM_KEY);
    assert.equal(status, 409, JSON.stringify(body));
    assert.deepEqual(body, { ok: false, code: 'idempotency_key_reuse' });
    // No second patient/appointment leaked through.
    assert.equal(
      (await service.from('appointments').select('id', { count: 'exact', head: true })
        .eq('phone', phoneFor('b'))).count,
      0,
    );
  });

  test('collision: another attempt at the same slot answers the documented conflict code', async () => {
    const { status, body } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: bookingSlot,
      full_name: `سارة ${RUN_TAG}`,
      phone: phoneFor('b'),
    }, `it-${RUN_TAG}-2`);
    assert.equal(status, 409, JSON.stringify(body));
    assert.deepEqual(body, { ok: false, code: 'conflict' });
    // A retried collision with the same key is not a "committed outcome":
    // it re-checks availability and conflicts again, still creating nothing.
    const retry = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: bookingSlot,
      full_name: `سارة ${RUN_TAG}`,
      phone: phoneFor('b'),
    }, `it-${RUN_TAG}-2`);
    assert.equal(retry.status, 409);
    assert.deepEqual(retry.body, { ok: false, code: 'conflict' });
    assert.equal(
      (await service.from('appointments').select('id', { count: 'exact', head: true })
        .eq('phone', phoneFor('b'))).count,
      0,
    );
  });

  test('booking validation: malformed selections answer machine codes with documented statuses', async () => {
    const cases = [
      [{ doctor: 'dr-unknown-api' }, 422, 'unavailable'],
      [{ services: ['not-a-real-service'] }, 422, 'unavailable'],
      [{ services: [SERVICE, SERVICE] }, 422, 'duplicate_service'],
      [{ full_name: 'x' }, 400, 'invalid_name'],
      [{ phone: '12345' }, 400, 'invalid_phone'],
    ];
    for (const [over, expectedStatus, expectedCode] of cases) {
      const { status, body } = await bookViaApi({
        doctor: DOCTOR,
        services: [SERVICE],
        start: bookingSlot,
        full_name: `سارة ${RUN_TAG}`,
        phone: phoneFor('v'),
        ...over,
      }, `it-${RUN_TAG}-v-${Math.random().toString(36).slice(2, 8)}`);
      assert.equal(status, expectedStatus, `${JSON.stringify(over)} -> ${expectedStatus} (got ${status} ${JSON.stringify(body)})`);
      assert.deepEqual(body, { ok: false, code: expectedCode });
      assert.equal(
        (await service.from('appointments').select('id', { count: 'exact', head: true })
          .eq('phone', phoneFor('v'))).count,
        0,
        `a refused selection creates nothing for ${JSON.stringify(over)}`,
      );
    }
    // An unparseable start never reaches the database.
    const bad = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: 'not-an-instant',
      full_name: `سارة ${RUN_TAG}`,
      phone: phoneFor('v'),
    }, `it-${RUN_TAG}-v-bad`);
    assert.deepEqual(bad.body, { ok: false, code: 'invalid_input' });
    assert.equal(bad.status, 400);
  });

  test('self-service access: lookup, reschedule and cancel open ONLY with the delivered token', async () => {
    // Book a visit, then mint the token exactly like the booking webhook
    // function would (raw token NEVER enters any API response).
    const { body: booked } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: selfServiceBookingSlot,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('c'),
      email: `pt-c-${RUN_TAG}@clinic-test.local`,
    }, `it-${RUN_TAG}-3`);
    assert.equal(booked.ok, true, JSON.stringify(booked));
    const appointmentRow = await trackCreatedRows(booked.data.booking_reference);

    const rawToken = await mintLinkToken(appointmentRow.id);

    // Lookup with the token: the website's minimal self-service view.
    const lookup = await apiCall('/appointments/lookup', { body: { token: rawToken } });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
    const appt = lookup.body.data.appointment;
    assert.equal(appt.booking_reference, booked.data.booking_reference);
    assert.equal(appt.status, 'confirmed');
    assert.deepEqual(Object.keys(appt).sort(), [
      'booking_reference', 'status', 'patient_name',
      'doctor_slug', 'doctor', 'doctor_l10n',
      'services', 'service_slug', 'service', 'service_l10n',
      'starts_at', 'local_date', 'local_time',
      'editable', 'cancellable',
      'total_price_egp', // issue #86: the saved total is part of the self-service view
      'deposit_payment_state', 'deposit_amount_egp', 'deposit_due_at',
      'payment_method_name', 'payment_method_account',
      'payment_instructions_ar', 'payment_instructions_en',
    ].sort(), 'the lookup response is the allowlisted self-service view');
    assert.equal('id' in appt, false, 'the appointment UUID never crosses the API');
    assert.ok(!JSON.stringify(lookup.body).includes('+20100'), 'no contact data');
    assert.ok(!JSON.stringify(lookup.body).includes(rawToken), 'the token is never echoed');

    // Denial: ONLY the Booking ID (or the appointment UUID) authorizes nothing.
    const viaReference = await apiCall('/appointments/lookup', { body: { token: booked.data.booking_reference } });
    assert.equal(viaReference.status, 400, 'short reference fails the token shape');
    assert.equal(viaReference.body.code, 'invalid_input');
    const viaUuid = await apiCall('/appointments/lookup', { body: { token: appointmentRow.id } });
    assert.equal(viaUuid.status, 404, 'the UUID hash matches no token');
    assert.equal(viaUuid.body.code, 'not_found');
    const viaRepeatBody = await apiCall('/appointments/lookup', {
      body: { token: 'x'.repeat(64), booking_reference: booked.data.booking_reference },
    });
    assert.equal(viaRepeatBody.status, 400, 'booking_reference is not an accepted field at all');
    assert.equal(viaRepeatBody.body.code, 'unknown_field');

    // Reschedule with the token moves the visit to another server-approved
    // slot (availability route driven, so it is inside the published grid).
    const laterDay = addDays(cairoToday(), 5);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${laterDay}&to=${laterDay}`,
    );
    assert.equal(availability.status, 200);
    const targetSlot = (availability.body.data.days[0].slots ?? [])[0];
    assert.ok(targetSlot, 'the fixture schedule must offer a slot on the target day');
    const reschedule = await apiCall('/appointments/reschedule', {
      body: { token: rawToken, start: targetSlot.start },
    });
    assert.equal(reschedule.status, 200, JSON.stringify(reschedule.body));
    assert.deepEqual(reschedule.body, { ok: true, code: null, data: { rescheduled: true } });
    const moved = await service.from('appointments').select('starts_at, appointment_date, appointment_time')
      .eq('id', appointmentRow.id).maybeSingle();
    assert.ifError(moved.error);
    assert.equal(new Date(moved.data.starts_at).toISOString(), new Date(targetSlot.start).toISOString());
    // The lookup token keeps its authority and shows the new instant.
    const lookupAfter = await apiCall('/appointments/lookup', { body: { token: rawToken } });
    assert.equal(
      Date.parse(lookupAfter.body.data.appointment.starts_at),
      Date.parse(targetSlot.start),
      'self-service lookup returns the same instant regardless of optional millisecond formatting',
    );

    // Cutoff + conflict still surface from the server rules: moving to the
    // booked original slot's busy start of ANOTHER visit conflicts (already
    // booked by the first patient) — refusal, no change of the moved row.
    const conflictMove = await apiCall('/appointments/reschedule', {
      body: { token: rawToken, start: bookingSlot },
    });
    assert.equal(conflictMove.status, 409, JSON.stringify(conflictMove.body));
    assert.equal(conflictMove.body.code, 'conflict');
    const stillThere = await service.from('appointments').select('starts_at').eq('id', appointmentRow.id).maybeSingle();
    assert.equal(new Date(stillThere.data.starts_at).toISOString(), new Date(targetSlot.start).toISOString());

    // Cancellation closes the loop and is terminal: token rows are deleted.
    const cancel = await apiCall('/appointments/cancel', { body: { token: rawToken } });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assert.deepEqual(cancel.body, { ok: true, code: null, data: { cancelled: true } });
    const cancelledRow = await service.from('appointments').select('status')
      .eq('id', appointmentRow.id).maybeSingle();
    assert.equal(cancelledRow.data.status, 'cancelled');
    const tokenRows = await service.from('appointment_access_tokens').select('*')
      .eq('appointment_id', appointmentRow.id);
    assert.ifError(tokenRows.error);
    assert.equal(tokenRows.data.length, 0, 'cancellation makes the link single-use');
    // The retired token can no longer even read the (now cancelled) visit.
    const afterCancel = await apiCall('/appointments/lookup', { body: { token: rawToken } });
    assert.equal(afterCancel.status, 404);
    assert.equal(afterCancel.body.code, 'not_found');
  });

  test('reschedule webhook includes a usable secure link and Cairo cutoff policy', async () => {
    const { body: booked } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: selfServiceBookingSlot,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('r'),
      email: `pt-r-${RUN_TAG}@clinic-test.local`,
    }, `it-${RUN_TAG}-reschedule-link`);
    assert.equal(booked.ok, true, JSON.stringify(booked));
    const appointment = await trackCreatedRows(booked.data.booking_reference);
    const originalToken = await mintLinkToken(appointment.id);

    const targetDay = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${targetDay}&to=${targetDay}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const target = availability.body.data.days.flatMap((day) => day.slots ?? [])
      .find((slot) => Date.parse(slot.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(target, 'the API must offer a future reschedule slot');

    const moved = await service.rpc('self_service_reschedule', {
      p_token: originalToken,
      p_start: target.start,
      p_session_token: null,
    });
    assert.ifError(moved.error);
    assert.deepEqual(moved.data, { ok: true, code: null });

    const webhookEvents = [];
    const webhookHandler = makeAppointmentWebhookHandler({
      env: {
        SUPABASE_URL: URL,
        SUPABASE_ANON_KEY: ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
        APPOINTMENT_WEBHOOK_URL: 'https://n8n.clinic-test.local/events',
        PUBLIC_APP_URL: 'https://pure-smile-test.local',
      },
      fetchImpl: async (input, init = {}) => {
        const targetUrl = String(input);
        if (targetUrl.startsWith('https://n8n.clinic-test.local/')) {
          webhookEvents.push(JSON.parse(init.body));
          return new Response(null, { status: 204 });
        }
        return globalThis.fetch(input, init);
      },
    });
    const delivery = await webhookHandler(new Request('https://edge.test/appointment-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delivery: 'changes', appointmentId: appointment.id, token: originalToken }),
    }));
    assert.equal(delivery.status, 200);
    assert.deepEqual(await delivery.json(), { sent: true, delivered: 1, failed: 0 });
    assert.equal(webhookEvents.length, 1);

    const event = webhookEvents[0];
    assert.equal(event.event, 'appointment.rescheduled');
    assert.equal(Date.parse(event.schedule.starts_at), Date.parse(target.start),
      'the webhook event preserves the selected instant regardless of equivalent UTC serialization');
    const link = new globalThis.URL(event.self_service.url);
    assert.equal(link.origin, 'https://pure-smile-test.local');
    assert.match(link.pathname, /^\/appointment\/[A-Za-z0-9_-]{40,}$/);
    assert.equal(event.self_service.reschedule_until, 'visit start (Africa/Cairo)');
    assert.equal(event.self_service.cancel_until, '3 hours before visit start (Africa/Cairo)');

    const newToken = decodeURIComponent(link.pathname.split('/').at(-1));
    const newTokenHash = crypto.createHash('sha256').update(newToken).digest('hex');
    const storedToken = await service.from('appointment_access_tokens').select('appointment_id,is_primary')
      .eq('token_hash', newTokenHash).maybeSingle();
    assert.ifError(storedToken.error);
    assert.deepEqual(storedToken.data, { appointment_id: appointment.id, is_primary: false });
    const linkedAppointment = await service.rpc('self_service_get', {
      p_token: newToken,
      p_session_token: null,
    });
    assert.ifError(linkedAppointment.error);
    assert.equal(linkedAppointment.data.ok, true, 'the newly delivered link authorizes the moved appointment');
    assert.equal(Date.parse(linkedAppointment.data.appointment.starts_at), Date.parse(target.start));
    const originalLinkStillWorks = await service.rpc('self_service_get', {
      p_token: originalToken,
      p_session_token: null,
    });
    assert.ifError(originalLinkStillWorks.error);
    assert.equal(originalLinkStillWorks.data.ok, true,
      'issuing a reschedule link does not invalidate the original link');

    const nextDay = addDays(cairoToday(), 8);
    const nextAvailability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${nextDay}&to=${nextDay}`,
    );
    assert.equal(nextAvailability.status, 200, JSON.stringify(nextAvailability.body));
    const nextTarget = nextAvailability.body.data.days.flatMap((day) => day.slots ?? [])
      .find((slot) => Date.parse(slot.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(nextTarget, 'a future slot must be available for the delivered link');
    const secondMove = await service.rpc('self_service_reschedule', {
      p_token: newToken,
      p_start: nextTarget.start,
      p_session_token: null,
    });
    assert.ifError(secondMove.error);
    assert.deepEqual(secondMove.data, { ok: true, code: null },
      'the newly delivered link can reschedule the appointment again');

    const cancellation = await service.rpc('self_service_cancel', {
      p_token: newToken,
      p_session_token: null,
    });
    assert.ifError(cancellation.error);
    assert.deepEqual(cancellation.data, { ok: true, code: null },
      'the newly delivered link can cancel the appointment within the allowed window');
    const remainingLinks = await service.from('appointment_access_tokens').select('token_hash')
      .eq('appointment_id', appointment.id);
    assert.ifError(remainingLinks.error);
    assert.equal(remainingLinks.data.length, 0,
      'cancellation revokes both the original and reschedule links');

    const outbox = await service.from('appointment_webhook_events')
      .select('payload,self_service_token_envelope,status')
      .eq('appointment_id', appointment.id)
      .eq('event_type', 'appointment.rescheduled')
      .order('created_at', { ascending: true })
      .limit(1).single();
    assert.ifError(outbox.error);
    assert.equal(outbox.data.status, 'sent');
    assert.equal(outbox.data.self_service_token_envelope, null,
      'encrypted retry material is removed after delivery is acknowledged');
    assert.ok(!JSON.stringify(outbox.data.payload).includes(newToken));
  });

  test('cutoffs: the server-side cancellation cutoff is authoritative', async (t) => {
    // Anchor the visit inside the (2h, 3h)-before-now window: past the 2-hour
    // booking lead, inside the 3-hour cancellation cutoff. The slot comes
    // from the real availability grid, so it is inside the published hours,
    // 15-minute aligned, and genuinely bookable.
    const today = cairoToday();
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${today}&to=${today}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body).slice(0, 200));
    let windowSlot = null;
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        const instant = Date.parse(slot.start);
        if (instant > Date.now() + 120 * 60 * 1000 && instant < Date.now() + 179 * 60 * 1000) {
          windowSlot = slot.start;
          break;
        }
      }
    }
    console.log(`[patient booking api tests] cutoff-window slot (run ${RUN_TAG}): ${windowSlot}`);
    if (!windowSlot) {
      // This run's local time leaves no slot inside the 2-3 hour window
      // (e.g. near the published closing hour). The cutoff geometry cannot
      // be anchored at this wall time; report an explicit skip, never a pass.
      t.skip('No available fixture slot falls inside the 2–3 hour cancellation-cutoff window.');
      return;
    }

    const { body: booked } = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: windowSlot,
      full_name: `مريض اختبار ${RUN_TAG}`,
      phone: phoneFor('d'),
      email: `pt-d-${RUN_TAG}@clinic-test.local`,
    }, `it-${RUN_TAG}-4`);
    assert.equal(booked.ok, true, `the anchored window slot must be bookable: ${JSON.stringify(booked)}`);
    const appointmentRow = await trackCreatedRows(booked.data.booking_reference);
    try {
      const rawToken = await mintLinkToken(appointmentRow.id);

      const lookup = await apiCall('/appointments/lookup', { body: { token: rawToken } });
      assert.equal(lookup.status, 200);
      assert.equal(lookup.body.data.appointment.cancellable, false,
        'inside the 3-hour window the RPC already reports the cutoff');
      assert.equal(lookup.body.data.appointment.editable, true,
        'rescheduling stays open until the visit starts (looser patient cutoff)');

      const cancel = await apiCall('/appointments/cancel', { body: { token: rawToken } });
      assert.equal(cancel.status, 422, JSON.stringify(cancel.body));
      assert.equal(cancel.body.code, 'cutoff');
      const stillConfirmed = await service.from('appointments').select('status')
        .eq('id', appointmentRow.id).maybeSingle();
      assert.equal(stillConfirmed.data.status, 'confirmed', 'the cutoff refused the cancel');
    } finally {
      // Remove the suite's own rows immediately so after() restores the rest.
      await service.from('appointments').delete().eq('id', appointmentRow.id);
      const idx = createdAppointmentIds.indexOf(appointmentRow.id);
      if (idx >= 0) createdAppointmentIds.splice(idx, 1);
      if (appointmentRow.patient_record_id
        && createdPatientIds.includes(appointmentRow.patient_record_id)) {
        await service.from('patient_records').delete().eq('id', appointmentRow.patient_record_id);
        createdPatientIds.splice(createdPatientIds.indexOf(appointmentRow.patient_record_id), 1);
      }
    }
  });

  test('disruption resolution (#208): a reschedule-required visit moves to a CURRENT slot, revalidates atomically, and keeps its price snapshot', async () => {
    await resetRateLimits();
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 8);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body).slice(0, 200));

    // Only slots the availability system actually returns are candidates;
    // reserve 40 minutes (30 duration + 10 buffer) plus spacing so two suite
    // visits never overlap each other.
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const wanted = [];
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code !== null) continue;
        const instant = Date.parse(slot.start);
        if (instant <= minInstant) continue;
        if (wanted.every((picked) => Math.abs(Date.parse(picked) - instant) >= 90 * 60 * 1000)) {
          wanted.push(slot.start);
        }
        if (wanted.length === 3) break;
      }
      if (wanted.length === 3) break;
    }
    assert.equal(wanted.length, 3, 'the fixture schedule must offer three spaced future slots');

    const bookAt = async (slot, suffix, idemTag) => {
      const booked = await bookViaApi({
        doctor: DOCTOR,
        services: [SERVICE],
        start: slot,
        full_name: `مريض تعطل ${RUN_TAG}`,
        phone: phoneFor(suffix),
      }, `it-${RUN_TAG}-${idemTag}`);
      assert.equal(booked.status, 200, JSON.stringify(booked.body));
      return trackCreatedRows(booked.body.data.booking_reference);
    };

    // The disrupted visit + a blocker visit that keeps the third candidate
    // slot busy, so the unavailable-slot case is genuine.
    const subject = await bookAt(wanted[0], '208a', 'disrupt-subject');
    const blocker = await bookAt(wanted[1], '208b', 'disrupt-blocker');
    const subjectToken = await mintLinkToken(subject.id);

    const beforeRow = await service.from('appointments')
      .select('total_price_egp, reschedule_count, status, starts_at')
      .eq('id', subject.id).single();
    assert.ifError(beforeRow.error);
    const beforeItems = await service.from('appointment_services')
      .select('service, position, price_egp, duration_minutes, buffer_minutes')
      .eq('appointment_id', subject.id).order('position');
    assert.ifError(beforeItems.error);
    assert.ok(beforeItems.data.length > 0, 'the booking carries itemized price snapshots');

    // An administrator confirmed a schedule exception: the visit is marked
    // reschedule_required and left otherwise untouched (no automatic move).
    const disrupted = await service.from('appointments')
      .update({ status: 'reschedule_required' }).eq('id', subject.id)
      .select('status, starts_at').single();
    assert.ifError(disrupted.error);
    assert.equal(disrupted.data.status, 'reschedule_required');
    assert.equal(Date.parse(disrupted.data.starts_at), Date.parse(wanted[0]),
      'marking a disruption never moves the appointment');

    // The secure link sees the disrupted state with both resolutions open and
    // the saved amounts intact.
    const lookup = await apiCall('/appointments/lookup', { body: { token: subjectToken } });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
    const view = lookup.body.data.appointment;
    assert.equal(view.status, 'reschedule_required');
    assert.equal(view.editable, true);
    assert.equal(view.cancellable, true);
    assert.equal(Number(view.total_price_egp), Number(beforeRow.data.total_price_egp));

    // A booking reference (readable or UUID) alone still grants nothing.
    const byReference = await apiCall('/appointments/lookup', { body: { token: subject.booking_reference } });
    assert.equal(byReference.status, 400);
    assert.equal(byReference.body.code, 'invalid_input');
    const byUuid = await apiCall('/appointments/lookup', { body: { token: subject.id } });
    assert.equal(byUuid.status, 404);
    assert.equal(byUuid.body.code, 'not_found');

    // Invalid and expired credentials are denied identically, and a refused
    // attempt never mutates the disrupted visit.
    const invalidToken = crypto.randomBytes(32).toString('base64url');
    const invalidLookup = await apiCall('/appointments/lookup', { body: { token: invalidToken } });
    assert.equal(invalidLookup.status, 404);
    assert.equal(invalidLookup.body.code, 'not_found');
    const invalidMove = await apiCall('/appointments/reschedule', {
      body: { token: invalidToken, start: wanted[2] },
    });
    assert.equal(invalidMove.status, 404);
    assert.equal(invalidMove.body.code, 'not_found');

    const expiredSession = await mintSession(subject.id, new Date(Date.now() - 60 * 1000).toISOString());
    const expiredLookup = await apiCall('/appointments/lookup', { body: { session_token: expiredSession } });
    assert.equal(expiredLookup.status, 404);
    assert.equal(expiredLookup.body.code, 'not_found');
    const expiredMove = await apiCall('/appointments/reschedule', {
      body: { session_token: expiredSession, start: wanted[2] },
    });
    assert.equal(expiredMove.status, 404);
    assert.equal(expiredMove.body.code, 'not_found');

    const untouched = await service.from('appointments')
      .select('status, starts_at').eq('id', subject.id).single();
    assert.ifError(untouched.error);
    assert.equal(untouched.data.status, 'reschedule_required');
    assert.equal(Date.parse(untouched.data.starts_at), Date.parse(wanted[0]));

    // A slot returned by availability but already taken by another confirmed
    // visit is refused at write time; the server never trusts the client.
    const conflictMove = await apiCall('/appointments/reschedule', {
      body: { token: subjectToken, start: wanted[1] },
    });
    assert.equal(conflictMove.status, 409, JSON.stringify(conflictMove.body));
    assert.equal(conflictMove.body.code, 'conflict');
    const afterConflict = await service.from('appointments')
      .select('status, starts_at').eq('id', subject.id).single();
    assert.ifError(afterConflict.error);
    assert.equal(afterConflict.data.status, 'reschedule_required');
    assert.equal(Date.parse(afterConflict.data.starts_at), Date.parse(wanted[0]));

    // Selecting a current availability slot succeeds atomically: the visit
    // becomes confirmed and the immutable booking-time snapshots survive.
    const moved = await apiCall('/appointments/reschedule', {
      body: { token: subjectToken, start: wanted[2] },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body, { ok: true, code: null, data: { rescheduled: true } });

    const afterRow = await service.from('appointments')
      .select('total_price_egp, reschedule_count, status, starts_at')
      .eq('id', subject.id).single();
    assert.ifError(afterRow.error);
    assert.equal(afterRow.data.status, 'confirmed');
    assert.equal(Date.parse(afterRow.data.starts_at), Date.parse(wanted[2]));
    assert.equal(Number(afterRow.data.total_price_egp), Number(beforeRow.data.total_price_egp),
      'rescheduling preserves the saved total verbatim');
    assert.equal(afterRow.data.reschedule_count, (beforeRow.data.reschedule_count ?? 0) + 1);

    const afterItems = await service.from('appointment_services')
      .select('service, position, price_egp, duration_minutes, buffer_minutes')
      .eq('appointment_id', subject.id).order('position');
    assert.ifError(afterItems.error);
    const shape = (rows) => rows.map((row) => [
      row.service, row.position, Number(row.price_egp), row.duration_minutes, row.buffer_minutes,
    ]);
    assert.deepEqual(shape(afterItems.data), shape(beforeItems.data),
      'patient rescheduling never re-prices the visit');

    const confirmed = await apiCall('/appointments/lookup', { body: { token: subjectToken } });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.data.appointment.status, 'confirmed');
    assert.equal(Number(confirmed.body.data.appointment.total_price_egp), Number(beforeRow.data.total_price_egp));

    // The blocker was never touched by the resolution.
    const blockerRow = await service.from('appointments').select('status').eq('id', blocker.id).single();
    assert.ifError(blockerRow.error);
    assert.equal(blockerRow.data.status, 'confirmed');
  });

  test('disruption resolution (#208): an unresolved visit stays reschedule_required until the patient cancels, which revokes the link', async () => {
    await resetRateLimits();
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const slot = availability.body.data.days
      .flatMap((day) => (day.code === null ? day.slots ?? [] : []))
      .find((candidate) => Date.parse(candidate.start) > minInstant);
    assert.ok(slot, 'the fixture schedule must offer a future bookable slot');

    const booked = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: slot.start,
      full_name: `مريض إلغاء ${RUN_TAG}`, phone: phoneFor('208c'),
    }, `it-${RUN_TAG}-disrupt-cancel`);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const appointment = await trackCreatedRows(booked.body.data.booking_reference);
    const token = await mintLinkToken(appointment.id);

    const marked = await service.from('appointments')
      .update({ status: 'reschedule_required' }).eq('id', appointment.id)
      .select('status, total_price_egp').single();
    assert.ifError(marked.error);
    assert.equal(marked.data.status, 'reschedule_required');

    // No action leaves the visit unresolved (never auto-cancelled or moved),
    // and the secure link reports it cancellable.
    const pending = await apiCall('/appointments/lookup', { body: { token } });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.data.appointment.status, 'reschedule_required');
    assert.equal(pending.body.data.appointment.cancellable, true);

    const cancel = await apiCall('/appointments/cancel', { body: { token } });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assert.deepEqual(cancel.body, { ok: true, code: null, data: { cancelled: true } });

    const cancelledRow = await service.from('appointments')
      .select('status, total_price_egp').eq('id', appointment.id).single();
    assert.ifError(cancelledRow.error);
    assert.equal(cancelledRow.data.status, 'cancelled');
    assert.equal(Number(cancelledRow.data.total_price_egp), Number(marked.data.total_price_egp),
      'cancellation never rewrites the saved price');

    // Cancellation is terminal for every credential on this visit.
    const tokenRows = await service.from('appointment_access_tokens')
      .select('token_hash').eq('appointment_id', appointment.id);
    assert.ifError(tokenRows.error);
    assert.equal(tokenRows.data.length, 0, 'cancellation revokes the disruption link');
    const replay = await apiCall('/appointments/cancel', { body: { token } });
    assert.equal(replay.status, 404);
    assert.equal(replay.body.code, 'not_found');

    // Issue #208 keeps the existing 3-hour cancellation window for disrupted
    // visits too: inside the final window the link reports no cancellation
    // and the server refuses it, while rescheduling stays open until start.
    const soonStart = new Date(Date.now() + 150 * 60 * 1000);
    const soonDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(soonStart);
    const soonTime = new Intl.DateTimeFormat('en-US', {
      timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hour12: true,
    }).format(soonStart);
    const soonRow = await service.from('appointments').insert({
      full_name: `مريض قريب ${RUN_TAG}`,
      phone: phoneFor('208d'),
      service: SERVICE,
      doctor: DOCTOR,
      appointment_date: soonDay,
      appointment_time: soonTime,
      starts_at: soonStart.toISOString(),
      ends_at: new Date(soonStart.getTime() + 40 * 60 * 1000).toISOString(),
      duration_minutes: 30,
      buffer_minutes: 10,
      status: 'reschedule_required',
    }).select('id').single();
    assert.ifError(soonRow.error);
    createdAppointmentIds.push(soonRow.data.id);
    const soonToken = await mintLinkToken(soonRow.data.id);

    const soonLookup = await apiCall('/appointments/lookup', { body: { token: soonToken } });
    assert.equal(soonLookup.status, 200);
    assert.equal(soonLookup.body.data.appointment.status, 'reschedule_required');
    assert.equal(soonLookup.body.data.appointment.cancellable, false,
      'inside the three-hour window the view never offers a refused cancellation');
    assert.equal(soonLookup.body.data.appointment.editable, true,
      'rescheduling is still available until the visit starts');

    const soonCancel = await apiCall('/appointments/cancel', { body: { token: soonToken } });
    assert.equal(soonCancel.status, 422, JSON.stringify(soonCancel.body));
    assert.equal(soonCancel.body.code, 'cutoff');
    const soonUnchanged = await service.from('appointments').select('status')
      .eq('id', soonRow.data.id).single();
    assert.ifError(soonUnchanged.error);
    assert.equal(soonUnchanged.data.status, 'reschedule_required',
      'a refused cancellation leaves the unresolved state intact for staff follow-up');
  });

  test('verification request (issues #123 and #172): a confirmed reference answers the indistinguishable envelope, stores the code hash-only, and refuses over-budget requests distinguishably', async () => {
    // Fixture: a confirmed booking on an otherwise-unused late slot.
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    let verificationSlot = null;
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) { verificationSlot = slot.start; break; }
      }
      if (verificationSlot) break;
    }
    assert.ok(verificationSlot, 'the fixture schedule must offer a late bookable slot');
    const booked = await bookViaApi({
      doctor: DOCTOR,
      services: [SERVICE],
      start: verificationSlot,
      full_name: `مريض تحقق ${RUN_TAG}`,
      phone: phoneFor('z'),
    }, `it-${RUN_TAG}-verif`);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const reference = booked.body.data.booking_reference;
    const appointmentRow = await trackCreatedRows(reference);

    const { status, body } = await apiCall('/appointments/verification/request', {
      body: { booking_reference: reference },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body, { status: 'sent_if_found', expires_in_seconds: 600 });
    assert.ok(!JSON.stringify(body).includes(phoneFor('z')), 'the phone never crosses the envelope');
    assert.ok(!JSON.stringify(body).includes(reference), 'no booking data is echoed');

    // Hash-only storage: the row carries a SHA-256 hex digest and no raw
    // code column exists at all.
    const rows = await service.from('appointment_verifications')
      .select('*').eq('appointment_id', appointmentRow.id);
    assert.ifError(rows.error);
    assert.equal(rows.data.length, 1, 'exactly one verification row was minted');
    const row = rows.data[0];
    assert.match(row.code_hash, /^[0-9a-f]{64}$/);
    assert.equal('code' in row, false, 'no raw code column');
    assert.equal(row.consumed_at, null);
    assert.ok(Date.parse(row.expires_at) > Date.now() + 9 * 60 * 1000, 'the code lives ~10 minutes');

    // A request for an unknown (shape-valid) reference is byte-identical.
    const unknown = await apiCall('/appointments/verification/request', {
      body: { booking_reference: 'ZZZZZZZZ' },
    });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, body, 'existence is never distinguishable');
    const unknownRows = await service.from('appointment_verifications')
      .select('id', { count: 'exact', head: true })
      .eq('appointment_id', appointmentRow.id);
    assert.ifError(unknownRows.error);
    assert.equal(unknownRows.count, 1, 'an unknown reference stores nothing');

    // The 60-second per-booking throttle now answers a DISTINGUISHABLE
    // refusal (issue #172): 429 `rate_limited` with the server-computed
    // retry budget, and no second row is minted. The unknown-reference
    // envelope above stays byte-identical — the throttle verdict exists
    // exactly so the acceptance case can tell enforcement from silence.
    const repeat = await apiCall('/appointments/verification/request', {
      body: { booking_reference: reference },
    });
    assert.equal(repeat.status, 429, JSON.stringify(repeat.body));
    assert.equal(repeat.body.ok, false);
    assert.equal(repeat.body.code, 'rate_limited');
    assert.ok(
      Number.isInteger(repeat.body.retry_after_seconds)
        && repeat.body.retry_after_seconds >= 1
        && repeat.body.retry_after_seconds <= 60,
      `the cooldown refusal reports a retry budget within 60 seconds, got ${JSON.stringify(repeat.body)}`,
    );
    assert.ok(Number(repeat.headers.get('retry-after')) >= 1, 'the refusal carries Retry-After');
    const afterRepeat = await service.from('appointment_verifications')
      .select('id', { count: 'exact', head: true })
      .eq('appointment_id', appointmentRow.id);
    assert.ifError(afterRepeat.error);
    assert.equal(afterRepeat.count, 1, 'the 60-second throttle minted no second code');

    // The 3-per-rolling-hour cap: with two older rows added, the booking is
    // at its hourly budget — the next request is refused with the hourly
    // rate_limited verdict too (issue #172).
    const backdated = [1, 2].map((n) => ({
      appointment_id: appointmentRow.id,
      code_hash: 'a'.repeat(64),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      created_at: new Date(Date.now() - n * 60 * 1000).toISOString(),
    }));
    const ins = await service.from('appointment_verifications').insert(backdated);
    assert.ifError(ins.error);
    const third = await apiCall('/appointments/verification/request', {
      body: { booking_reference: reference },
    });
    assert.equal(third.status, 429, JSON.stringify(third.body));
    assert.equal(third.body.ok, false);
    assert.equal(third.body.code, 'rate_limited');
    assert.ok(
      Number.isInteger(third.body.retry_after_seconds)
        && third.body.retry_after_seconds >= 1
        && third.body.retry_after_seconds <= 3600,
      `the hourly refusal reports a retry budget within the rolling hour, got ${JSON.stringify(third.body)}`,
    );
    const afterHourly = await service.from('appointment_verifications')
      .select('id', { count: 'exact', head: true })
      .eq('appointment_id', appointmentRow.id);
    assert.ifError(afterHourly.error);
    assert.equal(afterHourly.count, 3, 'the hourly cap minted no fourth code');
  });

  test('verification RPC is service-role-only: anon keys can neither mint codes nor read them', async () => {
    const res = await globalThis.fetch(`${URL}/rest/v1/rpc/appointment_verification_request`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${ANON_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ p_booking_reference: 'ZZZZZZZZ' }),
    });
    assert.notEqual(res.status, 200, 'anon callers must never drive the verification RPC');
    assert.ok(!JSON.stringify(await res.json()).includes('"ok":true'));

    // Contrast: the service role CAN call it (this is the edge function's
    // own credential), and an unknown reference honestly answers not_found.
    const serviceCall = await service.rpc('appointment_verification_request', { p_booking_reference: 'ZZZZZZZZ' });
    assert.ifError(serviceCall.error);
    assert.deepEqual(serviceCall.data, { ok: false, code: 'not_found' });
  });

  /** Fixture codes are minted hash-first: codes are stored hash-only, so a
   *  test knows the code only by constructing the row itself (the
   *  delivery-flow minting prior art). */
  const mintCode = async (appointmentId, code, expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()) => {
    const ins = await service.from('appointment_verifications').insert({
      appointment_id: appointmentId,
      code_hash: crypto.createHash('sha256').update(code).digest('hex'),
      expires_at: expiresAt,
    });
    assert.ifError(ins.error);
  };

  /** Link tokens are minted exactly like the delivery flow: the raw
   *  material exists only here, the row keeps the hash. The delivery flow
   *  itself (appointment.created → appointment-webhook) may have already
   *  minted the primary token asynchronously, so the fixture replaces it:
   *  delete, then insert, retrying once if the async mint raced in
   *  between (the unique primary-token index is the arbiter). */
  const mintLinkToken = async (appointmentId) => {
    const raw = crypto.randomBytes(32).toString('base64url');
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const del = await service.from('appointment_access_tokens').delete().eq('appointment_id', appointmentId);
      assert.ifError(del.error);
      const ins = await service.from('appointment_access_tokens').insert({
        appointment_id: appointmentId,
        token_hash: crypto.createHash('sha256').update(raw).digest('hex'),
      });
      if (!ins.error) return raw;
      lastError = ins.error;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.fail(`the async delivery mint never settled; the fixture could not own the link token: ${JSON.stringify(lastError)}`);
  };

  test('verification confirm (issue #124): a correct code exchanges for a hash-only session, replay never works', async () => {
    // Fixture: a confirmed booking plus a live verification row minted
    // hash-first (see mintCode above).
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const takenSlots = new Set();
    const pickSlot = () => {
      for (const day of availability.body.data.days) {
        for (const slot of day.slots ?? []) {
          if (day.code === null && Date.parse(slot.start) > minInstant && !takenSlots.has(slot.start)) {
            takenSlots.add(slot.start);
            return slot.start;
          }
        }
      }
      return null;
    };
    const bookFixture = async (phoneSuffix, idemTag) => {
      const slot = pickSlot();
      assert.ok(slot, 'the fixture schedule must offer another late bookable slot');
      const booked = await bookViaApi({
        doctor: DOCTOR, services: [SERVICE], start: slot,
        full_name: `مريض تأكيد ${RUN_TAG}`, phone: phoneFor(phoneSuffix),
      }, `it-${RUN_TAG}-${idemTag}`);
      assert.equal(booked.status, 200, JSON.stringify(booked.body));
      return trackCreatedRows(booked.body.data.booking_reference);
    };

    const successBooking = await bookFixture('c', 'verif-c');
    await mintCode(successBooking.id, '135790');
    const confirmCall = (reference, code) => apiCall('/appointments/verification/confirm', {
      body: { booking_reference: reference, code },
    });

    const good = await confirmCall(successBooking.booking_reference, '135790');
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.deepEqual(good.body, { session_token: good.body.session_token, expires_in_seconds: 900 },
      'the owner envelope: session token + 900-second expiry, exactly these keys');
    assert.match(good.body.session_token, /^[A-Za-z0-9_-]{43}$/, '32-byte base64url token');
    assert.equal(good.body.error, undefined);
    assert.ok(!JSON.stringify(good.body).includes('135790'), 'the code is never echoed');

    // Session storage is hash-only, scoped to the one appointment, ~15 min.
    const sessions = await service.from('appointment_sessions')
      .select('*').eq('appointment_id', successBooking.id);
    assert.ifError(sessions.error);
    assert.equal(sessions.data.length, 1, 'exactly one session row');
    assert.equal(sessions.data[0].token_hash,
      crypto.createHash('sha256').update(good.body.session_token).digest('hex'));
    assert.equal('token' in sessions.data[0], false, 'no raw token column');
    assert.ok(Date.parse(sessions.data[0].expires_at) > Date.now() + 14 * 60 * 1000, 'lives ~15 minutes');

    // The sessions table is service-role-only at the storage layer too:
    // grants are revoked from anon, so direct REST reads fail (RLS alone
    // would return an empty array — revocation is what refuses loudly).
    const anonRead = await globalThis.fetch(`${URL}/rest/v1/appointment_sessions?select=*`, {
      headers: { apikey: ANON_KEY, authorization: `Bearer ${ANON_KEY}` },
    });
    assert.notEqual(anonRead.status, 200, 'anon keys can never read the sessions table');

    // Single use: the same code (or any code) can never confirm again.
    const replay = await confirmCall(successBooking.booking_reference, '135790');
    assert.equal(replay.status, 401, JSON.stringify(replay.body));
    assert.equal(replay.body.error, 'invalid_or_expired_code');
    assert.equal(typeof replay.body.attempts_left, 'number');
    const stillOne = await service.from('appointment_sessions')
      .select('id', { count: 'exact', head: true }).eq('appointment_id', successBooking.id);
    assert.ifError(stillOne.error);
    assert.equal(stillOne.count, 1, 'replay minted no second session');

    // An expired code is the identical envelope — and its stale row is
    // dropped eagerly by the call itself (no cron). The first (consumed)
    // row keeps living until its own expiry passes.
    await mintCode(successBooking.id, '246801', new Date(Date.now() - 60 * 1000).toISOString());
    const expired = await confirmCall(successBooking.booking_reference, '246801');
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error, 'invalid_or_expired_code');
    const afterExpiry = await service.from('appointment_verifications')
      .select('consumed_at, expires_at').eq('appointment_id', successBooking.id);
    assert.ifError(afterExpiry.error);
    assert.equal(afterExpiry.data.length, 1, 'the expired row expired on the call');
    assert.equal(afterExpiry.data[0].consumed_at !== null, true, 'only the consumed row remains');
  });

  test('verification confirm: wrong attempts count down and the third locks the whole booking for 15 minutes', async () => {
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    let lockSlot = null;
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) {
          lockSlot = slot.start; // keep the last free late slot of the horizon
        }
      }
    }
    assert.ok(lockSlot, 'the fixture schedule must offer a late bookable slot');
    const booked = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: lockSlot,
      full_name: `مريض قفل ${RUN_TAG}`, phone: phoneFor('d'),
    }, `it-${RUN_TAG}-verif-d`);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const lockReference = booked.body.data.booking_reference;
    const lockRow = await trackCreatedRows(lockReference);

    await mintCode(lockRow.id, '987654');

    const confirmCall = (code) => apiCall('/appointments/verification/confirm', {
      body: { booking_reference: lockReference, code },
    });

    // Two wrong attempts count down 2, 1 — identical envelopes.
    let r = await confirmCall('111111');
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'invalid_or_expired_code', attempts_left: 2 });
    r = await confirmCall('222222');
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'invalid_or_expired_code', attempts_left: 1 });

    // The third wrong attempt locks: attempts_left hits 0 and the booking's
    // verification is locked for 15 minutes — even the CORRECT code is
    // refused, with the same envelope.
    r = await confirmCall('333333');
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'invalid_or_expired_code', attempts_left: 0 });
    r = await confirmCall('987654');
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'invalid_or_expired_code', attempts_left: 0 },
      'the correct code is refused during lockout with the identical envelope');
    const locked = await service.from('appointment_verifications')
      .select('lockout_until, attempts').eq('appointment_id', lockRow.id).maybeSingle();
    assert.ifError(locked.error);
    assert.ok(locked.data.lockout_until > new Date(Date.now() + 14 * 60 * 1000).toISOString(),
      'a 15-minute lockout is recorded');
    assert.equal(locked.data.attempts, 3);

    // While locked, a fresh code request is refused by the same per-booking
    // budget (the minted code is seconds old): the distinguishable 429
    // `rate_limited` verdict (issue #172) and no new row is minted (the
    // lock cannot be walked around with a new code).
    const requestDuring = await apiCall('/appointments/verification/request', {
      body: { booking_reference: lockReference },
    });
    assert.equal(requestDuring.status, 429, JSON.stringify(requestDuring.body));
    assert.equal(requestDuring.body.ok, false);
    assert.equal(requestDuring.body.code, 'rate_limited');
    const rowsDuring = await service.from('appointment_verifications')
      .select('id', { count: 'exact', head: true }).eq('appointment_id', lockRow.id);
    assert.ifError(rowsDuring.error);
    assert.equal(rowsDuring.count, 1, 'the lockout suppresses new codes');

    // An unknown reference confirms to the identical failure envelope.
    const unknown = await confirmCall('444444');
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, 'invalid_or_expired_code');
    assert.equal(typeof unknown.body.attempts_left, 'number');

    // Anon keys can neither mint sessions nor drive the confirm RPC.
    const anonRpc = await globalThis.fetch(`${URL}/rest/v1/rpc/appointment_verification_confirm`, {
      method: 'POST',
      headers: { apikey: ANON_KEY, authorization: `Bearer ${ANON_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ p_booking_reference: 'ZZZZZZZZ', p_code: '123456' }),
    });
    assert.notEqual(anonRpc.status, 200, 'anon callers must never drive the confirm RPC');
  });

  test('dual credentials (issue #125): lookup, reschedule and cancel behave identically under the link token and a session token', async () => {
    await resetRateLimits();
    // Two fixture bookings: A is driven through the session path, B through
    // the link path, and their verdicts are compared action by action.
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const lateSlots = [];
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) lateSlots.push(slot.start);
      }
    }
    assert.ok(lateSlots.length >= 4, 'the fixture schedule must offer four late bookable slots');
    // Slots already reserved by other tests in this run: the horizon grid is
    // shared, so the picker avoids both taken starts and (durations +
    // buffers being longer than the grid step) anything within an hour of a
    // chosen instant — the exclusion constraint would honestly answer
    // conflict otherwise.
    const bookedRows = await service.from('appointments').select('starts_at')
      .eq('doctor', DOCTOR).in('status', ['confirmed', 'pending']);
    assert.ifError(bookedRows.error);
    const takenInstants = bookedRows.data.map((r) => Date.parse(r.starts_at));
    const spacedPick = (exclude) => {
      for (let i = lateSlots.length - 1; i >= 0; i--) {
        const t = Date.parse(lateSlots[i]);
        if (takenInstants.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)
          && exclude.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)) {
          return lateSlots[i];
        }
      }
      return null;
    };
    const bookAt = async (slot, name, suffix, idemTag) => {
      const booked = await bookViaApi({
        doctor: DOCTOR, services: [SERVICE], start: slot,
        full_name: `${name} ${RUN_TAG}`, phone: phoneFor(suffix),
      }, `it-${RUN_TAG}-${idemTag}`);
      assert.equal(booked.status, 200, JSON.stringify(booked.body));
      return trackCreatedRows(booked.body.data.booking_reference);
    };

    const slotA0 = spacedPick([]);
    const slotB0 = spacedPick([Date.parse(slotA0)]);
    assert.ok(slotA0 && slotB0, 'the fixture schedule must offer two spaced free slots');
    const bookingA = await bookAt(slotA0, 'مريض جلسة', 'e', 'verif-e');
    const bookingB = await bookAt(slotB0, 'مريض رابط', 'f', 'verif-f');
    const linkA = await mintLinkToken(bookingA.id);
    const linkB = await mintLinkToken(bookingB.id);

    // A session for exactly booking A (request → confirm, the #123/#124 flow).
    await mintCode(bookingA.id, '246810');
    const confirm = await apiCall('/appointments/verification/confirm', {
      body: { booking_reference: bookingA.booking_reference, code: '246810' },
    });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const session = confirm.body.session_token;

    // Credential equivalence on data: the SAME appointment view under both
    // credentials — byte-identical envelope.
    const viaLink = await apiCall('/appointments/lookup', { body: { token: linkA } });
    const viaSession = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(viaLink.status, 200, JSON.stringify(viaLink.body));
    assert.equal(viaSession.status, 200, JSON.stringify(viaSession.body));
    assert.deepEqual(viaSession.body, viaLink.body,
      'the session answers the identical lookup envelope for the same appointment');
    assert.equal(viaSession.body.data.appointment.booking_reference, bookingA.booking_reference,
      'a session is scoped to exactly its own appointment');

    // Credential equivalence on reschedule: A moves under the session, B
    // under the link — same 200 envelope.
    const slotA1 = spacedPick([Date.parse(slotA0), Date.parse(slotB0)]);
    const slotB1 = spacedPick([Date.parse(slotA0), Date.parse(slotB0), Date.parse(slotA1)]);
    assert.ok(slotA1 && slotB1, 'the fixture schedule must offer two more spaced free slots');
    const resA = await apiCall('/appointments/reschedule', { body: { session_token: session, start: slotA1 } });
    assert.equal(resA.status, 200, JSON.stringify(resA.body));
    assert.deepEqual(resA.body, { ok: true, code: null, data: { rescheduled: true } });
    const resB = await apiCall('/appointments/reschedule', { body: { token: linkB, start: slotB1 } });
    assert.equal(resB.status, 200, JSON.stringify(resB.body));
    assert.deepEqual(resB.body, { ok: true, code: null, data: { rescheduled: true } });

    // Scoping: the session's actions touched ONLY its own appointment —
    // B kept the time its own link credential moved it to.
    const rowA = await service.from('appointments').select('starts_at').eq('id', bookingA.id).maybeSingle();
    const rowB = await service.from('appointments').select('starts_at').eq('id', bookingB.id).maybeSingle();
    assert.ifError(rowA.error);
    assert.ifError(rowB.error);
    assert.equal(new Date(rowA.data.starts_at).toISOString(), new Date(slotA1).toISOString());
    assert.equal(new Date(rowB.data.starts_at).toISOString(), new Date(slotB1).toISOString());

    // Credential equivalence on cancellation: B under the link (existing
    // behavior preserved), A under the session — same envelope, and BOTH
    // drop the long-token rows (a session-driven cancel kills the link
    // exactly as a link-driven one does).
    const cancelB = await apiCall('/appointments/cancel', { body: { token: linkB } });
    assert.equal(cancelB.status, 200, JSON.stringify(cancelB.body));
    assert.deepEqual(cancelB.body, { ok: true, code: null, data: { cancelled: true } });
    const cancelA = await apiCall('/appointments/cancel', { body: { session_token: session } });
    assert.equal(cancelA.status, 200, JSON.stringify(cancelA.body));
    assert.deepEqual(cancelA.body, { ok: true, code: null, data: { cancelled: true } });

    const tokensA = await service.from('appointment_access_tokens')
      .select('token_hash', { count: 'exact', head: true }).eq('appointment_id', bookingA.id);
    const tokensB = await service.from('appointment_access_tokens')
      .select('token_hash', { count: 'exact', head: true }).eq('appointment_id', bookingB.id);
    assert.ifError(tokensA.error);
    assert.ifError(tokensB.error);
    assert.equal(tokensA.count, 0, 'a session-driven cancel deletes the long-token rows');
    assert.equal(tokensB.count, 0, 'the link-driven cancel keeps its single-use behavior');

    // The link can no longer even read the cancelled visit. Issue #132:
    // cancellation is terminal for the session as well — no residual
    // readable power survives a cancel (a dead booking is nobody's to
    // poll), so the session resolves exactly like the dead link.
    const afterA = await apiCall('/appointments/lookup', { body: { token: linkA } });
    assert.equal(afterA.status, 404);
    assert.equal(afterA.body.code, 'not_found');
    const residual = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(residual.status, 404);
    assert.equal(residual.body.code, 'not_found');
    const recancel = await apiCall('/appointments/cancel', { body: { session_token: session } });
    assert.equal(recancel.status, 404, JSON.stringify(recancel.body));
    assert.equal(recancel.body.code, 'not_found');

    // An unknown session token answers the SAME not-found class as an
    // unknown link token — no oracle between the credential classes.
    const unknownSession = await apiCall('/appointments/lookup', {
      body: { session_token: crypto.randomBytes(32).toString('base64url') },
    });
    const unknownLink = await apiCall('/appointments/lookup', {
      body: { token: crypto.randomBytes(32).toString('base64url') },
    });
    assert.equal(unknownSession.status, 404);
    assert.equal(unknownSession.body.code, 'not_found');
    assert.deepEqual(unknownSession.body, unknownLink.body);

    // An expired session is the same verdict — and its stale row expired
    // on the call (no cron). After the #132 terminal cancellation the
    // confirm session no longer exists either: nothing survives a cancel.
    const rawExpired = crypto.randomBytes(32).toString('base64url');
    const expIns = await service.from('appointment_sessions').insert({
      appointment_id: bookingA.id,
      token_hash: crypto.createHash('sha256').update(rawExpired).digest('hex'),
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });
    assert.ifError(expIns.error);
    const expiredSession = await apiCall('/appointments/lookup', { body: { session_token: rawExpired } });
    assert.equal(expiredSession.status, 404);
    assert.equal(expiredSession.body.code, 'not_found');
    const sessionRows = await service.from('appointment_sessions')
      .select('token_hash, expires_at').eq('appointment_id', bookingA.id);
    assert.ifError(sessionRows.error);
    assert.equal(sessionRows.data.length, 0,
      'cancellation deleted the session rows; the expired fixture row expired on the call');
  });

  test('dual credentials: cutoffs are credential-independent — the session is never a loophole', async () => {
    await resetRateLimits();
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const lateSlots = [];
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) lateSlots.push(slot.start);
      }
    }
    assert.ok(lateSlots.length >= 2, 'the fixture schedule must offer late bookable slots');
    // Two visits an hour apart: the second's slot is the conflict target
    // the session will later be pointed at.
    const spacedFrom = (exclude) => {
      for (let i = lateSlots.length - 1; i >= 0; i--) {
        const t = Date.parse(lateSlots[i]);
        if (exclude.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)) return lateSlots[i];
      }
      return null;
    };
    const cutoffSlot = spacedFrom([]);
    const occupiedSlot = spacedFrom([Date.parse(cutoffSlot)]);
    assert.ok(cutoffSlot && occupiedSlot, 'the fixture schedule must offer two spaced free slots');
    const booked = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: cutoffSlot,
      full_name: `مريض قصوى ${RUN_TAG}`, phone: phoneFor('g'),
    }, `it-${RUN_TAG}-verif-g`);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const cutoffRow = await trackCreatedRows(booked.body.data.booking_reference);

    // A second booking owns a slot the session will later be pointed at.
    const r2 = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: occupiedSlot,
      full_name: `مريض مشغول ${RUN_TAG}`, phone: phoneFor('h'),
    }, `it-${RUN_TAG}-verif-h`);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    await trackCreatedRows(r2.body.data.booking_reference);

    const link = await mintLinkToken(cutoffRow.id);
    await mintCode(cutoffRow.id, '135791');
    const confirm = await apiCall('/appointments/verification/confirm', {
      body: { booking_reference: cutoffRow.booking_reference, code: '135791' },
    });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const session = confirm.body.session_token;

    // Anchor the visit just under the 3-hour cancellation cutoff (but not
    // started): the 2-hour booking lead is past, the visit has not begun.
    const backdated = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const upd = await service.from('appointments')
      .update({ starts_at: backdated }).eq('id', cutoffRow.id);
    assert.ifError(upd.error);

    // Cancellation inside the 3-hour window: identical 422 under BOTH
    // credentials — the cutoff is computed in one place.
    const cutSession = await apiCall('/appointments/cancel', { body: { session_token: session } });
    assert.equal(cutSession.status, 422, JSON.stringify(cutSession.body));
    assert.equal(cutSession.body.code, 'cutoff');
    const cutLink = await apiCall('/appointments/cancel', { body: { token: link } });
    assert.equal(cutLink.status, 422, JSON.stringify(cutLink.body));
    assert.deepEqual(cutLink.body, cutSession.body,
      'the cutoff verdict is byte-identical under either credential');

    // Rescheduling inside the 2-hour lead: identical 422 under BOTH
    // credentials (the visit itself has not started, so its own reschedule
    // cutoff passes; the lead refuses the target).
    const tooSoon = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    const soonSession = await apiCall('/appointments/reschedule', { body: { session_token: session, start: tooSoon } });
    assert.equal(soonSession.status, 422, JSON.stringify(soonSession.body));
    assert.equal(soonSession.body.code, 'too_soon');
    const soonLink = await apiCall('/appointments/reschedule', { body: { token: link, start: tooSoon } });
    assert.equal(soonLink.status, 422, JSON.stringify(soonLink.body));
    assert.deepEqual(soonLink.body, soonSession.body,
      'the lead verdict is byte-identical under either credential');

    // A taken target conflicts under BOTH credentials — the session is
    // pointed at the other booking's own start.
    const conflictSession = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: occupiedSlot },
    });
    assert.equal(conflictSession.status, 409, JSON.stringify(conflictSession.body));
    assert.equal(conflictSession.body.code, 'conflict');
    const conflictLink = await apiCall('/appointments/reschedule', {
      body: { token: link, start: occupiedSlot },
    });
    assert.equal(conflictLink.status, 409, JSON.stringify(conflictLink.body));
    assert.deepEqual(conflictLink.body, conflictSession.body,
      'the conflict verdict is byte-identical under either credential');

    // A start outside the published hours is refused under the session
    // (03:00 Cairo, on-grid, inside the horizon, past the lead).
    const outsideDay = addDays(cairoToday(), 10);
    const outsideHours = `${outsideDay}T01:00:00Z`; // 03:00 Africa/Cairo (UTC+2)
    const outSession = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: outsideHours },
    });
    assert.equal(outSession.status, 422, JSON.stringify(outSession.body));
    assert.equal(outSession.body.code, 'outside_hours');

    // After the visit STARTS, reschedule is refused under BOTH credentials
    // with the same cutoff verdict — the session never outlives the rules.
    const started = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const startedUpd = await service.from('appointments')
      .update({ starts_at: started }).eq('id', cutoffRow.id);
    assert.ifError(startedUpd.error);
    const doneSession = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: cutoffSlot },
    });
    assert.equal(doneSession.status, 422, JSON.stringify(doneSession.body));
    assert.equal(doneSession.body.code, 'cutoff');
    const doneLink = await apiCall('/appointments/reschedule', {
      body: { token: link, start: cutoffSlot },
    });
    assert.equal(doneLink.status, 422, JSON.stringify(doneLink.body));
    assert.deepEqual(doneLink.body, doneSession.body,
      'the started-visit cutoff is byte-identical under either credential');

    // Nothing changed: the visit keeps its started instant and both
    // credentials still resolve it.
    const row = await service.from('appointments').select('starts_at, status').eq('id', cutoffRow.id).maybeSingle();
    assert.ifError(row.error);
    assert.equal(new Date(row.data.starts_at).toISOString(), started);
    assert.equal(row.data.status, 'confirmed');
  });

  /** A session row minted directly by the fixture (the confirm flow's
   *  storage discipline: the raw material exists only here, the row keeps
   *  the hash). Used to re-arm a session without spending another code,
   *  and to simulate the passage of time through the expiry column. */
  const mintSession = async (appointmentId, expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString()) => {
    const raw = crypto.randomBytes(32).toString('base64url');
    const ins = await service.from('appointment_sessions').insert({
      appointment_id: appointmentId,
      token_hash: crypto.createHash('sha256').update(raw).digest('hex'),
      expires_at: expiresAt,
    });
    assert.ifError(ins.error);
    return raw;
  };

  /** The stored expiry of one session row (null once the row is gone). */
  const sessionExpiry = async (appointmentId, rawToken) => {
    const row = await service.from('appointment_sessions').select('expires_at')
      .eq('appointment_id', appointmentId)
      .eq('token_hash', crypto.createHash('sha256').update(rawToken).digest('hex'))
      .maybeSingle();
    assert.ifError(row.error);
    return row.data === null ? null : Date.parse(row.data.expires_at);
  };

  /** Time travel at the HTTP seam: pull the session's stored expiry down to
   *  just above the window's edge, so the NEXT call decides whether the
   *  session lives (a successful use refreshes) or dies (an idle one). */
  const armNearExpiry = async (appointmentId, rawToken) => {
    const near = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    const upd = await service.from('appointment_sessions')
      .update({ expires_at: near })
      .eq('appointment_id', appointmentId)
      .eq('token_hash', crypto.createHash('sha256').update(rawToken).digest('hex'));
    assert.ifError(upd.error);
  };

  test('sliding session (issue #132): every successful session-authenticated operation refreshes the 15-minute window; failures never do', async () => {
    await resetRateLimits();
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const lateSlots = [];
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) lateSlots.push(slot.start);
      }
    }
    assert.ok(lateSlots.length >= 3, 'the fixture schedule must offer late bookable slots');
    const takenRows = await service.from('appointments').select('starts_at')
      .eq('doctor', DOCTOR).in('status', ['confirmed', 'pending']);
    assert.ifError(takenRows.error);
    const takenInstants = takenRows.data.map((r) => Date.parse(r.starts_at));
    const spacedPick = (exclude) => {
      for (let i = lateSlots.length - 1; i >= 0; i--) {
        const t = Date.parse(lateSlots[i]);
        if (takenInstants.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)
          && exclude.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)) {
          return lateSlots[i];
        }
      }
      return null;
    };
    const slotA0 = spacedPick([]);
    const occupiedSlot = spacedPick([Date.parse(slotA0)]);
    assert.ok(slotA0 && occupiedSlot, 'the fixture schedule must offer two spaced free slots');
    const bookedA = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: slotA0,
      full_name: `مريض متجدد ${RUN_TAG}`, phone: phoneFor('i'),
    }, `it-${RUN_TAG}-slide-a`);
    assert.equal(bookedA.status, 200, JSON.stringify(bookedA.body));
    const bookingA = await trackCreatedRows(bookedA.body.data.booking_reference);
    // A second booking owns the instant the failed attempt will target.
    const bookedB = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: occupiedSlot,
      full_name: `مريض مشغول ${RUN_TAG}`, phone: phoneFor('j'),
    }, `it-${RUN_TAG}-slide-b`);
    assert.equal(bookedB.status, 200, JSON.stringify(bookedB.body));
    await trackCreatedRows(bookedB.body.data.booking_reference);

    await mintCode(bookingA.id, '159357');
    const confirm = await apiCall('/appointments/verification/confirm', {
      body: { booking_reference: bookingA.booking_reference, code: '159357' },
    });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const session = confirm.body.session_token;

    // LOOKUP refreshes: with the stored expiry one step from dying, a
    // successful lookup pays the window back in full (now + 15 minutes).
    await armNearExpiry(bookingA.id, session);
    const liveLookup = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(liveLookup.status, 200, JSON.stringify(liveLookup.body));
    const afterLookup = await sessionExpiry(bookingA.id, session);
    assert.ok(afterLookup > Date.now() + 14 * 60 * 1000,
      'a successful lookup refreshed the window to a full 15 minutes');

    // RESCHEDULE refreshes the same way.
    const slotA1 = spacedPick([Date.parse(slotA0), Date.parse(occupiedSlot)]);
    assert.ok(slotA1, 'the fixture schedule must offer one more spaced free slot');
    await armNearExpiry(bookingA.id, session);
    const moved = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: slotA1 },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body, { ok: true, code: null, data: { rescheduled: true } });
    const afterReschedule = await sessionExpiry(bookingA.id, session);
    assert.ok(afterReschedule > Date.now() + 14 * 60 * 1000,
      'a successful reschedule refreshed the window to a full 15 minutes');

    // FAILED attempts never refresh: a conflict verdict is not a use.
    await armNearExpiry(bookingA.id, session);
    const failed = await apiCall('/appointments/reschedule', {
      body: { session_token: session, start: occupiedSlot },
    });
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.equal(failed.body.code, 'conflict');
    const afterFailure = await sessionExpiry(bookingA.id, session);
    assert.ok(afterFailure > Date.now() + 60 * 1000 && afterFailure < Date.now() + 5 * 60 * 1000,
      'the failed attempt left the near-expiry window untouched');

    // The session still works inside its (short) remaining window — the
    // failure neither killed it nor paid it back.
    const stillAlive = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(stillAlive.status, 200, JSON.stringify(stillAlive.body));

    // IDLE beyond the window dies: with the expiry in the past, the same
    // session answers the identical not_found verdict — and its stale row
    // expired on the call (no cron).
    const stale = new Date(Date.now() - 60 * 1000).toISOString();
    const staleUpd = await service.from('appointment_sessions')
      .update({ expires_at: stale })
      .eq('appointment_id', bookingA.id)
      .eq('token_hash', crypto.createHash('sha256').update(session).digest('hex'));
    assert.ifError(staleUpd.error);
    const idled = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(idled.status, 404);
    assert.equal(idled.body.code, 'not_found');
    assert.equal(await sessionExpiry(bookingA.id, session), null, 'the idled row expired on the call');

    // CANCEL terminates: a fresh live session cancels the booking, and the
    // cancellation ends the session outright (nothing survives to poll a
    // dead booking).
    const freshSession = await mintSession(bookingA.id);
    const cancel = await apiCall('/appointments/cancel', { body: { session_token: freshSession } });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assert.deepEqual(cancel.body, { ok: true, code: null, data: { cancelled: true } });
    assert.equal(await sessionExpiry(bookingA.id, freshSession), null,
      'a successful cancel deleted the session rows');
    const afterCancel = await apiCall('/appointments/lookup', { body: { session_token: freshSession } });
    assert.equal(afterCancel.status, 404);
    assert.equal(afterCancel.body.code, 'not_found');
  });

  test('sliding session: the link-token branch never refreshes — only session uses extend the window', async () => {
    await resetRateLimits();
    const from = addDays(cairoToday(), 5);
    const to = addDays(cairoToday(), 7);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    const minInstant = Date.now() + 3 * 60 * 60 * 1000;
    const lateSlots = [];
    for (const day of availability.body.data.days) {
      for (const slot of day.slots ?? []) {
        if (day.code === null && Date.parse(slot.start) > minInstant) lateSlots.push(slot.start);
      }
    }
    const takenRows = await service.from('appointments').select('starts_at')
      .eq('doctor', DOCTOR).in('status', ['confirmed', 'pending']);
    assert.ifError(takenRows.error);
    const takenInstants = takenRows.data.map((r) => Date.parse(r.starts_at));
    let linkSlot = null;
    for (let i = lateSlots.length - 1; i >= 0; i--) {
      const t = Date.parse(lateSlots[i]);
      if (takenInstants.every((u) => Math.abs(u - t) >= 60 * 60 * 1000)) { linkSlot = lateSlots[i]; break; }
    }
    assert.ok(linkSlot, 'the fixture schedule must offer a free late slot');
    const booked = await bookViaApi({
      doctor: DOCTOR, services: [SERVICE], start: linkSlot,
      full_name: `مريض رابط ${RUN_TAG}`, phone: phoneFor('k'),
    }, `it-${RUN_TAG}-slide-c`);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const booking = await trackCreatedRows(booked.body.data.booking_reference);
    const link = await mintLinkToken(booking.id);

    // The booking holds BOTH credentials; the session is armed near its
    // edge so any forbidden refresh would be visible.
    const session = await mintSession(booking.id);
    await armNearExpiry(booking.id, session);
    const armedExpiry = await sessionExpiry(booking.id, session);
    assert.ok(armedExpiry !== null);

    // A link-token lookup succeeds but must not touch the session row:
    // the long-lived link is not an activity signal for the session.
    const viaLink = await apiCall('/appointments/lookup', { body: { token: link } });
    assert.equal(viaLink.status, 200, JSON.stringify(viaLink.body));
    assert.equal(await sessionExpiry(booking.id, session), armedExpiry,
      'the link-token branch left the session expiry untouched');

    // The session itself still works inside its remaining window.
    const viaSession = await apiCall('/appointments/lookup', { body: { session_token: session } });
    assert.equal(viaSession.status, 200, JSON.stringify(viaSession.body));
  });

  test('deposit booking snapshots service share and payment instructions, reserves the slot, and can cancel before the 3-hour cutoff', async (t) => {
    await resetRateLimits();
    const policy = await service.from('services').update({ deposit_percentage: 50 }).eq('slug', SERVICE);
    assert.ifError(policy.error);
    const paymentUpdate = await service.from('clinic_info').update({
      payment_method_name: 'InstaPay test',
      payment_method_account: `clinic-${RUN_TAG}@example.test`,
      payment_instructions_ar: 'تعليمات اختبار: أرسل العربون واحتفظ بالإيصال.',
      payment_instructions_en: 'Test instructions: send the deposit and keep the receipt.',
    }).eq('id', 1);
    assert.ifError(paymentUpdate.error);

    const from = addDays(cairoToday(), 2);
    const to = addDays(cairoToday(), 4);
    const availability = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${from}&to=${to}`,
    );
    assert.equal(availability.status, 200, JSON.stringify(availability.body));
    const freeSlot = availability.body.data.days.flatMap((day) => day.slots ?? [])
      .find((slot) => Date.parse(slot.start) > Date.now() + 3 * 60 * 60 * 1000);
    assert.ok(freeSlot, 'a free future slot is available for the deposit fixture');

    const payload = {
      doctor: DOCTOR,
      services: [SERVICE],
      start: freeSlot.start,
      full_name: `Deposit Patient ${RUN_TAG}`,
      phone: phoneFor('d'),
      total_price_egp: 50,
      accepted_deposit_egp: 25,
    };
    const idempotencyKey = `it-${RUN_TAG}-deposit`;
    const booked = await bookViaApi(payload, idempotencyKey);
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    assert.equal(booked.body.data.status, 'pending');
    assert.equal(booked.body.data.deposit_payment_state, 'awaiting_payment');
    assert.equal(booked.body.data.deposit_amount_egp, 25);
    assert.equal(booked.body.data.payment_method_account, `clinic-${RUN_TAG}@example.test`);
    assert.ok(Date.parse(booked.body.data.deposit_due_at) > Date.now());
    assert.ok(Date.parse(booked.body.data.deposit_due_at) <= Date.now() + 3_660_000);

    const replay = await bookViaApi(payload, idempotencyKey);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.data.booking_reference, booked.body.data.booking_reference);
    assert.equal(replay.body.data.replayed, true);
    const appointment = await trackCreatedRows(booked.body.data.booking_reference);
    const stored = await service.from('appointments').select('status, deposit_payment_state, deposit_amount_egp, deposit_due_at, payment_method_account_snapshot')
      .eq('id', appointment.id).single();
    assert.ifError(stored.error);
    assert.equal(stored.data.status, 'pending');
    assert.equal(stored.data.deposit_payment_state, 'awaiting_payment');
    assert.equal(Number(stored.data.deposit_amount_egp), 25);
    assert.equal(stored.data.payment_method_account_snapshot, `clinic-${RUN_TAG}@example.test`);
    const item = await service.from('appointment_services').select('deposit_percentage_snapshot, deposit_amount_egp')
      .eq('appointment_id', appointment.id).eq('service', SERVICE).single();
    assert.ifError(item.error);
    assert.equal(Number(item.data.deposit_percentage_snapshot), 50);
    assert.equal(Number(item.data.deposit_amount_egp), 25);

    const bookedLocalDay = cairoDateOf(freeSlot.start);
    const sameSlot = await availabilityWithPatience(
      `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${bookedLocalDay}&to=${bookedLocalDay}`,
    );
    assert.equal(sameSlot.status, 200);
    assert.equal(sameSlot.body.data.days.flatMap((day) => day.slots ?? []).some((slot) => slot.start === freeSlot.start), false,
      'pending deposit booking reserves capacity');

    await t.test('self-service cancellation remains available inside the ordinary 3-hour cutoff', async (cutoffTest) => {
      const today = cairoToday();
      const nearAvailability = await availabilityWithPatience(
        `/availability?doctor=${DOCTOR}&services=${SERVICE}&from=${today}&to=${today}`,
      );
      assert.equal(nearAvailability.status, 200, JSON.stringify(nearAvailability.body));
      const nearSlot = nearAvailability.body.data.days.flatMap((day) => day.slots ?? [])
        .find((slot) => Date.parse(slot.start) > Date.now() + 2 * 60 * 60 * 1000
          && Date.parse(slot.start) < Date.now() + 3 * 60 * 60 * 1000);
      if (!nearSlot) {
        cutoffTest.skip('No currently available Cairo slot falls inside the 2–3 hour cancellation window.');
        return;
      }

      const nearCutoff = await service.from('appointments').update({ starts_at: nearSlot.start })
        .eq('id', appointment.id);
      assert.ifError(nearCutoff.error);
      const rawToken = await mintLinkToken(appointment.id);
      const cancelled = await apiCall('/appointments/cancel', { body: { token: rawToken } });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      const afterCancel = await service.from('appointments').select('status, deposit_payment_state').eq('id', appointment.id).single();
      assert.ifError(afterCancel.error);
      assert.equal(afterCancel.data.status, 'cancelled');
      assert.equal(afterCancel.data.deposit_payment_state, 'cancelled');
    });
  });

  test('verification IP budget: the scoped 20/minute bucket answers 429 with Retry-After', async () => {
    // Shape-valid unknown references: cheap, store nothing, and identical
    // until the scoped per-client window closes. This block runs last among
    // the verification tests because it exhausts that scope's budget.
    let refused = null;
    for (let i = 0; i < 30 && !refused; i++) {
      const res = await apiCall('/appointments/verification/request', {
        body: { booking_reference: `Z${'2'.repeat(7)}`.slice(0, 8) },
      });
      if (res.status === 429) refused = res;
      else assert.equal(res.status, 200, `unexpected status ${res.status} at ${i}: ${JSON.stringify(res.body)}`);
    }
    assert.ok(refused, 'the scoped verification counter must eventually refuse');
    assert.deepEqual(refused.body, { ok: false, code: 'too_many_requests' });
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  });

  test('rate limiting: POST routes answer 429 through the bounded counters', async () => {
    // Drive real requests until the per-client window closes — bounded loop,
    // the counters clamp at 240 hits. Every accepted-but-unauthorized lookup
    // honest-answers 404 (the RPC resolves a 64-char token to not_found);
    // the 429 refusal must eventually arrive.
    let refused = null;
    for (let i = 0; i < 80 && !refused; i++) {
      const res = await apiCall('/appointments/lookup', { body: { token: 'x'.repeat(64) } });
      if (res.status === 429) refused = res;
      else {
        assert.equal(res.status, 404, `unexpected status ${res.status} at ${i}`);
        assert.equal(res.body.code, 'not_found');
      }
    }
    assert.ok(refused, 'the per-client counter must eventually refuse');
    assert.deepEqual(refused.body, { ok: false, code: 'too_many_requests' });
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  });
});

// Honest environment reporting: an unconfigured/remote setup fails loud once
// at the end — a skip is never reported as a pass.
if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass)', () => {
    const reason = !URL || !SERVICE_KEY || !ANON_KEY
      ? 'SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / SUPABASE_TEST_ANON_KEY are not set'
      : `SUPABASE_TEST_URL '${URL}' is not loopback; a hosted project must never be driven`;
    throw new Error(`Integration environment unavailable: ${reason}.`);
  });
}
