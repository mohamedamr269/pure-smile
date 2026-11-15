import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../../supabase/functions/staff-agent-api/handler.js';

const ENV = {
  SUPABASE_URL: 'https://clinic.test',
  SUPABASE_ANON_KEY: 'anon-key-for-tests',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-must-never-leak',
  ADMIN_API_AUDIENCE: 'admin-audience-secret-must-never-leak',
  ELEVENLABS_API_KEY: 'elevenlabs-secret-for-tests',
  ELEVENLABS_STAFF_AGENT_ID: 'agent_test123',
};

const request = (token) => new Request('https://edge.test/v1/staff/agent/session', {
  method: 'POST',
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

function testFetchFor(role, active = true) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/auth/v1/user')) {
      if (init.headers.authorization === 'Bearer invalid-user-token-123456789') {
        return Response.json({ message: 'invalid token' }, { status: 401 });
      }
      return Response.json({ id: '00000000-0000-4000-8000-000000000001' });
    }
    if (String(url).includes('/rest/v1/staff_members?')) {
      return Response.json(active ? [{ role, is_active: true }] : []);
    }
    if (String(url).startsWith('https://api.elevenlabs.io/')) {
      return Response.json({ token: 'short-lived-conversation-token', conversation_id: 'conv_test' });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  return { fetchImpl, calls };
}

test('requires an authenticated Supabase user before issuing an ElevenLabs token', async () => {
  const { fetchImpl, calls } = testFetchFor('receptionist');
  const handler = makeHandler({ env: ENV, fetchImpl });
  const response = await handler(request());
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { code: 'unauthorized' } });
  assert.equal(calls.length, 0);
});

test('fails closed when the private agent is not configured', async () => {
  const { fetchImpl } = testFetchFor('administrator');
  const handler = makeHandler({ env: { ...ENV, ELEVENLABS_STAFF_AGENT_ID: '' }, fetchImpl });
  const response = await handler(request('staff-user-token-12345678901234567890'));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'copilot_unavailable' } });
});

for (const role of ['receptionist', 'administrator']) {
  test(`issues a short-lived copilot session to an active ${role}`, async () => {
    const { fetchImpl, calls } = testFetchFor(role);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await handler(request('staff-user-token-12345678901234567890'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, {
      data: { conversation_token: 'short-lived-conversation-token', role },
    });

    const authRequest = calls.find(({ url }) => url.endsWith('/auth/v1/user'));
    const staffRequest = calls.find(({ url }) => url.includes('/rest/v1/staff_members?'));
    const elevenRequest = calls.find(({ url }) => url.startsWith('https://api.elevenlabs.io/'));
    assert.equal(authRequest.init.headers.apikey, ENV.SUPABASE_ANON_KEY);
    assert.equal(staffRequest.init.headers.authorization, 'Bearer staff-user-token-12345678901234567890');
    assert.equal(elevenRequest.init.headers['xi-api-key'], ENV.ELEVENLABS_API_KEY);
    assert.equal(JSON.stringify(body).includes(ENV.ELEVENLABS_API_KEY), false);
    assert.equal(JSON.stringify(body).includes(ENV.SUPABASE_SERVICE_ROLE_KEY), false);
    assert.equal(JSON.stringify(body).includes(ENV.ADMIN_API_AUDIENCE), false);
    assert.equal(new URL(elevenRequest.url).searchParams.get('participant_name'), 'staff-00000000-0000-4000-8000-000000000001');
  });
}

test('rejects valid non-staff and inactive staff without contacting ElevenLabs', async () => {
  for (const fixture of [{ role: null, active: false }, { role: 'receptionist', active: false }]) {
    const { fetchImpl, calls } = testFetchFor(fixture.role, fixture.active);
    const handler = makeHandler({ env: ENV, fetchImpl });
    const response = await handler(request('staff-user-token-12345678901234567890'));
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: { code: 'forbidden' } });
    assert.equal(calls.some(({ url }) => url.startsWith('https://api.elevenlabs.io/')), false);
  }
});

test('maps invalid Supabase access tokens to unauthorized', async () => {
  const { fetchImpl } = testFetchFor('receptionist');
  const handler = makeHandler({ env: ENV, fetchImpl });
  const response = await handler(request('invalid-user-token-123456789'));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { code: 'unauthorized' } });
});
