// Administrator catalog via the voice copilot (issue #185) against an
// isolated local Supabase stack. The copilot may search the administrator
// catalog (doctors, services, eligibility) and prepare editable drafts, but
// every write happens only after the administrator confirms in the page, and
// each write re-runs the existing `admin_*` SECURITY DEFINER RPCs, which
// recheck `is_clinic_administrator()` server-side and stamp
// `clinic_admin_audit` with the confirming actor. Receptionist, ordinary,
// inactive, and anonymous callers are denied on every read and write.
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

const TEST_URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const host = (() => { try { return new globalThis.URL(TEST_URL ?? 'about:blank').hostname; } catch { return ''; } })();
const isLoopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const configured = Boolean(TEST_URL && SERVICE_KEY && ANON_KEY);
const tested = configured && isLoopback;
const describeLocal = tested ? describe : describe.skip;
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-185';
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const DOCTOR_SLUG = `dr-copilot-185-${RUN_TAG}`;
const SERVICE_SLUG = `svc-copilot-185-${RUN_TAG}`;

describeLocal('staff copilot administrator catalog flows on isolated Supabase', () => {
  let service;
  let uiViteServer;
  let uiBrowser;
  let uiRoot;
  let uiEnvDir;
  let uiSupabase;
  let originalFetch;
  const pristineFetch = globalThis.fetch;
  const uiSavedGlobals = new Map();
  const originalViteEnv = { url: process.env.VITE_SUPABASE_URL, anon: process.env.VITE_SUPABASE_ANON_KEY };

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
    return { userId, email, token: signedIn.data.session.access_token, session: signedIn.data.session, role, client };
  };

  const startUiHarness = async (staff, role, activeTab) => {
    originalFetch = pristineFetch;
    process.env.VITE_SUPABASE_URL = TEST_URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    uiEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), `issue185-copilot-env-${role}-`));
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
        return Response.json({ data: { conversation_token: 'short-lived-staff-copilot-ui-token', role } });
      }
      return originalFetch(input, init);
    };
    uiRoot = createRoot(uiBrowser.window.document.getElementById('root'));
    uiRoot.render(React.createElement(language.LanguageProvider, null,
      React.createElement(component.default, { role, activeTab })));
    const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate, message) => {
      const deadline = Date.now() + 8000;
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
    return { tick, waitFor, clickButton, mockElevenLabs };
  };

  const closeUiHarness = async () => {
    if (uiRoot) { uiRoot.unmount(); uiRoot = null; }
    if (uiBrowser) { uiBrowser.window.close(); uiBrowser = null; }
    if (uiViteServer) { await uiViteServer.close(); uiViteServer = null; }
    if (uiEnvDir) { fs.rmSync(uiEnvDir, { recursive: true, force: true }); uiEnvDir = null; }
    if (originalFetch) { globalThis.fetch = pristineFetch; originalFetch = null; }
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

  const catalogCleanup = async () => {
    await service.from('doctor_services').delete().eq('doctor_slug', DOCTOR_SLUG);
    await service.from('doctors').delete().eq('slug', DOCTOR_SLUG);
    await service.from('services').delete().eq('slug', SERVICE_SLUG);
    await service.from('clinic_admin_audit').delete().like('entity_id', `%${RUN_TAG}%`);
  };

  before(async () => {
    assert.ok(isLoopback, 'test refuses non-loopback Supabase URLs');
    service = createClient(TEST_URL, SERVICE_KEY, { auth: { persistSession: false } });
    await catalogCleanup();
  });

  after(async () => {
    if (service) await catalogCleanup();
    await closeUiHarness();
  });

  test('administrator catalog RPCs authorize writes and deny receptionist, ordinary, inactive, and anonymous callers', async () => {
    const admin = await provision('admin', 'administrator');
    const receptionist = await provision('reception', 'receptionist');
    const ordinary = await provision('ordinary', null);
    const inactive = await provision('inactive-admin', 'administrator', false);

    // The administrator can create a doctor and a service through the same
    // RPCs the copilot confirmation buttons call, and every write is audited
    // with the caller as the actor.
    const createdDoctor = await admin.client.rpc('admin_create_doctor', { p_patch: {
      slug: DOCTOR_SLUG, name_ar: 'د. تجربة ١٨٥', name_en: 'Dr. Copilot 185',
      specialty_ar: 'تقويم', specialty_en: 'Orthodontics', is_active: true,
    } });
    assert.equal(createdDoctor.data?.ok, true, JSON.stringify(createdDoctor.error ?? createdDoctor.data));
    const doctorUpdate = await admin.client.rpc('admin_update_doctor', { p_doctor: DOCTOR_SLUG, p_patch: { years_experience: 6 } });
    assert.equal(doctorUpdate.data?.ok, true, JSON.stringify(doctorUpdate.data));
    assert.equal(doctorUpdate.data.doctor.years_experience, 6);
    const createdService = await admin.client.rpc('admin_create_service', { p_patch: {
      slug: SERVICE_SLUG, name_ar: 'خدمة ١٨٥', name_en: 'Copilot 185 Service',
      duration_minutes: 45, buffer_minutes: 10, price_egp: null,
    } });
    assert.equal(createdService.data?.ok, true, JSON.stringify(createdService.error ?? createdService.data));
    // price_egp null means unpriced (not zero): the stored row stays null.
    const storedService = await service.from('services').select('price_egp,duration_minutes,buffer_minutes').eq('slug', SERVICE_SLUG).single();
    assert.ifError(storedService.error);
    assert.equal(storedService.data.price_egp, null, 'an unset price must not become zero');
    assert.equal(storedService.data.duration_minutes, 45);
    assert.equal(storedService.data.buffer_minutes, 10);

    const freePrice = await admin.client.rpc('admin_update_service', { p_service: SERVICE_SLUG, p_patch: { price_egp: 0 } });
    assert.equal(freePrice.data?.ok, true, JSON.stringify(freePrice.data));
    const freeRow = await service.from('services').select('price_egp').eq('slug', SERVICE_SLUG).single();
    assert.ifError(freeRow.error);
    assert.equal(freeRow.data.price_egp, 0, 'zero is a configured free price, distinct from unset');

    const pair = await admin.client.rpc('admin_add_doctor_service', { p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG, p_price_egp: 250 });
    assert.equal(pair.data?.ok, true, JSON.stringify(pair.data));
    const listed = await admin.client.rpc('admin_list_doctor_services', { p_doctor: DOCTOR_SLUG });
    assert.equal(listed.data?.ok, true);
    const eligibilityRow = (listed.data.eligibility ?? []).find((row) => row.service_slug === SERVICE_SLUG);
    assert.ok(eligibilityRow);
    assert.equal(eligibilityRow.price_source, 'override');
    assert.equal(eligibilityRow.price_egp, 250);

    const cleared = await admin.client.rpc('admin_update_doctor_service', {
      p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG, p_patch: { price_egp: null },
    });
    assert.equal(cleared.data?.ok, true, JSON.stringify(cleared.data));
    const inherited = await admin.client.rpc('admin_list_doctor_services', { p_doctor: DOCTOR_SLUG });
    const inheritedRow = (inherited.data.eligibility ?? []).find((row) => row.service_slug === SERVICE_SLUG);
    assert.equal(inheritedRow.price_source, 'inherited', 'a cleared override inherits the service price');
    assert.equal(inheritedRow.price_egp, 0, 'the inherited effective price is the service price');

    const audit = await service.from('clinic_admin_audit').select('actor_user_id,action,entity_id').like('entity_id', `%${RUN_TAG}%`);
    assert.ifError(audit.error);
    assert.ok(audit.data.length >= 4, 'catalog writes append audit rows');
    for (const row of audit.data) {
      assert.equal(row.actor_user_id, admin.userId, 'audit attribution is the confirming administrator');
    }

    // Receptionists (and any non-administrator) are denied on every admin
    // catalog read and write, exactly what the copilot tools hit.
    for (const [name, args] of [
      ['admin_list_doctors', {}],
      ['admin_list_services', {}],
      ['admin_list_doctor_services', { p_doctor: DOCTOR_SLUG }],
      ['admin_create_doctor', { p_patch: { slug: `dr-deny-${RUN_TAG}`, name_ar: 'x', name_en: 'y', specialty_ar: 'x', specialty_en: 'y' } }],
      ['admin_create_service', { p_patch: { slug: `svc-deny-${RUN_TAG}`, name_ar: 'x', name_en: 'y' } }],
      ['admin_add_doctor_service', { p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG }],
      ['admin_update_doctor_service', { p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG, p_patch: { price_egp: 5 } }],
    ]) {
      const deniedReceptionist = await receptionist.client.rpc(name, args);
      assert.equal(deniedReceptionist.data?.ok, false, `${name} must refuse a receptionist`);
      assert.equal(deniedReceptionist.data?.code, 'forbidden', `${name} refuses a receptionist with code forbidden`);
      const deniedOrdinary = await ordinary.client.rpc(name, args);
      assert.equal(deniedOrdinary.data?.ok, false, `${name} must refuse an ordinary user`);
      assert.equal(deniedOrdinary.data?.code, 'forbidden');
      const deniedInactive = await inactive.client.rpc(name, args);
      assert.equal(deniedInactive.data?.ok, false, `${name} must refuse inactive staff`);
      assert.equal(deniedInactive.data?.code, 'forbidden');
    }

    const anonymous = createClient(TEST_URL, ANON_KEY, { auth: { persistSession: false } });
    for (const [name, args] of [
      ['admin_list_doctors', {}],
      ['admin_list_doctor_services', { p_doctor: DOCTOR_SLUG }],
      ['admin_create_doctor', { p_patch: { slug: 'dr-anon-deny', name_ar: 'x', name_en: 'y', specialty_ar: 'x', specialty_en: 'y' } }],
      ['admin_add_doctor_service', { p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG }],
      ['admin_update_doctor_service', { p_doctor: DOCTOR_SLUG, p_service: SERVICE_SLUG, p_patch: { price_egp: 5 } }],
    ]) {
      const deniedAnonymous = await anonymous.rpc(name, args);
      assert.ok(deniedAnonymous.error, `anonymous callers cannot execute ${name}`);
    }

    await admin.client.auth.signOut();
    await receptionist.client.auth.signOut();
    await ordinary.client.auth.signOut();
    await inactive.client.auth.signOut();
    // Leave a clean slate for the UI-harness tests: the slugs are recreated
    // there through the copilot confirmation buttons.
    await catalogCleanup();
  });

  test('the administrator copilot prepares catalog drafts and saves them only on explicit confirmation', async () => {
    const admin = await provision('draft-admin', 'administrator');
    const harness = await startUiHarness(admin, 'administrator', 'doctors');
    const { waitFor, clickButton, mockElevenLabs } = harness;
    const doctorExists = async () => {
      const query = await service.from('doctors').select('slug').eq('slug', DOCTOR_SLUG);
      assert.ifError(query.error);
      return query.data.length > 0;
    };

    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    await waitFor(() => mockElevenLabs.getSessionOptions()?.clientTools, 'mock agent session did not connect');
    const tools = mockElevenLabs.getSessionOptions().clientTools;

    // Doctor create draft: preparing renders an editable draft, no row exists.
    await tools.search_admin_doctors({ query: DOCTOR_SLUG });
    const preparedCreate = JSON.parse(await tools.prepare_doctor_draft({
      action: 'create', slug: DOCTOR_SLUG,
      name_ar: 'د. تجربة ١٨٥', name_en: 'Dr. Copilot 185',
      specialty_ar: 'تقويم', specialty_en: 'Orthodontics',
      years_experience: 5,
    }));
    assert.equal(preparedCreate.status, 'draft_prepared');
    assert.equal(preparedCreate.saved, false);
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-doctor-draft"]') !== null, 'doctor draft was not rendered');
    assert.equal(await doctorExists(), false, 'preparing a create draft has no database side effect');

    await clickButton('Discard draft');
    assert.equal(await doctorExists(), false, 'discarding the draft leaves doctors unchanged');

    // Re-prepare and confirm: the row is created and audited for the admin.
    await tools.prepare_doctor_draft({
      action: 'create', slug: DOCTOR_SLUG,
      name_ar: 'د. تجربة ١٨٥', name_en: 'Dr. Copilot 185',
      specialty_ar: 'تقويم', specialty_en: 'Orthodontics',
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-doctor-draft"]') !== null, 'second doctor draft was not rendered');
    await clickButton('Confirm doctor creation');
    await waitFor(async () => await doctorExists(), `explicit doctor confirmation did not create the profile. Panel text: ${uiBrowser.window.document.body.textContent.slice(0, 2000)}`);
    const doctorAudit = await service.from('clinic_admin_audit').select('actor_user_id,action,entity_id').eq('entity_id', DOCTOR_SLUG);
    assert.ifError(doctorAudit.error);
    assert.ok(doctorAudit.data.some((row) => row.action === 'doctor.create' && row.actor_user_id === admin.userId), 'the doctor create is audited for the confirming administrator');

    // Service create draft: unset price stays unset; then update to free (0).
    await tools.search_admin_services({ query: SERVICE_SLUG });
    await tools.prepare_service_draft({
      action: 'create', slug: SERVICE_SLUG, name_ar: 'خدمة ١٨٥', name_en: 'Copilot 185 Service',
      duration_minutes: 45, buffer_minutes: 10,
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-service-draft"]') !== null, 'service draft was not rendered');
    // The draft must distinguish unset (blank) from a configured zero.
    await clickButton('Confirm service creation');
    await waitFor(async () => {
      const row = await service.from('services').select('price_egp,duration_minutes,buffer_minutes').eq('slug', SERVICE_SLUG);
      assert.ifError(row.error);
      return row.data.length > 0 && row.data[0].price_egp === null && row.data[0].duration_minutes === 45;
    }, 'explicit service confirmation did not save the service with an unset price');

    // Update draft with a configured free price (zero, not unset).
    await tools.search_admin_services({ query: SERVICE_SLUG });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-service-matches"]') !== null, 'service matches were not refreshed');
    const serviceSection = uiBrowser.window.document.querySelector('[data-testid="staff-copilot-service-matches"]');
    const serviceButton = [...serviceSection.querySelectorAll('button')].find((button) => button.textContent.includes(SERVICE_SLUG));
    assert.ok(serviceButton, 'service match button not found');
    serviceButton.click();
    await harness.tick();
    await tools.prepare_service_draft({ action: 'update', slug: SERVICE_SLUG, price_egp: 0 });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-service-draft"]') !== null, 'service update draft was not rendered');
    await clickButton('Confirm service update');
    await waitFor(async () => {
      const row = await service.from('services').select('price_egp').eq('slug', SERVICE_SLUG).single();
      assert.ifError(row.error);
      return row.data.price_egp === 0;
    }, 'the zero price update was not saved');

    // Eligibility: add the pair with an override price, then clear it.
    await tools.search_doctor_service_eligibility({ doctor_slug: DOCTOR_SLUG, query: SERVICE_SLUG });
    await tools.prepare_doctor_service_draft({
      action: 'create', doctor_slug: DOCTOR_SLUG, service_slug: SERVICE_SLUG, price_egp: 250,
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-eligibility-draft"]') !== null, 'eligibility draft was not rendered');
    await clickButton('Confirm eligibility');
    await waitFor(async () => {
      const pair = await service.from('doctor_services').select('price_egp').eq('doctor_slug', DOCTOR_SLUG).eq('service_slug', SERVICE_SLUG).single();
      return !pair.error && pair.data.price_egp === 250;
    }, 'explicit eligibility confirmation did not add the pair with the override price');
    const pairAudit = await service.from('clinic_admin_audit').select('actor_user_id,action').eq('entity_id', `${DOCTOR_SLUG}/${SERVICE_SLUG}`);
    assert.ifError(pairAudit.error);
    assert.ok(pairAudit.data.some((row) => row.action === 'doctor_service.create' && row.actor_user_id === admin.userId), 'the eligibility create is audited for the confirming administrator');

    // Update the override to inherit the service price again (null override).
    await tools.search_doctor_service_eligibility({ doctor_slug: DOCTOR_SLUG, query: SERVICE_SLUG });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-eligibility-matches"]') !== null, 'eligibility matches were not refreshed');
    const eligibilitySection = uiBrowser.window.document.querySelector('[data-testid="staff-copilot-eligibility-matches"]');
    const eligibilityButton = [...eligibilitySection.querySelectorAll('button')].find((button) => button.textContent.includes(SERVICE_SLUG));
    assert.ok(eligibilityButton, 'eligibility match button not found');
    eligibilityButton.click();
    await harness.tick();
    await tools.prepare_doctor_service_draft({
      action: 'update', doctor_slug: DOCTOR_SLUG, service_slug: SERVICE_SLUG, price_egp: null,
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-eligibility-draft"]') !== null, 'eligibility update draft was not rendered');
    await clickButton('Confirm price update');
    await waitFor(async () => {
      const pair = await service.from('doctor_services').select('price_egp').eq('doctor_slug', DOCTOR_SLUG).eq('service_slug', SERVICE_SLUG).single();
      assert.ifError(pair.error);
      return pair.data.price_egp === null;
    }, 'clearing the override price was not saved');

    await admin.client.auth.signOut();
    await uiSupabase.auth.signOut();
    await closeUiHarness();
  });

  test('a receptionist copilot session cannot use the administrator catalog tools', async () => {
    const receptionist = await provision('tool-reception', 'receptionist');
    const harness = await startUiHarness(receptionist, 'receptionist', 'doctors');
    const { clickButton, mockElevenLabs } = harness;
    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    const tools = mockElevenLabs.getSessionOptions().clientTools;
    for (const [tool, parameters] of [
      ['search_admin_doctors', { query: DOCTOR_SLUG }],
      ['search_admin_services', { query: SERVICE_SLUG }],
      ['search_doctor_service_eligibility', { doctor_slug: DOCTOR_SLUG }],
    ]) {
      await assert.rejects(() => tools[tool](parameters), (error) => error.message === 'admin_access_required', `${tool} must be denied for a receptionist`);
    }
    await receptionist.client.auth.signOut();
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
