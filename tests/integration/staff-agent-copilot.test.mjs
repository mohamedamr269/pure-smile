// Authenticated staff copilot boundary against an isolated local Supabase
// stack. ElevenLabs is mocked; auth, active-role lookup, and patient search
// run against real local Auth/PostgREST/RPC policies.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { JSDOM } from 'jsdom';
import { createServer as createViteServer } from 'vite';
import { makeHandler as makeAgentHandler } from '../../supabase/functions/staff-agent-api/handler.js';
import { makeHandler as makePatientHandler } from '../../supabase/functions/staff-patient-api/handler.js';

const TEST_URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const host = (() => { try { return new globalThis.URL(TEST_URL ?? 'about:blank').hostname; } catch { return ''; } })();
const isLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const configured = Boolean(TEST_URL && SERVICE_KEY && ANON_KEY);
const tested = configured && isLoopback;
const describeLocal = tested ? describe : describe.skip;
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-181';
const RUN_TAG = crypto.randomBytes(5).toString('hex');
const AGENT_KEY = 'test-only-elevenlabs-key';
const AGENT_ID = 'agent_staffCopilotTest181';
const patientHandler = tested ? makePatientHandler({ env: { SUPABASE_URL: TEST_URL, SUPABASE_ANON_KEY: ANON_KEY } }) : null;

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
    SUPABASE_URL: TEST_URL,
    SUPABASE_ANON_KEY: ANON_KEY,
    ELEVENLABS_API_KEY: AGENT_KEY,
    ELEVENLABS_STAFF_AGENT_ID: AGENT_ID,
  },
  fetchImpl: mockElevenLabsAndForwardToLocalSupabase,
}) : null;

describeLocal('staff copilot session and patient-search flow on isolated Supabase', () => {
  let service;
  let patientRecordId;
  const extraPatientRecordIds = [];
  const users = [];
  let patientCode;
  let uiViteServer;
  let uiBrowser;
  let uiRoot;
  let uiEnvDir;
  let uiSupabase;
  let originalFetch;
  const uiSavedGlobals = new Map();
  const originalViteEnv = { url: process.env.VITE_SUPABASE_URL, anon: process.env.VITE_SUPABASE_ANON_KEY };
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
    const client = createClient(TEST_URL, ANON_KEY, { auth: { persistSession: false } });
    const signedIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
    assert.ifError(signedIn.error);
    return { userId, token: signedIn.data.session.access_token, session: signedIn.data.session, role, client };
  };

  const apiRequest = async (handler, path, token, body) => {
    const response = await handler(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
    return { status: response.status, body: await response.json() };
  };

  const closeUiHarness = async () => {
    if (uiRoot) { uiRoot.unmount(); uiRoot = null; }
    if (uiBrowser) { uiBrowser.window.close(); uiBrowser = null; }
    if (uiViteServer) { await uiViteServer.close(); uiViteServer = null; }
    if (uiEnvDir) { fs.rmSync(uiEnvDir, { recursive: true, force: true }); uiEnvDir = null; }
    if (originalFetch) { globalThis.fetch = originalFetch; originalFetch = null; }
    for (const [key, descriptor] of uiSavedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    uiSavedGlobals.clear();
    if (originalViteEnv.url === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = originalViteEnv.url;
    if (originalViteEnv.anon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = originalViteEnv.anon;
  };

  before(async () => {
    assert.ok(isLoopback, 'test refuses non-loopback Supabase URLs');
    service = createClient(TEST_URL, SERVICE_KEY, { auth: { persistSession: false } });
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
    if (service) {
      if (patientRecordId) {
        const auditCleanup = await service.from('patient_profile_audit').delete().eq('patient_record_id', patientRecordId);
        assert.ifError(auditCleanup.error);
      }
      if (users.length) {
        const auditCleanup = await service.from('patient_profile_audit').delete().in('actor_user_id', users);
        assert.ifError(auditCleanup.error);
      }
      for (const id of new Set([patientRecordId, ...extraPatientRecordIds].filter(Boolean))) {
        const removed = await service.from('patient_records').delete().eq('id', id);
        assert.ifError(removed.error);
      }
    }
    await closeUiHarness();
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

  test('staff patient API rechecks duplicates and attributes confirmed create/update writes', async () => {
    const staff = await provision('patient-drafts', 'receptionist');
    const duplicatePhone = `+2014${RUN_TAG.replace(/\D/g, '1').padEnd(8, '1').slice(0, 8)}`;
    const duplicateEmail = `draft-match-${RUN_TAG}@clinic-test.local`;
    const duplicate = await service.from('patient_records').insert({
      full_name: `Existing Match ${RUN_TAG}`,
      phone: duplicatePhone,
      email: duplicateEmail,
    }).select('id,patient_code,full_name,phone,email').single();
    assert.ifError(duplicate.error);
    extraPatientRecordIds.push(duplicate.data.id);

    const requestPatientApi = async (path, method = 'GET', body = undefined) => patientHandler(new Request(`http://localhost/v1/staff/patients${path}`, {
      method,
      headers: {
        authorization: `Bearer ${staff.token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));

    const anonymousMatches = await patientHandler(new Request('http://localhost/v1/staff/patients/contact-matches?phone=0123456789', {
      headers: { authorization: `Bearer ${ANON_KEY}` },
    }));
    assert.equal(anonymousMatches.status, 401);

    const contactMatches = await requestPatientApi(`/contact-matches?phone=${encodeURIComponent(`0${duplicatePhone.replace(/\D/g, '').slice(2)}`)}&email=${encodeURIComponent(duplicateEmail)}`);
    assert.equal(contactMatches.status, 200);
    const matchesBody = await contactMatches.json();
    assert.deepEqual(matchesBody.data.matches.map((row) => row.id), [duplicate.data.id]);
    assert.deepEqual(Object.keys(matchesBody.data.matches[0]).sort(), ['email', 'full_name', 'id', 'patient_code', 'phone']);

    const duplicateCreate = await requestPatientApi('', 'POST', {
      full_name: `Attempt Duplicate ${RUN_TAG}`,
      phone: `0${duplicatePhone.replace(/\D/g, '').slice(2)}`,
      email: `other-${RUN_TAG}@clinic-test.local`,
    });
    assert.equal(duplicateCreate.status, 409);
    assert.equal((await duplicateCreate.json()).error.matches[0].id, duplicate.data.id);

    const newPhone = `+2010${RUN_TAG.replace(/\D/g, '2').padEnd(8, '2').slice(0, 8)}`;
    const create = await requestPatientApi('', 'POST', {
      full_name: `Draft Created ${RUN_TAG}`,
      phone: newPhone,
      email: `draft-created-${RUN_TAG}@clinic-test.local`,
    });
    assert.equal(create.status, 201);
    const created = (await create.json()).data.patient;
    extraPatientRecordIds.push(created.id);
    // The create RPC normalizes phone storage (local 0-prefixed digits),
    // so the unchanged baseline is whatever was actually stored.
    const storedAfterCreate = await service.from('patient_records').select('phone').eq('id', created.id).single();
    assert.ifError(storedAfterCreate.error);
    const storedPhone = storedAfterCreate.data.phone;

    const attemptedDuplicateUpdate = await requestPatientApi(`/${created.id}`, 'PATCH', {
      phone: `0${duplicatePhone.replace(/\D/g, '').slice(2)}`,
    });
    assert.equal(attemptedDuplicateUpdate.status, 409);
    assert.equal((await attemptedDuplicateUpdate.json()).error.matches[0].id, duplicate.data.id);
    const unchanged = await service.from('patient_records').select('phone').eq('id', created.id).single();
    assert.ifError(unchanged.error);
    assert.equal(unchanged.data.phone, storedPhone, 'duplicate update leaves the stored contact unchanged');

    const update = await requestPatientApi(`/${created.id}`, 'PATCH', { full_name: `Confirmed Update ${RUN_TAG}` });
    assert.equal(update.status, 200);
    const audit = await service.from('patient_profile_audit')
      .select('actor_user_id,action,changed_fields')
      .eq('patient_record_id', created.id)
      .order('created_at', { ascending: true });
    assert.ifError(audit.error);
    assert.deepEqual(audit.data.map((event) => event.action), ['created', 'updated']);
    assert.equal(audit.data.every((event) => event.actor_user_id === staff.userId), true);
    assert.ok(audit.data[1].changed_fields.includes('full_name'));
    await staff.client.auth.signOut();

    const ordinary = await provision('draft-unauthorized', null);
    const deniedLookup = await patientHandler(new Request(`http://localhost/v1/staff/patients/contact-matches?phone=${encodeURIComponent(duplicatePhone)}`, {
      headers: { authorization: `Bearer ${ordinary.token}` },
    }));
    assert.equal(deniedLookup.status, 403);
    const deniedCreate = await patientHandler(new Request('http://localhost/v1/staff/patients', {
      method: 'POST',
      headers: { authorization: `Bearer ${ordinary.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: `Unauthorized ${RUN_TAG}`, phone: `+2015${RUN_TAG.replace(/\D/g, '3').padEnd(8, '3').slice(0, 8)}` }),
    }));
    assert.equal(deniedCreate.status, 403);
    await ordinary.client.auth.signOut();
  });

  test('rendered receptionist copilot keeps patient changes as drafts until explicit confirmation', async () => {
    const staff = await provision('draft-ui', 'receptionist');
    const testEmail = `draft-ui-${RUN_TAG}@clinic-test.local`;
    const testPhone = `+2012${RUN_TAG.replace(/\D/g, '4').padEnd(8, '4').slice(0, 8)}`;
    originalFetch = globalThis.fetch;
    process.env.VITE_SUPABASE_URL = TEST_URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    uiEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue182-copilot-env-'));
    uiViteServer = await createViteServer({
      envDir: uiEnvDir,
      resolve: { alias: { '@elevenlabs/client': path.join(process.cwd(), 'tests/fixtures/mock-elevenlabs-client.mjs') } },
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      ssr: { noExternal: ['@elevenlabs/client'] },
    });
    uiBrowser = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
      url: 'http://localhost/staff',
      pretendToBeVisual: true,
    });
    uiBrowser.window.localStorage.setItem('clinic-language', 'en');
    for (const key of ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'Node', 'Element', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'InputEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'screen', 'Image']) {
      if (!uiSavedGlobals.has(key)) uiSavedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: uiBrowser.window[key] });
    }
    const [{ createRoot }, component, language, supabaseModule, mockElevenLabs] = await Promise.all([
      import('react-dom/client'),
      uiViteServer.ssrLoadModule('/src/components/StaffVoiceCopilot.tsx'),
      uiViteServer.ssrLoadModule('/src/lib/language.tsx'),
      uiViteServer.ssrLoadModule('/src/lib/supabase.ts'),
      uiViteServer.ssrLoadModule('/tests/fixtures/mock-elevenlabs-client.mjs'),
    ]);
    uiSupabase = supabaseModule.supabase;
    const authSession = await uiSupabase.auth.setSession({ access_token: staff.session.access_token, refresh_token: staff.session.refresh_token });
    assert.ifError(authSession.error);
    globalThis.fetch = async (input, init) => {
      const requestUrl = new URL(String(input));
      if (requestUrl.pathname.endsWith('/functions/v1/staff-agent-api/v1/staff/agent/session')) {
        return Response.json({ data: { conversation_token: 'short-lived-staff-copilot-ui-token', role: 'receptionist' } });
      }
      if (requestUrl.pathname.includes('/functions/v1/staff-patient-api/')) {
        const handlerRequest = new Request(`http://localhost${requestUrl.pathname.slice(requestUrl.pathname.indexOf('/v1/staff/patients'))}${requestUrl.search}`, init);
        return patientHandler(handlerRequest);
      }
      return originalFetch(input, init);
    };
    uiRoot = createRoot(uiBrowser.window.document.getElementById('root'));
    uiRoot.render(React.createElement(language.LanguageProvider, null,
      React.createElement(component.default, { role: 'receptionist', activeTab: 'patients' })));

    const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate, message) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        if (Date.now() >= deadline) throw new Error(message);
        await tick();
      }
    };
    const clickButton = async (label) => {
      await waitFor(() => [...uiBrowser.window.document.querySelectorAll('button')].some((button) => button.textContent.includes(label)), `button not found: ${label}`);
      [...uiBrowser.window.document.querySelectorAll('button')].find((button) => button.textContent.includes(label)).click();
      await tick();
    };
    const countSaved = async () => {
      const query = await service.from('patient_records').select('id').eq('email', testEmail);
      assert.ifError(query.error);
      return query.data.length;
    };

    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    await waitFor(() => mockElevenLabs.getSessionOptions()?.clientTools, 'mock agent session did not connect');
    const tools = mockElevenLabs.getSessionOptions().clientTools;
    const prepared = await tools.prepare_patient_record_draft({ action: 'create', full_name: `Draft UI ${RUN_TAG}`, phone: testPhone, email: testEmail });
    assert.match(prepared, /"saved":false/);
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('New patient record draft'), 'create draft was not rendered');
    assert.equal(await countSaved(), 0, 'preparing a create draft has no database side effect');
    await clickButton('Discard draft');
    assert.equal(await countSaved(), 0, 'discarding the draft leaves patient records unchanged');

    await tools.prepare_patient_record_draft({ action: 'create', full_name: `Draft UI ${RUN_TAG}`, phone: testPhone, email: testEmail });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('New patient record draft'), 'second create draft was not rendered');
    await clickButton('Confirm patient creation');
    await waitFor(async () => await countSaved() === 1, 'explicit create confirmation did not save the profile');
    const created = await service.from('patient_records').select('id,full_name').eq('email', testEmail).single();
    assert.ifError(created.error);
    extraPatientRecordIds.push(created.data.id);
    const audit = await service.from('patient_profile_audit').select('actor_user_id,action').eq('patient_record_id', created.data.id).single();
    assert.ifError(audit.error);
    assert.equal(audit.data.actor_user_id, staff.userId);
    assert.equal(audit.data.action, 'created');

    await tools.prepare_patient_record_draft({ action: 'update', patient_id: created.data.id, full_name: `Discarded UI Update ${RUN_TAG}` });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Patient record update draft'), 'update draft was not rendered');
    await clickButton('Discard draft');
    const unchanged = await service.from('patient_records').select('full_name').eq('id', created.data.id).single();
    assert.ifError(unchanged.error);
    assert.equal(unchanged.data.full_name, created.data.full_name, 'discarding an update does not alter the saved profile');
    await tools.prepare_patient_record_draft({ action: 'update', patient_id: created.data.id, full_name: `Confirmed UI Update ${RUN_TAG}` });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Patient record update draft'), 'second update draft was not rendered');
    await clickButton('Confirm patient update');
    await waitFor(async () => {
      const query = await service.from('patient_records').select('full_name').eq('id', created.data.id).single();
      assert.ifError(query.error);
      return query.data.full_name === `Confirmed UI Update ${RUN_TAG}`;
    }, 'explicit update confirmation did not save the profile');
    const updateAudit = await service.from('patient_profile_audit')
      .select('actor_user_id,action,changed_fields')
      .eq('patient_record_id', created.data.id)
      .eq('action', 'updated')
      .single();
    assert.ifError(updateAudit.error);
    assert.equal(updateAudit.data.actor_user_id, staff.userId);
    assert.ok(updateAudit.data.changed_fields.includes('full_name'));
    await staff.client.auth.signOut();
    await uiSupabase.auth.signOut();
    await closeUiHarness();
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
