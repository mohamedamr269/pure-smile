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
import { makeHandler as makeAppointmentHandler } from '../../supabase/functions/staff-appointment-api/handler.js';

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
const PHONE_SUFFIX = String(crypto.randomInt(10_000_000, 99_999_999));
const testPhone = (prefix) => `+20${prefix}${PHONE_SUFFIX}`;
const TEST_DOCTOR = `copilot-doctor-${RUN_TAG}`;
const TEST_SERVICE = `copilot-service-${RUN_TAG}`;
const AGENT_KEY = 'test-only-elevenlabs-key';
const AGENT_ID = 'agent_staffCopilotTest181';
const patientHandler = tested ? makePatientHandler({ env: { SUPABASE_URL: TEST_URL, SUPABASE_ANON_KEY: ANON_KEY } }) : null;
const appointmentHandler = tested ? makeAppointmentHandler({
  env: { SUPABASE_URL: TEST_URL, SUPABASE_ANON_KEY: ANON_KEY },
  fetchImpl: (input, init) => String(input).endsWith('/functions/v1/appointment-webhook')
    ? Promise.resolve(new Response(null, { status: 204 }))
    : globalThis.fetch(input, init),
  waitUntil: () => {},
}) : null;

const mockElevenLabsAndForwardToLocalSupabase = async (input, init) => {
  const requestUrl = String(input);
  if (requestUrl.startsWith('https://api.elevenlabs.io/v1/convai/conversation/token')) {
    assert.equal(init.headers['xi-api-key'], AGENT_KEY);
    const issuedFor = new globalThis.URL(requestUrl).searchParams.get('participant_name');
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
  let catalogFixtureCreated = false;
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
      phone: testPhone('13'),
      email: syntheticEmail,
    }).select('id,patient_code').single();
    assert.ifError(record.error);
    patientRecordId = record.data.id;
    patientCode = record.data.patient_code;
    const doctor = await service.from('doctors').insert({
      slug: TEST_DOCTOR,
      name_ar: `طبيب اختبار ${RUN_TAG}`,
      name_en: `Copilot Test Doctor ${RUN_TAG}`,
      specialty_ar: 'طب الأسنان',
      specialty_en: 'Dentistry',
      is_active: true,
    });
    assert.ifError(doctor.error);
    const serviceRow = await service.from('services').insert({
      slug: TEST_SERVICE,
      name_ar: `خدمة اختبار ${RUN_TAG}`,
      name_en: `Copilot Test Service ${RUN_TAG}`,
      duration_minutes: 30,
      buffer_minutes: 0,
      price_egp: 500,
      is_active: true,
    });
    assert.ifError(serviceRow.error);
    const eligibility = await service.from('doctor_services').insert({
      doctor_slug: TEST_DOCTOR,
      service_slug: TEST_SERVICE,
      price_egp: 650,
    });
    assert.ifError(eligibility.error);
    const weeklyHours = await service.from('doctor_weekly_hours').insert(
      [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        doctor_slug: TEST_DOCTOR, weekday, starts_at_local: '00:00:00', ends_at_local: '23:59:00',
      })),
    );
    assert.ifError(weeklyHours.error);
    catalogFixtureCreated = true;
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
        const appointments = await service.from('appointments').select('id').eq('patient_record_id', id);
        assert.ifError(appointments.error);
        for (const appointment of appointments.data ?? []) {
          const removed = await service.from('appointments').delete().eq('id', appointment.id);
          assert.ifError(removed.error);
        }
        const removed = await service.from('patient_records').delete().eq('id', id);
        assert.ifError(removed.error);
      }
      if (catalogFixtureCreated) {
        const doctor = await service.from('doctors').delete().eq('slug', TEST_DOCTOR);
        assert.ifError(doctor.error);
        const serviceRow = await service.from('services').delete().eq('slug', TEST_SERVICE);
        assert.ifError(serviceRow.error);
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

      const searchUrl = new globalThis.URL('http://localhost/v1/staff/patients');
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
    const duplicatePhone = testPhone('11');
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

    const newPhone = testPhone('10');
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
      body: JSON.stringify({ full_name: `Unauthorized ${RUN_TAG}`, phone: testPhone('15') }),
    }));
    assert.equal(deniedCreate.status, 403);
    await ordinary.client.auth.signOut();
  });

  test('rendered receptionist copilot keeps patient changes as drafts until explicit confirmation', async () => {
    const staff = await provision('draft-ui', 'receptionist');
    const testEmail = `draft-ui-${RUN_TAG}@clinic-test.local`;
    const uiTestPhone = testPhone('12');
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
      const requestUrl = new globalThis.URL(String(input));
      if (requestUrl.pathname.endsWith('/functions/v1/staff-agent-api/v1/staff/agent/session')) {
        return Response.json({ data: { conversation_token: 'short-lived-staff-copilot-ui-token', role: 'receptionist' } });
      }
      if (requestUrl.pathname.includes('/functions/v1/staff-patient-api/')) {
        const handlerRequest = new Request(`http://localhost${requestUrl.pathname.slice(requestUrl.pathname.indexOf('/v1/staff/patients'))}${requestUrl.search}`, init);
        return patientHandler(handlerRequest);
      }
      if (requestUrl.pathname.includes('/functions/v1/staff-appointment-api/')) {
        const handlerRequest = new Request(`http://localhost${requestUrl.pathname.slice(requestUrl.pathname.indexOf('/v1/staff/appointments'))}${requestUrl.search}`, init);
        return appointmentHandler(handlerRequest);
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
    const prepared = await tools.prepare_patient_record_draft({ action: 'create', full_name: `Draft UI ${RUN_TAG}`, phone: uiTestPhone, email: testEmail });
    assert.match(prepared, /"saved":false/);
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('New patient record draft'), 'create draft was not rendered');
    assert.equal(await countSaved(), 0, 'preparing a create draft has no database side effect');
    await clickButton('Discard draft');
    assert.equal(await countSaved(), 0, 'discarding the draft leaves patient records unchanged');

    await tools.prepare_patient_record_draft({ action: 'create', full_name: `Draft UI ${RUN_TAG}`, phone: uiTestPhone, email: testEmail });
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

    const [doctors, services, eligibility] = await Promise.all([
      service.from('doctors').select('slug').eq('is_active', true).order('slug').limit(30),
      service.from('services').select('slug,price_egp').eq('is_active', true).order('slug').limit(100),
      service.from('doctor_services').select('doctor_slug,service_slug,price_egp').order('doctor_slug').limit(300),
    ]);
    assert.ifError(doctors.error);
    assert.ifError(services.error);
    assert.ifError(eligibility.error);
    const servicePrices = new Map(services.data.map((row) => [row.slug, row.price_egp]));
    const pair = eligibility.data.find((row) => doctors.data.some((doctor) => doctor.slug === row.doctor_slug)
      && (row.price_egp ?? servicePrices.get(row.service_slug)) !== null
      && (row.price_egp ?? servicePrices.get(row.service_slug)) !== undefined);
    assert.ok(pair, 'isolated clinic fixture needs one active priced doctor/service pair');
    const expectedPrice = pair.price_egp ?? servicePrices.get(pair.service_slug);
    const cairoDateAtOffset = (offset) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(Date.now() + offset * 24 * 60 * 60 * 1000));
    let available = null;
    for (let offset = 3; offset <= 25 && !available; offset += 1) {
      const date = cairoDateAtOffset(offset);
      const slots = await staff.client.rpc('staff_available_slots', {
        p_doctor: pair.doctor_slug,
        p_services: [pair.service_slug],
        p_day: date,
        p_exclude_appointment_id: null,
      });
      assert.ifError(slots.error);
      if (slots.data?.ok && Array.isArray(slots.data.slots) && slots.data.slots.length) {
        available = { date, slot: slots.data.slots[0] };
      }
    }
    assert.ok(available, 'isolated clinic fixture needs one available staff slot in the next 25 days');

    const quote = await tools.search_appointment_slots({ date: available.date, doctor: pair.doctor_slug, services: [pair.service_slug] });
    assert.match(quote, /"total_price_egp"/);
    const beforeDraft = await service.from('appointments').select('id').eq('patient_record_id', created.data.id);
    assert.ifError(beforeDraft.error);
    assert.equal(beforeDraft.data.length, 0, 'slot lookup and quote do not create appointments');
    await assert.rejects(() => tools.prepare_appointment_draft({
      action: 'create', patient_id: created.data.id, doctor: pair.doctor_slug,
      services: [pair.service_slug], start: '2000-01-01T00:00:00Z',
    }), /stale_slot/);
    assert.equal((await service.from('appointments').select('id').eq('patient_record_id', created.data.id)).data.length, 0,
      'a slot absent from the latest availability response cannot become a draft');
    const draftResult = await tools.prepare_appointment_draft({
      action: 'create', patient_id: created.data.id, doctor: pair.doctor_slug,
      services: [pair.service_slug], start: available.slot.start,
    });
    assert.match(draftResult, /"saved":false/);
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-appointment-draft"]'), 'appointment draft was not rendered');
    assert.equal((await service.from('appointments').select('id').eq('patient_record_id', created.data.id)).data.length, 0,
      'preparing an appointment draft has no database side effect');
    await clickButton('Discard draft');
    assert.equal((await service.from('appointments').select('id').eq('patient_record_id', created.data.id)).data.length, 0,
      'discarding appointment draft leaves the database unchanged');

    await tools.prepare_appointment_draft({
      action: 'create', patient_id: created.data.id, doctor: pair.doctor_slug,
      services: [pair.service_slug], start: available.slot.start,
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-appointment-draft"]'), 'second appointment draft was not rendered');
    await clickButton('Confirm appointment');
    await waitFor(async () => {
      const rows = await service.from('appointments').select('id').eq('patient_record_id', created.data.id);
      assert.ifError(rows.error);
      return rows.data.length === 1;
    }, 'explicit appointment confirmation did not create a booking');
    const savedAppointment = await service.from('appointments')
      .select('id,booking_reference,total_price_egp,status')
      .eq('patient_record_id', created.data.id).single();
    assert.ifError(savedAppointment.error);
    assert.equal(savedAppointment.data.status, 'confirmed');
    assert.match(savedAppointment.data.booking_reference, /^[A-Z0-9]{8}$/);
    assert.equal(Number(savedAppointment.data.total_price_egp), Number(expectedPrice));
    const savedItems = await service.from('appointment_services').select('service,price_egp')
      .eq('appointment_id', savedAppointment.data.id);
    assert.ifError(savedItems.error);
    assert.equal(savedItems.data.length, 1);
    assert.equal(Number(savedItems.data[0].price_egp), Number(expectedPrice));

    const clickAppointmentMatch = async (reference) => {
      await waitFor(() => [...uiBrowser.window.document.querySelectorAll('[data-testid="staff-copilot-appointment-matches"] button')]
        .some((button) => button.textContent.includes(reference)), `appointment match not rendered: ${reference}`);
      [...uiBrowser.window.document.querySelectorAll('[data-testid="staff-copilot-appointment-matches"] button')]
        .find((button) => button.textContent.includes(reference)).click();
      await tick();
    };
    await tools.search_staff_appointments({ query: savedAppointment.data.booking_reference.slice(1, 6) });
    await clickAppointmentMatch(savedAppointment.data.booking_reference);
    await tools.search_staff_appointments({ query: `missing-${RUN_TAG}` });
    await assert.rejects(() => tools.prepare_appointment_draft({
      action: 'cancel', appointment_id: savedAppointment.data.id,
    }), /select_appointment_first/);
    await tools.search_staff_appointments({ query: savedAppointment.data.booking_reference });
    await clickAppointmentMatch(savedAppointment.data.booking_reference);
    let rescheduleSlot = null;
    let rescheduleDate = '';
    for (let offset = 3; offset <= 25 && !rescheduleSlot; offset += 1) {
      const date = cairoDateAtOffset(offset);
      if (date === available.date) continue;
      const slots = await staff.client.rpc('staff_available_slots', {
        p_doctor: pair.doctor_slug, p_services: [pair.service_slug], p_day: date,
        p_exclude_appointment_id: savedAppointment.data.id,
      });
      assert.ifError(slots.error);
      if (slots.data?.ok && Array.isArray(slots.data.slots) && slots.data.slots.length) {
        rescheduleSlot = slots.data.slots[0];
        rescheduleDate = date;
      }
    }
    assert.ok(rescheduleSlot, 'fixture must provide a distinct open reschedule slot');
    await tools.search_appointment_slots({ appointment_id: savedAppointment.data.id, date: rescheduleDate });
    await tools.prepare_appointment_draft({ action: 'reschedule', appointment_id: savedAppointment.data.id, start: rescheduleSlot.start });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Reschedule'), 'reschedule draft was not rendered');
    await clickButton('Discard draft');
    const unchangedVisit = await service.from('appointments').select('starts_at,status,total_price_egp')
      .eq('id', savedAppointment.data.id).single();
    assert.ifError(unchangedVisit.error);
    assert.equal(new Date(unchangedVisit.data.starts_at).toISOString(), new Date(available.slot.start).toISOString(),
      'discarding reschedule leaves the appointment time unchanged');
    await tools.search_appointment_slots({ appointment_id: savedAppointment.data.id, date: rescheduleDate });
    await tools.prepare_appointment_draft({ action: 'reschedule', appointment_id: savedAppointment.data.id, start: rescheduleSlot.start });
    await clickButton('Confirm reschedule');
    await waitFor(async () => {
      const row = await service.from('appointments').select('starts_at').eq('id', savedAppointment.data.id).single();
      assert.ifError(row.error);
      return new Date(row.data.starts_at).toISOString() === new Date(rescheduleSlot.start).toISOString();
    }, 'explicit reschedule confirmation did not update the appointment');
    const afterMove = await service.from('appointments').select('status,total_price_egp').eq('id', savedAppointment.data.id).single();
    assert.ifError(afterMove.error);
    assert.equal(afterMove.data.status, 'confirmed');
    assert.equal(Number(afterMove.data.total_price_egp), Number(expectedPrice), 'reschedule preserves the booking price snapshot');

    await tools.search_staff_appointments({ query: savedAppointment.data.booking_reference });
    await clickAppointmentMatch(savedAppointment.data.booking_reference);
    await tools.prepare_appointment_draft({ action: 'cancel', appointment_id: savedAppointment.data.id });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-appointment-draft"]'), 'cancellation draft was not rendered');
    await clickButton('Discard draft');
    const beforeCancel = await service.from('appointments').select('status').eq('id', savedAppointment.data.id).single();
    assert.ifError(beforeCancel.error);
    assert.equal(beforeCancel.data.status, 'confirmed', 'discarding cancellation leaves the appointment confirmed');
    await tools.prepare_appointment_draft({ action: 'cancel', appointment_id: savedAppointment.data.id });
    await clickButton('Confirm cancellation');
    await waitFor(async () => {
      const row = await service.from('appointments').select('status').eq('id', savedAppointment.data.id).single();
      assert.ifError(row.error);
      return row.data.status === 'cancelled';
    }, 'explicit cancellation confirmation did not cancel the appointment');

    await tools.search_staff_appointments({ query: savedAppointment.data.booking_reference });
    await clickAppointmentMatch(savedAppointment.data.booking_reference);
    const cancelledStatusDraft = await tools.prepare_appointment_draft({
      action: 'status', appointment_id: savedAppointment.data.id, status: 'confirmed',
    });
    assert.match(cancelledStatusDraft, /"saved":false/);
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-appointment-draft"]'), 'status draft was not rendered');
    await clickButton('Discard draft');
    const afterStatusDiscard = await service.from('appointments').select('status').eq('id', savedAppointment.data.id).single();
    assert.ifError(afterStatusDiscard.error);
    assert.equal(afterStatusDiscard.data.status, 'cancelled', 'discarding status draft does not reconfirm the appointment');

    await tools.prepare_appointment_draft({
      action: 'status', appointment_id: savedAppointment.data.id, status: 'confirmed',
    });
    await clickButton('Confirm status change');
    await waitFor(async () => {
      const row = await service.from('appointments').select('status').eq('id', savedAppointment.data.id).single();
      assert.ifError(row.error);
      return row.data.status === 'confirmed';
    }, 'explicit status confirmation did not reconfirm the appointment');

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
    const anonymousAppointmentRoster = await appointmentHandler(new Request('http://localhost/v1/staff/appointments?all_dates=true', {
      method: 'GET',
    }));
    assert.equal(anonymousAppointmentRoster.status, 401, 'anonymous callers cannot use the staff appointment API');

    const ordinary = await provision('ordinary', null);
    const ordinaryResult = await apiRequest(agentHandler, '/v1/staff/agent/session', ordinary.token);
    assert.equal(ordinaryResult.status, 403);
    const ordinaryAppointmentRoster = await appointmentHandler(new Request('http://localhost/v1/staff/appointments?all_dates=true', {
      method: 'GET', headers: { authorization: `Bearer ${ordinary.token}` },
    }));
    assert.equal(ordinaryAppointmentRoster.status, 403, 'ordinary authenticated users cannot use the staff appointment API');
    await ordinary.client.auth.signOut();

    const inactive = await provision('inactive', 'receptionist', false);
    const inactiveResult = await apiRequest(agentHandler, '/v1/staff/agent/session', inactive.token);
    assert.equal(inactiveResult.status, 403);
    const inactiveAppointmentRoster = await appointmentHandler(new Request('http://localhost/v1/staff/appointments?all_dates=true', {
      method: 'GET', headers: { authorization: `Bearer ${inactive.token}` },
    }));
    assert.equal(inactiveAppointmentRoster.status, 403, 'inactive staff cannot use the staff appointment API');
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
