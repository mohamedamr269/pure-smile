// Copilot waitlist + feedback/reception summaries (issue #184) against an
// isolated local Supabase stack. The copilot must search the staff waitlist
// and prepare drafts, but every write happens only after the staff member
// confirms in the page, and each RPC rechecks `is_staff()` server-side and
// stamps actor attribution (`created_by` / `offered_by` / contact-log
// `staff_id`). Feedback and reception answers reuse the existing aggregate,
// role-scoped dashboard RPCs and never expose finance/admin analytics.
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
import { makeHandler as makePatientHandler } from '../../supabase/functions/staff-patient-api/handler.js';

const TEST_URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const host = (() => { try { return new globalThis.URL(TEST_URL ?? 'about:blank').hostname; } catch { return ''; } })();
const isLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const configured = Boolean(TEST_URL && SERVICE_KEY && ANON_KEY);
const tested = configured && isLoopback;
const describeLocal = tested ? describe : describe.skip;
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-184';
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const patientHandler = tested ? makePatientHandler({ env: { SUPABASE_URL: TEST_URL, SUPABASE_ANON_KEY: ANON_KEY } }) : null;
const DOCTOR = 'dr-mariam-ahmed';
const SERVICE = 'teeth-cleaning';

describeLocal('staff copilot waitlist and dashboard flows on isolated Supabase', () => {
  let service;
  let patientRecordId;
  let patientCode;
  let waitlistRequestId;
  let uiViteServer;
  let uiBrowser;
  let uiRoot;
  let uiEnvDir;
  let uiSupabase;
  let originalFetch;
  const uiSavedGlobals = new Map();
  const originalViteEnv = { url: process.env.VITE_SUPABASE_URL, anon: process.env.VITE_SUPABASE_ANON_KEY };
  const syntheticName = `Copilot Waitlist Patient ${RUN_TAG}`;
  const syntheticEmail = `copilot-waitlist-${RUN_TAG}@clinic-test.local`;
  // Distinct phone prefixes per fixture so repeated runs never collide.
  const syntheticPhone = `+2016${RUN_TAG.replace(/\D/g, '6').padEnd(8, '6').slice(0, 8)}`;

  const provision = async (kind, role, active = true) => {
    const email = `${kind}-${RUN_TAG}@clinic-test.local`;
    const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
    assert.ifError(error);
    const userId = data.user.id;
    if (role) {
      const inserted = await service.from('staff_members').insert({ user_id: userId, display_name: `Copilot ${kind}`, role, is_active: active });
      assert.ifError(inserted.error);
    }
    const client = createClient(TEST_URL, ANON_KEY, { auth: { persistSession: false } });
    const signedIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
    assert.ifError(signedIn.error);
    return { userId, token: signedIn.data.session.access_token, session: signedIn.data.session, role, client };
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
      phone: syntheticPhone,
      email: syntheticEmail,
    }).select('id,patient_code').single();
    assert.ifError(record.error);
    patientRecordId = record.data.id;
    patientCode = record.data.patient_code;
    // The copilot create flow validates doctor/service pairing server-side,
    // and the booking gates require explicit duration + buffer minutes.
    const pairing = await service.from('doctor_services').upsert({ doctor_slug: DOCTOR, service_slug: SERVICE }, { onConflict: 'doctor_slug,service_slug' });
    assert.ifError(pairing.error);
    const timing = await service.from('services').update({ duration_minutes: 45, buffer_minutes: 10 }).eq('slug', SERVICE);
    assert.ifError(timing.error);
    const request = await service.from('waitlist_requests').insert({
      patient_record_id: patientRecordId,
      doctor_slug: DOCTOR,
      services: [SERVICE],
      preferred_time_of_day: 'any',
      notes: 'prefers early slot',
      status: 'waiting',
    }).select('id').single();
    assert.ifError(request.error);
    waitlistRequestId = request.data.id;
    // Availability (and therefore offers) requires published weekly hours.
    const hours = [];
    for (let weekday = 0; weekday <= 6; weekday += 1) {
      hours.push({ doctor_slug: DOCTOR, weekday, starts_at_local: '09:00:00', ends_at_local: '17:00:00' });
    }
    const seededHours = await service.from('doctor_weekly_hours').upsert(hours, { onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' });
    assert.ifError(seededHours.error);
  });

  after(async () => {
    if (service) {
      if (patientRecordId) {
        await service.from('waitlist_requests').delete().eq('patient_record_id', patientRecordId);
        await service.from('patient_contact_logs').delete().eq('patient_record_id', patientRecordId);
        await service.from('patient_profile_audit').delete().eq('patient_record_id', patientRecordId);
        const removed = await service.from('patient_records').delete().eq('id', patientRecordId);
        assert.ifError(removed.error);
      }
      const residual = await service.from('waitlist_requests').select('id').eq('id', waitlistRequestId ?? crypto.randomUUID());
      assert.ifError(residual.error);
      assert.equal(residual.data.length, 0, 'synthetic waitlist request is cleaned up');
      const residualPatient = await service.from('patient_records').select('id').eq('email', syntheticEmail);
      assert.ifError(residualPatient.error);
      assert.equal(residualPatient.data.length, 0, 'synthetic test patient is cleaned up');
    }
    await closeUiHarness();
  });

  test('receptionist reads the waitlist through the bounded RPC; anonymous, ordinary, and inactive callers are refused', async () => {
    const staff = await provision('reception', 'receptionist');
    const listed = await staff.client.rpc('staff_list_waitlist_requests', { p_query: patientCode });
    assert.ifError(listed.error);
    assert.equal(listed.data.ok, true);
    const row = (listed.data.rows ?? []).find((item) => item.id === waitlistRequestId);
    assert.ok(row, 'receptionist finds the synthetic waitlist entry');
    assert.deepEqual(Object.keys(row).sort(), [
      'created_at', 'doctor_name_ar', 'doctor_name_en', 'doctor_slug', 'email', 'id', 'notes',
      'offered_at', 'offered_slot', 'patient_code', 'patient_name', 'patient_record_id', 'phone',
      'preferred_date_end', 'preferred_date_start', 'preferred_time_of_day', 'service_names_ar',
      'service_names_en', 'services', 'status', 'updated_at',
    ].sort(), 'the RPC exposes only receptionist-visible scheduling/contact fields');

    const anonymous = createClient(TEST_URL, ANON_KEY, { auth: { persistSession: false } });
    const deniedAnonymous = await anonymous.rpc('staff_list_waitlist_requests', { p_query: patientCode });
    assert.ok(deniedAnonymous.error, 'anonymous calls cannot read the waitlist RPC');

    const ordinary = await provision('ordinary', null);
    const deniedOrdinary = await ordinary.client.rpc('staff_list_waitlist_requests', { p_query: patientCode });
    assert.equal(deniedOrdinary.data?.ok, false);
    assert.equal(deniedOrdinary.data?.code, 'forbidden');
    const inactive = await provision('inactive', 'receptionist', false);
    const deniedInactive = await inactive.client.rpc('staff_list_waitlist_requests', { p_query: patientCode });
    assert.equal(deniedInactive.data?.ok, false);
    assert.equal(deniedInactive.data?.code, 'forbidden');
    await inactive.client.auth.signOut();

    // Every copilot-backed RPC rechecks is_staff() per operation: writes and
    // dashboard reads refuse anonymous and ordinary callers, never only the
    // list endpoint.
    const deniedAnonymousCreate = await anonymous.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientRecordId,
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_preferred_date_start: null,
      p_preferred_date_end: null,
      p_preferred_time_of_day: 'any',
      p_notes: null,
    });
    assert.ok(deniedAnonymousCreate.error, 'anonymous callers cannot create waitlist requests');
    const deniedAnonymousUpdate = await anonymous.rpc('staff_update_waitlist_status', {
      p_waitlist_id: waitlistRequestId,
      p_status: 'withdrawn',
    });
    assert.ok(deniedAnonymousUpdate.error, 'anonymous callers cannot update waitlist status');
    const deniedAnonymousFeedback = await anonymous.rpc('feedback_dashboard');
    assert.ok(deniedAnonymousFeedback.error, 'anonymous callers cannot read the feedback dashboard');
    const deniedAnonymousReception = await anonymous.rpc('reception_operational_dashboard');
    assert.ok(deniedAnonymousReception.error, 'anonymous callers cannot read the reception dashboard');

    const deniedOrdinaryCreate = await ordinary.client.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientRecordId,
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_preferred_date_start: null,
      p_preferred_date_end: null,
      p_preferred_time_of_day: 'any',
      p_notes: null,
    });
    assert.equal(deniedOrdinaryCreate.data?.ok, false, JSON.stringify(deniedOrdinaryCreate.error ?? deniedOrdinaryCreate));
    assert.equal(deniedOrdinaryCreate.data?.code, 'forbidden');
    const deniedOrdinaryUpdate = await ordinary.client.rpc('staff_update_waitlist_status', {
      p_waitlist_id: waitlistRequestId,
      p_status: 'withdrawn',
    });
    assert.equal(deniedOrdinaryUpdate.data?.ok, false);
    assert.equal(deniedOrdinaryUpdate.data?.code, 'forbidden');
    const deniedOrdinaryFeedback = await ordinary.client.rpc('feedback_dashboard');
    assert.equal(deniedOrdinaryFeedback.data?.ok, false);
    assert.equal(deniedOrdinaryFeedback.data?.code, 'forbidden');
    const deniedOrdinaryReception = await ordinary.client.rpc('reception_operational_dashboard');
    assert.equal(deniedOrdinaryReception.data?.ok, false);
    assert.equal(deniedOrdinaryReception.data?.code, 'forbidden');
    await ordinary.client.auth.signOut();

    const attributedWrite = await staff.client.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientRecordId,
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_preferred_date_start: null,
      p_preferred_date_end: null,
      p_preferred_time_of_day: 'any',
      p_notes: 'should be refused without a staff session',
    });
    // Sanity for the test itself: a real receptionist write is allowed here and
    // attributed, proving the RPC authorizes and stamps actor attribution.
    assert.deepEqual({ ok: attributedWrite.data?.ok, code: attributedWrite.data?.code ?? attributedWrite.error?.message ?? null }, { ok: true, code: null });
    const createdRow = await service.from('waitlist_requests').select('created_by,status').eq('id', attributedWrite.data.id).single();
    assert.ifError(createdRow.error);
    assert.equal(createdRow.data.created_by, staff.userId);
    const deleted = await service.from('waitlist_requests').delete().eq('id', attributedWrite.data.id);
    assert.ifError(deleted.error);
    await staff.client.auth.signOut();
  });

  test('rendered receptionist copilot keeps waitlist changes as drafts until explicit confirmation and answers dashboard questions from aggregate reads', async () => {
    const staff = await provision('draft-ui', 'receptionist');
    originalFetch = globalThis.fetch;
    process.env.VITE_SUPABASE_URL = TEST_URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    uiEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue184-copilot-env-'));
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
      React.createElement(component.default, { role: 'receptionist', activeTab: 'waitlist' })));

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
    const waitlistCount = async () => {
      const query = await service.from('waitlist_requests').select('id').eq('patient_record_id', patientRecordId);
      assert.ifError(query.error);
      return query.data.length;
    };

    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    await waitFor(() => mockElevenLabs.getSessionOptions()?.clientTools, 'mock agent session did not connect');
    const tools = mockElevenLabs.getSessionOptions().clientTools;

    // The copilot search surfaces the waitlist entry with receptionist fields.
    const searchResult = await tools.search_waitlist_entries({ query: patientCode });
    const searchParsed = JSON.parse(searchResult);
    assert.ok(searchParsed.items.some((item) => item.id === waitlistRequestId));
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Waitlist requests'), 'waitlist search results were not rendered');
    assert.ok(uiBrowser.window.document.body.textContent.includes('prefers early slot') || uiBrowser.window.document.body.textContent.includes(syntheticName));

    // Select the patient, then prepare a create draft â€” nothing is saved.
    await tools.search_patient_records({ query: patientCode });
    await waitFor(() => [...uiBrowser.window.document.querySelectorAll('h4')].some((heading) => heading.textContent.includes('Patient matches')), 'patient matches section not rendered');
    const matchesHeading = [...uiBrowser.window.document.querySelectorAll('h4')].find((heading) => heading.textContent.includes('Patient matches'));
    const patientSection = matchesHeading.closest('div');
    const patientButton = [...patientSection.querySelectorAll('button')].find((button) => button.textContent.includes(syntheticName));
    assert.ok(patientButton, 'patient match button not found');
    patientButton.click();
    await tick();
    const prepared = await tools.prepare_waitlist_draft({ action: 'create', patient_id: patientRecordId, doctor: DOCTOR, services: [SERVICE] });
    assert.match(prepared, /"saved":false/);
    assert.match(prepared, /requires_explicit_staff_confirmation_in_the_page/);
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('New waitlist request draft'), 'create draft was not rendered');
    assert.equal(await waitlistCount(), 1, 'preparing a create draft has no database side effect');

    await clickButton('Discard draft');
    assert.equal(await waitlistCount(), 1, 'discarding the draft leaves waitlist entries unchanged');

    await tools.prepare_waitlist_draft({ action: 'create', patient_id: patientRecordId, doctor: DOCTOR, services: [SERVICE], notes: 'Copilot-confirmed waitlist entry' });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('New waitlist request draft'), 'second create draft was not rendered');
    await clickButton('Confirm adding to waitlist');
    await waitFor(async () => await waitlistCount() === 2, 'explicit create confirmation did not save the waitlist request');
    const createdRows = await service.from('waitlist_requests').select('id,created_by,status,notes').eq('patient_record_id', patientRecordId).order('created_at', { ascending: false }).limit(1);
    assert.ifError(createdRows.error);
    assert.equal(createdRows.data[0].created_by, staff.userId, 'the confirmed create is attributed to the confirming staff member');
    assert.equal(createdRows.data[0].status, 'waiting');

    // Update draft: offer a REAL currently-available slot for the doctor and
    // service bundle; nothing changes before confirmation.
    const offerDay = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(Date.now() + 14 * 24 * 60 * 60 * 1000));
    const slots = await staff.client.rpc('staff_available_slots', { p_doctor: DOCTOR, p_services: [SERVICE], p_day: offerDay, p_exclude_appointment_id: null });
    assert.ifError(slots.error);
    assert.equal(slots.data?.ok, true, 'the seeded schedule publishes available slots');
    const firstSlot = (slots.data?.slots ?? [])[0];
    assert.ok(firstSlot?.start, 'at least one bookable slot exists for the offer');
    const preparedUpdate = await tools.prepare_waitlist_draft({ action: 'update', request_id: waitlistRequestId, status: 'offered', offered_slot: firstSlot.start });
    assert.match(preparedUpdate, /"saved":false/);
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Waitlist status update draft'), 'update draft was not rendered');
    const beforeOffer = await service.from('waitlist_requests').select('status').eq('id', waitlistRequestId).single();
    assert.ifError(beforeOffer.error);
    assert.equal(beforeOffer.data.status, 'waiting', 'preparing an offer draft does not change stored status');

    await clickButton('Confirm status update');
    await waitFor(async () => {
      const row = await service.from('waitlist_requests').select('status,offered_by').eq('id', waitlistRequestId).single();
      assert.ifError(row.error);
      return row.data.status === 'offered';
    }, 'explicit offer confirmation did not save the status');
    const offeredRow = await service.from('waitlist_requests').select('status,offered_by,offered_slot').eq('id', waitlistRequestId).single();
    assert.ifError(offeredRow.error);
    assert.equal(offeredRow.data.offered_by, staff.userId, 'the offer is attributed to the confirming staff member');
    assert.ok(offeredRow.data.offered_slot, 'the offered slot is stored');
    const contactLogs = await service.from('patient_contact_logs').select('staff_id,direction').eq('patient_record_id', patientRecordId).order('contact_time', { ascending: false }).limit(1);
    assert.ifError(contactLogs.error);
    assert.equal(contactLogs.data[0].staff_id, staff.userId, 'the manual contact log is attributed to the confirming staff member');

    // A permitted further change (withdraw) must still require confirmation.
    await tools.prepare_waitlist_draft({ action: 'update', request_id: waitlistRequestId, status: 'withdrawn' });
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Waitlist status update draft'), 'withdraw draft was not rendered');
    await clickButton('Discard draft');
    const stillOffered = await service.from('waitlist_requests').select('status').eq('id', waitlistRequestId).single();
    assert.ifError(stillOffered.error);
    assert.equal(stillOffered.data.status, 'offered', 'discarding the withdraw draft leaves the stored status unchanged');

    // Dashboard questions use the existing aggregate, role-scoped RPCs.
    const feedbackAnswer = JSON.parse(await tools.summarize_feedback_dashboard({}));
    assert.equal(feedbackAnswer.source, 'feedback_dashboard');
    assert.ok(feedbackAnswer.overview && typeof feedbackAnswer.overview.total_submissions === 'number');
    assert.ok(!('finance' in feedbackAnswer) && !('total_revenue' in feedbackAnswer) && !('net_income' in feedbackAnswer), 'feedback answers never include finance fields');
    await waitFor(() => uiBrowser.window.document.body.textContent.includes('Feedback in the period'), 'the feedback summary was not rendered in the panel');

    const receptionAnswer = JSON.parse(await tools.summarize_reception_dashboard({}));
    assert.equal(receptionAnswer.source, 'reception_operational_dashboard');
    assert.ok(receptionAnswer.summary && typeof receptionAnswer.summary.total_appointments === 'number');
    assert.ok(!('finance' in receptionAnswer) && !('total_revenue' in receptionAnswer) && !('net_income' in receptionAnswer) && !('daily_ledger' in receptionAnswer), 'reception answers never include finance fields');

    await staff.client.auth.signOut();
    await uiSupabase.auth.signOut();
    await closeUiHarness();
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
