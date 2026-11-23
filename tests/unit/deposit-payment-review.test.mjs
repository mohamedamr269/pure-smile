import test from 'node:test';
import assert from 'node:assert/strict';

const { makeHandler } = await import('../../supabase/functions/deposit-payment-review/handler.js');
import { readFileSync } from 'node:fs';

const ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  DEPOSIT_PAYMENT_REVIEW_SECRET: 'test-deposit-review-secret-0123456789abcdef',
};
const PAYMENT_CYCLE_ID = '11111111-1111-4111-8111-111111111111';

const request = (body, headers = {}) => new Request('https://edge.test/deposit-payment-review', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('deposit payment review rejects missing or wrong secret before calling Supabase', async () => {
  let calls = 0;
  const handler = makeHandler({ env: ENV, fetchImpl: async () => { calls += 1; } });

  for (const headers of [{}, { 'x-deposit-review-secret': 'wrong' }]) {
    const response = await handler(request({ booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: '+201000000000' }, headers));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, code: 'unauthorized' });
  }
  assert.equal(calls, 0);
});

test('deposit payment review forwards only the allowlisted decision through the service-role RPC', async () => {
  const calls = [];
  const handler = makeHandler({
    env: ENV,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
    return Response.json({ ok: true, code: null, outcome: 'approved', replayed: false, booking_reference: 'ABCD2345', deposit_payment_cycle_id: PAYMENT_CYCLE_ID });
    },
  });
  const response = await handler(request(
    { booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: '+201000000000', deposit_payment_cycle_id: PAYMENT_CYCLE_ID },
    { 'x-deposit-review-secret': ENV.DEPOSIT_PAYMENT_REVIEW_SECRET },
  ));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, code: null, outcome: 'approved', replayed: false, booking_reference: 'ABCD2345', deposit_payment_cycle_id: PAYMENT_CYCLE_ID });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${ENV.SUPABASE_URL}/rest/v1/rpc/review_appointment_deposit`);
  assert.equal(calls[0].init.headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    p_booking_reference: 'ABCD2345',
    p_decision: 'approved',
    p_channel: 'n8n',
    p_actor_identity: '+201000000000',
    p_deposit_payment_cycle_id: PAYMENT_CYCLE_ID,
  });
});

test('deposit payment review rejects unknown fields, malformed references, and invalid decisions', async () => {
  let calls = 0;
  const handler = makeHandler({ env: ENV, fetchImpl: async () => { calls += 1; } });
  const headers = { 'x-deposit-review-secret': ENV.DEPOSIT_PAYMENT_REVIEW_SECRET };
  const invalid = [
    [{ booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: 'staff', admin: true }, 'unknown_field'],
    [{ booking_reference: 'bad', decision: 'approved', reviewer_identity: 'staff' }, 'invalid_booking_reference'],
    [{ booking_reference: 'ABCD2345', decision: 'pending', reviewer_identity: 'staff' }, 'invalid_decision'],
    [{ booking_reference: 'ABCD2345', decision: 'rejected', reviewer_identity: '  ', deposit_payment_cycle_id: PAYMENT_CYCLE_ID }, 'invalid_reviewer_identity'],
    [{ booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: 'staff' }, 'payment_cycle_required'],
    [{ booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: 'staff', deposit_payment_cycle_id: 'bad' }, 'payment_cycle_required'],
  ];
  for (const [body, code] of invalid) {
    const response = await handler(request(body, headers));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, code });
  }
  assert.equal(calls, 0);
});

test('deposit payment review returns safe conflict and unavailable outcomes from the database', async () => {
  let verdict = { ok: false, code: 'conflicting_decision', outcome: 'conflict' };
  const handler = makeHandler({ env: ENV, fetchImpl: async () => Response.json(verdict) });
  const req = request(
    { booking_reference: 'ABCD2345', decision: 'rejected', reviewer_identity: 'pay-staff-1', deposit_payment_cycle_id: PAYMENT_CYCLE_ID },
    { 'x-deposit-review-secret': ENV.DEPOSIT_PAYMENT_REVIEW_SECRET },
  );

  let response = await handler(req);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, code: 'conflicting_decision', outcome: 'conflict' });

  verdict = { ok: false, code: 'not_found' };
  response = await handler(request(
    { booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: 'pay-staff-1', deposit_payment_cycle_id: PAYMENT_CYCLE_ID },
    { 'x-deposit-review-secret': ENV.DEPOSIT_PAYMENT_REVIEW_SECRET },
  ));
  assert.equal(response.status, 404);
});

test('deposit payment review refuses a missing backend secret and reports upstream failures safely', async () => {
  const unconfigured = makeHandler({ env: { ...ENV, DEPOSIT_PAYMENT_REVIEW_SECRET: '' } });
  let response = await unconfigured(request({}));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, code: 'backend_not_configured' });

  const unavailable = makeHandler({ env: ENV, fetchImpl: async () => { throw new Error('private upstream details'); } });
  response = await unavailable(request(
    { booking_reference: 'ABCD2345', decision: 'approved', reviewer_identity: 'pay-staff-1', deposit_payment_cycle_id: PAYMENT_CYCLE_ID },
    { 'x-deposit-review-secret': ENV.DEPOSIT_PAYMENT_REVIEW_SECRET },
  ));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, code: 'unavailable' });
});

test('Vercel gateway exposes the payment-review callback only to its dedicated Edge Function', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  const exact = config.rewrites.find((rule) => rule.source === '/api/v1/deposit-payment-review');
  assert.equal(exact.destination, 'https://ctjexgtwgmubkhxvjuow.supabase.co/functions/v1/deposit-payment-review');
  assert.equal(config.rewrites.some((rule) => rule.source === '/api/v1/deposit-payment-review/:path*'), false);
});
