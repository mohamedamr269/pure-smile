// Staff appointment API boundary unit tests (issue #67):
// All backend RPC effects are injected; caller JWT is forwarded with the anon
// key, never a service-role credential. Validates bounded roster queries,
// staff writes (create, reschedule, cancel, status update), collision handling,
// and role denials.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import('../../supabase/functions/staff-appointment-api/handler.js');
const ENV = { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'anon-test-key' };
const JWT = `eyJ${'a'.repeat(70)}.eyJ${'b'.repeat(70)}.${'c'.repeat(40)}`;
const BASE = 'https://edge.invalid/staff-appointment-api/v1/staff/appointments';

const appointmentRecord = {
  id: '3b09dc79-99f3-4e89-a590-b97cbb139580',
  booking_reference: '7KQ2XH3M',
  patient_code: 'PABC123',
  patient_record_id: 'a4ea0d63-208f-40a8-9e75-1611f659c5ae',
  doctor: 'dr-mariam-ahmed',
  doctor_l10n: { ar: 'د. مريم أحمد', en: 'Dr. Mariam Ahmed' },
  service: 'teeth-cleaning',
  service_l10n: { ar: 'تنظيف الأسنان', en: 'Teeth Cleaning' },
  services: [
    {
      service: 'teeth-cleaning',
      service_l10n: { ar: 'تنظيف الأسنان', en: 'Teeth Cleaning' },
      duration_minutes: 30,
      buffer_minutes: 15,
      price_egp: 350,
    },
  ],
  status: 'confirmed',
  full_name: 'Sara Example',
  phone: '0123456789',
  email: 'sara@example.com',
  notes: 'First visit',
  appointment_date: '2026-11-05',
  appointment_time: '10:00 AM',
  starts_at: '2026-11-05T08:00:00Z',
  ends_at: '2026-11-05T08:45:00Z',
  duration_minutes: 30,
  buffer_minutes: 15,
  total_price_egp: 350, // Issue #86: saved booking-time snapshot crosses the boundary.
  needs_reconciliation: false,
  created_at: '2026-11-03T10:00:00Z',
  internal_secret: 'must never cross boundary',
};

function setup(respond, { waitUntil } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const payload = await respond(calls.at(-1));
    return new Response(JSON.stringify(payload.body), { status: payload.status ?? 200 });
  };
  return { handler: makeHandler({ env: ENV, fetchImpl, waitUntil }), calls };
}

test('requires a bearer token before any staff appointment operation', async () => {
  const { handler } = setup(() => assert.fail('must not call backend without token'));
  const response = await handler(new Request(`${BASE}?date_from=2026-11-05`));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { code: 'unauthorized' } });
});

test('denies non-staff callers by forwarding JWT to is_staff RPC check (surfaced as 403)', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  const response = await handler(new Request(BASE, {
    headers: { authorization: `Bearer ${JWT}` },
  }));
  assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, `Bearer ${JWT}`);
  assert.equal(calls[0].headers.apikey, ENV.SUPABASE_ANON_KEY);
  assert.equal(Object.hasOwn(calls[0].headers, 'service-role-key'), false);
});

test('staff appointment roster query forwards bounded parameters and strips internal fields', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, rows: [appointmentRecord], total: 1 },
  }));
  const response = await handler(new Request(
    `${BASE}?date_from=2026-11-05&date_to=2026-11-06&doctor=dr-mariam-ahmed&status=confirmed&query=Sara&sort=oldest&limit=15&offset=30`,
    { headers: { authorization: `Bearer ${JWT}` } },
  ));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.endsWith('/rpc/staff_appointment_roster'), true);
  assert.deepEqual(calls[0].body, {
    p_date_from: '2026-11-05',
    p_date_to: '2026-11-06',
    p_doctor: 'dr-mariam-ahmed',
    p_status: 'confirmed',
    p_query: 'Sara',
    p_sort: 'oldest',
    p_limit: 15,
    p_offset: 30,
    p_all_dates: false,
  });
  const result = await response.json();
  assert.equal(result.data.items.length, 1);
  assert.equal(result.data.items[0].booking_reference, '7KQ2XH3M');
  assert.equal(result.data.items[0].patient_code, 'PABC123');
  // Issue #86: saved amounts (service snapshots + visit total) pass through;
  // the fixture's legacy single-service fallback stays explicitly null.
  assert.equal(result.data.items[0].total_price_egp, 350);
  assert.equal(result.data.items[0].services[0].price_egp, 350);
  assert.equal(result.data.total, 1);
  assert.equal(result.data.limit, 15);
  assert.equal(result.data.offset, 30);
  assert.equal(Object.hasOwn(result.data.items[0], 'internal_secret'), false);
});

test('roster query rejects invalid dates, status, pagination, and unknown params', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend'));
  const headers = { authorization: `Bearer ${JWT}` };

  assert.equal((await handler(new Request(`${BASE}?date_from=not-a-date`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?status=invalid_status`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?limit=101`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?offset=-1`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?sort=random`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?unexpected_param=1`, { headers }))).status, 400);
  assert.equal(calls.length, 0);
});

test('create appointment validates patient record UUID, services, and doctor', async () => {
  const scheduled = [];
  const { handler, calls } = setup(() => ({
    body: { ok: true, id: appointmentRecord.id, booking_reference: '7KQ2XH3M' },
  }), { waitUntil: (promise) => scheduled.push(promise) });
  const body = {
    patient_id: appointmentRecord.patient_record_id,
    doctor: 'dr-mariam-ahmed',
    services: ['teeth-cleaning'],
    start: '2026-11-05T08:00:00Z',
  };
  const response = await handler(new Request(BASE, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  assert.equal(response.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/staff_create_appointment'), true);
  assert.deepEqual(calls[0].body, {
    p_doctor: 'dr-mariam-ahmed',
    p_services: ['teeth-cleaning'],
    p_start: '2026-11-05T08:00:00Z',
    p_patient_record_id: appointmentRecord.patient_record_id,
    p_full_name: null,
    p_phone: null,
    p_email: null,
  });
  const result = await response.json();
  assert.equal(result.data.appointment.id, appointmentRecord.id);
  assert.equal(result.data.appointment.booking_reference, '7KQ2XH3M');
  assert.equal(scheduled.length, 1, 'new reception bookings schedule the best-effort webhook after commit');
  await Promise.all(scheduled);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.endsWith('/functions/v1/appointment-webhook'));
  assert.equal(calls[1].headers.authorization, `Bearer ${JWT}`);
  assert.equal(calls[1].headers.apikey, ENV.SUPABASE_ANON_KEY);
  assert.deepEqual(calls[1].body, { appointmentId: appointmentRecord.id });
});

test('copilot appointment creation forwards the accepted quote and idempotency key to the atomic RPC', async () => {
  const { handler, calls } = setup(() => ({
    body: { ok: true, id: appointmentRecord.id, booking_reference: '7KQ2XH3M', total_price_egp: 350 },
  }));
  const key = 'copilot-draft-appointment-0123456789';
  const response = await handler(new Request(BASE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${JWT}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify({
      patient_id: appointmentRecord.patient_record_id,
      doctor: 'dr-mariam-ahmed',
      services: ['teeth-cleaning'],
      start: '2026-11-05T08:00:00Z',
      quote_confirmed: true,
      expected_total_price_egp: 350,
    }),
  }));
  assert.equal(response.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/staff_create_appointment_with_quote'), true);
  assert.deepEqual(calls[0].body, {
    p_idempotency_key: key,
    p_doctor: 'dr-mariam-ahmed',
    p_services: ['teeth-cleaning'],
    p_start: '2026-11-05T08:00:00Z',
    p_patient_record_id: appointmentRecord.patient_record_id,
    p_expected_total_price_egp: 350,
    p_quote_confirmed: true,
  });
});

test('copilot price changes return a fresh quote without dispatching a booking webhook', async () => {
  const { handler, calls } = setup(() => ({
    body: {
      ok: false,
      code: 'price_changed',
      quote: { ok: true, total_price_egp: 400, items: [{ service: 'teeth-cleaning', price_egp: 400 }] },
    },
  }));
  const scheduled = [];
  const withScheduler = makeHandler({
    env: ENV,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return Response.json({ ok: false, code: 'price_changed', quote: { ok: true, total_price_egp: 400, items: [{ service: 'teeth-cleaning', price_egp: 400 }] } });
    },
    waitUntil: (promise) => scheduled.push(promise),
  });
  const response = await withScheduler(new Request(BASE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${JWT}`,
      'content-type': 'application/json',
      'idempotency-key': 'copilot-draft-price-change-0123456789',
    },
    body: JSON.stringify({
      patient_id: appointmentRecord.patient_record_id,
      doctor: 'dr-mariam-ahmed', services: ['teeth-cleaning'], start: '2026-11-05T08:00:00Z',
      quote_confirmed: true, expected_total_price_egp: 350,
    }),
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: { code: 'price_changed', quote: { ok: true, total_price_egp: 400, items: [{ service: 'teeth-cleaning', price_egp: 400 }] } },
  });
  assert.equal(scheduled.length, 0);
  assert.equal(calls.length, 1);
});

test('an idempotent staff-copilot retry replays the appointment without sending the booking webhook twice', async () => {
  const scheduled = [];
  const { handler, calls } = setup(() => ({
    body: { ok: true, id: appointmentRecord.id, booking_reference: '7KQ2XH3M', total_price_egp: 350, replayed: true },
  }), { waitUntil: (promise) => scheduled.push(promise) });
  const response = await handler(new Request(BASE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${JWT}`,
      'content-type': 'application/json',
      'idempotency-key': 'copilot-draft-replayed-0123456789',
    },
    body: JSON.stringify({
      patient_id: appointmentRecord.patient_record_id,
      doctor: 'dr-mariam-ahmed', services: ['teeth-cleaning'], start: '2026-11-05T08:00:00Z',
      quote_confirmed: true, expected_total_price_egp: 350,
    }),
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    data: {
      appointment: { id: appointmentRecord.id, booking_reference: '7KQ2XH3M', total_price_egp: 350 },
      replayed: true,
    },
  });
  assert.equal(scheduled.length, 0);
  assert.equal(calls.length, 1, 'only the appointment RPC is called; webhook is not duplicated');
});

test('quote-confirmed copilot creation requires a valid idempotency key and paired quote fields', async () => {
  const { handler, calls } = setup(() => assert.fail('invalid copilot request must stop before the backend'));
  const request = (header, extra = {}) => handler(new Request(BASE, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json', ...(header ? { 'idempotency-key': header } : {}) },
    body: JSON.stringify({
      patient_id: appointmentRecord.patient_record_id,
      doctor: 'dr-mariam-ahmed', services: ['teeth-cleaning'], start: '2026-11-05T08:00:00Z',
      quote_confirmed: true, expected_total_price_egp: 350, ...extra,
    }),
  }));
  assert.equal((await request(null)).status, 400);
  assert.equal((await request('short')).status, 400);
  assert.equal((await request('copilot-draft-valid-key-0123456789', { quote_confirmed: false })).status, 400);
  assert.equal(calls.length, 0);
});

test('create appointment surfaces conflict codes and validation refusals', async () => {
  const { handler, calls } = setup(({ body }) => {
    if (body.p_doctor === 'doctor-conflict') return { body: { ok: false, code: 'conflict' } };
    if (body.p_doctor === 'doctor-closed') return { body: { ok: false, code: 'closed' } };
    if (body.p_doctor === 'doctor-too-soon') return { body: { ok: false, code: 'too_soon' } };
    if (body.p_doctor === 'patient-missing') return { body: { ok: false, code: 'patient_not_found' } };
    return { body: { ok: true, id: appointmentRecord.id, booking_reference: '7KQ2XH3M' } };
  });

  const send = (doctor) => handler(new Request(BASE, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      patient_id: appointmentRecord.patient_record_id,
      doctor,
      services: ['teeth-cleaning'],
      start: '2026-11-05T08:00:00Z',
    }),
  }));

  const conflictRes = await send('doctor-conflict');
  assert.equal(conflictRes.status, 409);
  assert.deepEqual(await conflictRes.json(), { error: { code: 'conflict' } });

  const closedRes = await send('doctor-closed');
  assert.equal(closedRes.status, 422);
  assert.deepEqual(await closedRes.json(), { error: { code: 'closed' } });

  const tooSoonRes = await send('doctor-too-soon');
  assert.equal(tooSoonRes.status, 422);

  const missingPatientRes = await send('patient-missing');
  assert.equal(missingPatientRes.status, 404);
  assert.deepEqual(await missingPatientRes.json(), { error: { code: 'patient_not_found' } });
});

test('reschedule atomically calls staff_reschedule and handles collisions', async () => {
  const { handler, calls } = setup(({ body }) => {
    if (body.p_start.startsWith('2026-11-05T09')) {
      return { body: { ok: false, code: 'conflict' } };
    }
    return { body: { ok: true, code: null } };
  });

  const id = appointmentRecord.id;
  // Successful reschedule
  const okRes = await handler(new Request(`${BASE}/${id}/reschedule`, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({ start: '2026-11-05T08:00:00Z' }),
  }));
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), {
    data: { appointment: { id, starts_at: '2026-11-05T08:00:00Z' }, rescheduled: true },
  });
  assert.equal(calls[0].url.endsWith('/rpc/staff_reschedule'), true);
  assert.deepEqual(calls[0].body, { p_id: id, p_start: '2026-11-05T08:00:00Z' });

  // Collision/conflict
  const conflictRes = await handler(new Request(`${BASE}/${id}/reschedule`, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({ start: '2026-11-05T09:00:00Z' }),
  }));
  assert.equal(conflictRes.status, 409);
  assert.deepEqual(await conflictRes.json(), { error: { code: 'conflict' } });
});

test('cancel calls staff_cancel_appointment and returns cancelled true', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, code: null } }));
  const id = appointmentRecord.id;
  const response = await handler(new Request(`${BASE}/${id}/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${JWT}` },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { data: { cancelled: true } });
  assert.equal(calls[0].url.endsWith('/rpc/staff_cancel_appointment'), true);
  assert.deepEqual(calls[0].body, { p_id: id });
});

test('status update validates allowed statuses and handles invalid transitions', async () => {
  const { handler, calls } = setup(({ body }) => {
    if (body.p_status === 'invalid_transition') {
      return { body: { ok: false, code: 'invalid_status' } };
    }
    return { body: { ok: true, code: null } };
  });

  const id = appointmentRecord.id;

  // Rejects unallowed statuses before hitting database
  const badBodyRes = await handler(new Request(`${BASE}/${id}/status`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress' }),
  }));
  assert.equal(badBodyRes.status, 422);
  assert.equal(calls.length, 0);

  // Successfully sets status to completed
  const completedRes = await handler(new Request(`${BASE}/${id}/status`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'completed' }),
  }));
  assert.equal(completedRes.status, 200);
  assert.deepEqual(await completedRes.json(), {
    data: { appointment: { id, status: 'completed' } },
  });
  assert.equal(calls[0].url.endsWith('/rpc/staff_update_appointment_status'), true);
  assert.deepEqual(calls[0].body, { p_id: id, p_status: 'completed' });
});

test('single appointment read route is not exposed outside the roster/action endpoints', async () => {
  const { handler, calls } = setup(() => assert.fail('must reject before backend'));
  const response = await handler(new Request(`${BASE}/${appointmentRecord.id}`, {
    headers: { authorization: `Bearer ${JWT}` },
  }));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: { code: 'not_found' } });
  assert.equal(calls.length, 0);
});

test('payload size cap and content type enforcement on mutation requests', async () => {
  const { handler, calls } = setup(() => assert.fail('must not call backend'));
  const headers = { authorization: `Bearer ${JWT}` };

  // Wrong content-type
  const typeRes = await handler(new Request(BASE, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'text/plain' },
    body: 'hello',
  }));
  assert.equal(typeRes.status, 415);

  // Oversized Content-Length
  const largeRes = await handler(new Request(BASE, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', 'content-length': '9000' },
    body: JSON.stringify({ patient_id: appointmentRecord.patient_record_id }),
  }));
  assert.equal(largeRes.status, 413);
  assert.equal(calls.length, 0);
});

test('unconfigured backend answers 503 before any RPC call', async () => {
  const unconfiguredHandler = makeHandler({ env: {}, fetchImpl: () => assert.fail('must not call') });
  const response = await unconfiguredHandler(new Request(BASE, {
    headers: { authorization: `Bearer ${JWT}` },
  }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'backend_not_configured' } });
});
