// Staff patient API boundary tests: all backend effects are injected and the
// caller JWT, never a service-role credential, must reach each RPC.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import('../../supabase/functions/staff-patient-api/handler.js');
const ENV = { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'anon-test-key' };
const JWT = `eyJ${'a'.repeat(70)}.eyJ${'b'.repeat(70)}.${'c'.repeat(40)}`;
const BASE = 'https://edge.invalid/staff-patient-api/v1/staff/patients';
const record = { id: 'a4ea0d63-208f-40a8-9e75-1611f659c5ae', patient_code: 'PABC123', full_name: 'Sara Example', phone: '0123456789', email: 'sara@example.com', date_of_birth: null, gender: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', notes: 'must never leak', medical_history: 'must never leak' };

function setup(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const payload = await respond(calls.at(-1));
    return new Response(JSON.stringify(payload.body), { status: payload.status ?? 200 });
  };
  return { handler: makeHandler({ env: ENV, fetchImpl }), calls };
}

test('requires a bearer token before any patient data operation', async () => {
  const { handler } = setup(() => assert.fail('must not call backend'));
  const response = await handler(new Request(`${BASE}?query=sa`));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { code: 'unauthorized' } });
});

test('staff search uses caller JWT, bounded pagination, and allowlisted fields', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, items: [record], total: 1, limit: 10, offset: 20 } }));
  const response = await handler(new Request(`${BASE}?query=ABC&limit=10&offset=20`, { headers: { authorization: `Bearer ${JWT}` } }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0].body, { p_query: 'ABC', p_limit: 10, p_offset: 20 });
  assert.equal(calls[0].headers.apikey, ENV.SUPABASE_ANON_KEY);
  assert.equal(calls[0].headers.authorization, `Bearer ${JWT}`);
  assert.equal(Object.hasOwn(calls[0].headers, 'service-role-key'), false);
  const result = await response.json();
  assert.equal(result.data.items[0].patient_code, 'PABC123');
  assert.equal(Object.hasOwn(result.data.items[0], 'notes'), false);
  assert.equal(Object.hasOwn(result.data.items[0], 'medical_history'), false);
});

test('SQL-injection-shaped patient search remains one bound RPC parameter', async () => {
  const query = "x') OR 1=1; DROP TABLE patient_records; --";
  const { handler, calls } = setup(() => ({ body: { ok: true, items: [], total: 0, limit: 20, offset: 0 } }));
  const response = await handler(new Request(`${BASE}?query=${encodeURIComponent(query)}`, { headers: { authorization: `Bearer ${JWT}` } }));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${ENV.SUPABASE_URL}/rest/v1/rpc/staff_search_patient_records`);
  assert.deepEqual(calls[0].body, { p_query: query, p_limit: 20, p_offset: 0 });
});

test('non-staff role is denied by the database RPC and surfaced as 403', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  const response = await handler(new Request(`${BASE}?query=sa`, { headers: { authorization: `Bearer ${JWT}` } }));
  assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
});

test('create rejects unsupported fields and forwards valid fields to staff RPC', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, record } }));
  const rejected = await handler(new Request(BASE, { method: 'POST', headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...{ full_name: 'Sara Example', phone: '0123456789' }, is_admin: true }) }));
  assert.equal(rejected.status, 400);
  assert.equal(calls.length, 0);
  const response = await handler(new Request(BASE, { method: 'POST', headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' }, body: JSON.stringify({ full_name: 'Sara Example', phone: '0123456789', email: 'sara@example.com' }) }));
  assert.equal(response.status, 201);
  assert.equal(calls[0].url.endsWith('/rpc/staff_create_patient_profile'), true);
  assert.deepEqual(calls[0].body, { p_full_name: 'Sara Example', p_phone: '0123456789', p_email: 'sara@example.com', p_date_of_birth: null, p_gender: null });
});

test('patient profile create rejects implausible phone numbers and malformed email before RPC', async () => {
  const { handler, calls } = setup(() => assert.fail('invalid contacts must not reach the patient RPC'));
  const headers = { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' };
  for (const body of [
    { full_name: 'Sara Example', phone: '12345' },
    { full_name: 'Sara Example', phone: '0000000000' },
    { full_name: 'Sara Example', phone: '0123456789', email: 'person@localhost' },
  ]) {
    const response = await handler(new Request(BASE, { method: 'POST', headers, body: JSON.stringify(body) }));
    assert.equal(response.status, 422);
  }
  assert.equal(calls.length, 0);
});

test('create persists optional demographics instead of silently dropping them', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, record: { ...record, date_of_birth: '1990-01-01', gender: 'female' } } }));
  const response = await handler(new Request(BASE, { method: 'POST', headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' }, body: JSON.stringify({ full_name: 'Sara Example', phone: '0123456789', date_of_birth: '1990-01-01', gender: 'female' }) }));
  assert.equal(response.status, 201);
  assert.equal(calls[0].body.p_date_of_birth, '1990-01-01');
  assert.equal(calls[0].body.p_gender, 'female');
});

test('create returns safe matching patient records when contact details already exist', async () => {
  const { handler } = setup(() => ({ body: { ok: false, code: 'duplicate_contact', matches: [record] } }));
  const response = await handler(new Request(BASE, { method: 'POST', headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' }, body: JSON.stringify({ full_name: 'Sara Example', phone: '0123456789' }) }));
  assert.equal(response.status, 409);
  const result = await response.json();
  assert.equal(result.error.code, 'duplicate_contact');
  assert.equal(result.error.matches[0].patient_code, 'PABC123');
  assert.equal(Object.hasOwn(result.error.matches[0], 'notes'), false);
});

test('contact-match lookup is read-only, exact-contact scoped, and supports excluding the edited record', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: true, matches: [record] } }));
  const response = await handler(new Request(`${BASE}/contact-matches?phone=%2B20123456789&email=sara%40example.com&exclude_patient_id=${record.id}`, { headers: { authorization: `Bearer ${JWT}` } }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map((call) => call.url.split('/').at(-1)), ['staff_find_patient_contact_matches']);
  assert.deepEqual(calls[0].body, { p_phone: '+20123456789', p_email: 'sara@example.com', p_exclude_patient_id: record.id });
  const result = await response.json();
  assert.equal(result.data.matches[0].patient_code, record.patient_code);
  assert.equal(Object.hasOwn(result.data.matches[0], 'notes'), false);
});

test('contact-match lookup rejects empty or unknown query parameters before RPC', async () => {
  const { handler, calls } = setup(() => assert.fail('invalid matching query must not call RPC'));
  const headers = { authorization: `Bearer ${JWT}` };
  assert.equal((await handler(new Request(`${BASE}/contact-matches`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}/contact-matches?phone=0123456789&extra=1`, { headers }))).status, 400);
  assert.equal(calls.length, 0);
});

test('update surfaces fresh duplicate matches from the atomic profile update RPC', async () => {
  const { handler, calls } = setup(({ url }) => url.endsWith('/rpc/staff_get_patient_record')
    ? { body: { ok: true, patient: record } }
    : { body: { ok: false, code: 'duplicate_contact', matches: [{ ...record, id: 'b4ea0d63-208f-40a8-9e75-1611f659c5ae' }] } });
  const response = await handler(new Request(`${BASE}/${record.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '+201122233344' }),
  }));
  assert.equal(response.status, 409);
  const result = await response.json();
  assert.equal(result.error.code, 'duplicate_contact');
  assert.equal(result.error.matches[0].patient_code, record.patient_code);
  assert.equal(calls[1].url.endsWith('/rpc/update_patient_profile'), true);
});

test('patient read and update use staff-only RPCs and a strict profile allowlist', async () => {
  const { handler, calls } = setup(({ url }) => url.endsWith('/rpc/staff_get_patient_record')
    ? { body: { ok: true, patient: record } }
    : { body: { ok: true } });
  const id = record.id;
  const read = await handler(new Request(`${BASE}/${id}`, { headers: { authorization: `Bearer ${JWT}` } }));
  assert.equal(read.status, 200);
  const update = await handler(new Request(`${BASE}/${id}`, { method: 'PATCH', headers: { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' }, body: JSON.stringify({ full_name: 'Sara Changed' }) }));
  assert.equal(update.status, 200);
  assert.deepEqual(calls.map((call) => call.url.split('/').at(-1)), [
    'staff_get_patient_record', 'staff_get_patient_record', 'update_patient_profile', 'staff_get_patient_record',
  ]);
  assert.equal(calls[2].body.p_full_name, 'Sara Changed');
  assert.equal(calls.every((call) => call.headers.authorization === `Bearer ${JWT}`), true);
});

test('rejects invalid pagination, unknown search params, and malformed record ids', async () => {
  const { handler, calls } = setup(() => assert.fail('invalid request must not hit database'));
  const headers = { authorization: `Bearer ${JWT}` };
  assert.equal((await handler(new Request(`${BASE}?query=ab&limit=51`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}?query=ab&extra=1`, { headers }))).status, 400);
  assert.equal((await handler(new Request(`${BASE}/not-a-uuid`, { headers }))).status, 404);
  assert.equal(calls.length, 0);
});

test('mutation bodies require JSON and are capped even without Content-Length', async () => {
  const { handler, calls } = setup(() => assert.fail('invalid body must not call database'));
  const headers = { authorization: `Bearer ${JWT}` };
  const wrongType = await handler(new Request(BASE, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(wrongType.status, 415);
  const oversized = await handler(new Request(BASE, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ full_name: 'A'.repeat(9000), phone: '0123456789' }) }));
  assert.equal(oversized.status, 413);
  assert.equal(calls.length, 0);
});

test('anonymous callers are denied on every route before reaching PostgREST', async () => {
  const { handler, calls } = setup(() => assert.fail('anonymous request must not call backend'));
  const requests = [
    new Request(`${BASE}?query=sa`),
    new Request(`${BASE}/contact-matches?phone=0123456789`),
    new Request(BASE, { method: 'POST', body: '{}' }),
    new Request(`${BASE}/${record.id}`),
    new Request(`${BASE}/${record.id}`, { method: 'PATCH', body: '{}' }),
  ];
  for (const request of requests) assert.equal((await handler(request)).status, 401);
  assert.equal(calls.length, 0);
});

test('non-staff users are denied on create, read, and update operations', async () => {
  const { handler, calls } = setup(() => ({ body: { ok: false, code: 'forbidden' } }));
  const headers = { authorization: `Bearer ${JWT}`, 'content-type': 'application/json' };
  const requests = [
    new Request(`${BASE}/contact-matches?phone=0123456789`, { headers }),
    new Request(BASE, { method: 'POST', headers, body: JSON.stringify({ full_name: 'Sara Example', phone: '0123456789' }) }),
    new Request(`${BASE}/${record.id}`, { headers }),
    new Request(`${BASE}/${record.id}`, { method: 'PATCH', headers, body: JSON.stringify({ full_name: 'Sara Changed' }) }),
  ];
  for (const request of requests) assert.equal((await handler(request)).status, 403);
  assert.equal(calls.length, 4); // PATCH stops after its staff-only read guard rejects.
});
