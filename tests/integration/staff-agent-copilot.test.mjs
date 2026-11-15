// Authenticated staff copilot boundary against an isolated local Supabase
// stack. ElevenLabs is mocked; auth, active-role lookup, and patient search
// run against real local Auth/PostgREST/RPC policies.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { makeHandler as makeAgentHandler } from '../../supabase/functions/staff-agent-api/handler.js';
import { makeHandler as makePatientHandler } from '../../supabase/functions/staff-patient-api/handler.js';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const host = (() => { try { return new globalThis.URL(URL ?? 'about:blank').hostname; } catch { return ''; } })();
const isLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const configured = Boolean(URL && SERVICE_KEY && ANON_KEY);
const tested = configured && isLoopback;
const describeLocal = tested ? describe : describe.skip;
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-181';
const RUN_TAG = crypto.randomBytes(5).toString('hex');
const AGENT_KEY = 'test-only-elevenlabs-key';
const AGENT_ID = 'agent_staffCopilotTest181';
const patientHandler = tested ? makePatientHandler({ env: { SUPABASE_URL: URL, SUPABASE_ANON_KEY: ANON_KEY } }) : null;

const mockElevenLabsAndForwardToLocalSupabase = async (input, init) => {
  const requestUrl = String(input);
  if (requestUrl.startsWith('https://api.elevenlabs.io/v1/convai/conversation/token')) {
    assert.equal(init.headers['xi-api-key'], AGENT_KEY);
    const issuedFor = new URL(requestUrl).searchParams.get('participant_name');
    assert.match(issuedFor ?? '', /^staff-[0-9a-f-]{36}$/i, 'session identity is derived from the verified Supabase user');
    return Response.json({ token: `short-lived-${RUN_TAG}-conversation-token`, conversation_id: `conv-${RUN_TAG}` });
  }
  return globalThis.fetch(input, init);
};

const agentHandler = tested ? makeAgentHandler({
  env: {
    SUPABASE_URL: URL,
    SUPABASE_ANON_KEY: ANON_KEY,
    ELEVENLABS_API_KEY: AGENT_KEY,
    ELEVENLABS_STAFF_AGENT_ID: AGENT_ID,
  },
  fetchImpl: mockElevenLabsAndForwardToLocalSupabase,
}) : null;

describeLocal('staff copilot session and patient-search flow on isolated Supabase', () => {
  let service;
  let patientRecordId;
  const users = [];
  let patientCode;
  const syntheticName = `Copilot Synthetic Patient ${RUN_TAG}`;
  const syntheticEmail = `copilot-${RUN_TAG}@clinic-test.local`;

  const provision = async (kind, role, active = true) => {
    const email = `${kind}-${RUN_TAG}@clinic-test.local`;
    const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
    assert.ifError(error);
    const userId = data.user.id;
    users.push(userId);
    if (role) {
      const inserted = await service.from('staff_members').insert({ user_id: userId, display_name: `Copilot ${kind}`, role, is_active: active });
      assert.ifError(inserted.error);
    }
    const client = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const signedIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
    assert.ifError(signedIn.error);
    return { userId, token: signedIn.data.session.access_token, role, client };
  };

  const apiRequest = async (handler, path, token, body) => {
    const response = await handler(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
    return { status: response.status, body: await response.json() };
  };

  before(async () => {
    assert.ok(isLoopback, 'test refuses non-loopback Supabase URLs');
    service = createClient(URL, SERVICE_KEY, { auth: { persistSession: false } });
    const record = await service.from('patient_records').insert({
      full_name: syntheticName,
      phone: `+2011${RUN_TAG.replace(/\D/g, '1').padEnd(8, '1').slice(0, 8)}`,
      email: syntheticEmail,
    }).select('id,patient_code').single();
    assert.ifError(record.error);
    patientRecordId = record.data.id;
    patientCode = record.data.patient_code;
  });

  after(async () => {
    if (service && patientRecordId) {
      const removed = await service.from('patient_records').delete().eq('id', patientRecordId);
      assert.ifError(removed.error);
    }
    for (const userId of users) {
      const removed = await service.auth.admin.deleteUser(userId);
      assert.ifError(removed.error);
    }
    if (service) {
      const residual = await service.from('patient_records').select('id').eq('email', syntheticEmail);
      assert.ifError(residual.error);
      assert.equal(residual.data.length, 0, 'synthetic test patient is cleaned up');
    }
  });

  test('receptionist and administrator receive authenticated sessions and search only contact fields', async () => {
    for (const [kind, role] of [['reception', 'receptionist'], ['admin', 'administrator']]) {
      const staff = await provision(kind, role);
      const session = await apiRequest(agentHandler, '/v1/staff/agent/session', staff.token);
      assert.equal(session.status, 200);
      assert.deepEqual(session.body, { data: { conversation_token: `short-lived-${RUN_TAG}-conversation-token`, role } });

      const searchUrl = new URL('http://localhost/v1/staff/patients');
      searchUrl.searchParams.set('query', patientCode);
      const search = await patientHandler(new Request(searchUrl, {
        method: 'GET', headers: { authorization: `Bearer ${staff.token}` },
      }));
      assert.equal(search.status, 200);
      const searchBody = await search.json();
      const patient = searchBody.data.items.find((item) => item.id === patientRecordId);
      assert.ok(patient, `${role} can find the synthetic patient through the existing staff API`);
      assert.deepEqual(Object.keys(patient).sort(), ['created_at', 'date_of_birth', 'email', 'full_name', 'gender', 'id', 'patient_code', 'phone', 'updated_at'].sort());
      assert.equal(patient.full_name, syntheticName);
      await staff.client.auth.signOut();
    }
  });

  test('anonymous, ordinary authenticated, and inactive staff cannot start a copilot session', async () => {
    const anonymous = await apiRequest(agentHandler, '/v1/staff/agent/session', null);
    assert.equal(anonymous.status, 401);

    const ordinary = await provision('ordinary', null);
    const ordinaryResult = await apiRequest(agentHandler, '/v1/staff/agent/session', ordinary.token);
    assert.equal(ordinaryResult.status, 403);
    await ordinary.client.auth.signOut();

    const inactive = await provision('inactive', 'receptionist', false);
    const inactiveResult = await apiRequest(agentHandler, '/v1/staff/agent/session', inactive.token);
    assert.equal(inactiveResult.status, 403);
    await inactive.client.auth.signOut();
  });
});

if (!tested) {
  test('integration environment not configured -> UNAVAILABLE (reported as a failure, never a pass)', () => {
    const reason = configured
      ? 'SUPABASE_TEST_URL must be loopback; this suite refuses any hosted Supabase project.'
      : 'Set SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_KEY, and SUPABASE_TEST_ANON_KEY for an isolated local Supabase stack.';
    throw new Error(reason);
  });
}
