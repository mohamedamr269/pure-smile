// Administrator schedule management via the voice copilot (issue #186)
// against an isolated local Supabase stack. The copilot may read a doctor's
// recurring weekly hours and dated schedule exceptions and prepare editable
// drafts, but every write happens only after the administrator confirms in
// the page, and each write re-runs the existing `admin_*` SECURITY DEFINER
// RPCs, which recheck `is_clinic_administrator()` server-side, revalidate
// the time ranges/overlaps/exception rules/doctor identity, and stamp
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
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-186';
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const DOCTOR_SLUG = `dr-schedule-186-${RUN_TAG}`;
const WEEKDAY_SUNDAY = 0;
const WINDOW = { weekday: WEEKDAY_SUNDAY, starts_at_local: '09:00', ends_at_local: '17:00' };
const CLOSURE_DATE = '2031-12-25';
const ADJUSTED_DATE = '2031-12-26';

describeLocal('staff copilot administrator schedule flows on isolated Supabase', () => {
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
    uiEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), `issue186-copilot-env-${role}-`));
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

  const scheduleCleanup = async () => {
    // Cascades remove doctor_weekly_hours and schedule_exceptions rows.
    await service.from('doctors').delete().eq('slug', DOCTOR_SLUG);
    await service.from('clinic_admin_audit').delete().like('entity_id', `%${RUN_TAG}%`);
  };

  before(async () => {
    assert.ok(isLoopback, 'test refuses non-loopback Supabase URLs');
    service = createClient(TEST_URL, SERVICE_KEY, { auth: { persistSession: false } });
    await scheduleCleanup();
  });

  after(async () => {
    if (service) await scheduleCleanup();
    await closeUiHarness();
  });

  test('administrator schedule RPCs validate windows and exceptions, authorize writes, and deny receptionist, ordinary, inactive, and anonymous callers', async () => {
    const admin = await provision('admin', 'administrator');
    const receptionist = await provision('reception', 'receptionist');
    const ordinary = await provision('ordinary', null);
    const inactive = await provision('inactive-admin', 'administrator', false);

    const createdDoctor = await admin.client.rpc('admin_create_doctor', { p_patch: {
      slug: DOCTOR_SLUG, name_ar: 'د. تجربة ١٨٦', name_en: 'Dr. Schedule 186',
      specialty_ar: 'تقويم', specialty_en: 'Orthodontics', is_active: true,
    } });
    assert.equal(createdDoctor.data?.ok, true, JSON.stringify(createdDoctor.error ?? createdDoctor.data));

    // Read: the snapshot is empty before any write.
    const listedEmpty = await admin.client.rpc('admin_list_weekly_hours', { p_doctor: DOCTOR_SLUG });
    assert.equal(listedEmpty.data?.ok, true);
    assert.deepEqual(listedEmpty.data.weekly_hours, []);
    assert.equal(listedEmpty.data.doctor, DOCTOR_SLUG);

    // Write: one recurring window is stored and audited.
    const added = await admin.client.rpc('admin_add_weekly_hours', { p_doctor: DOCTOR_SLUG, p_patch: WINDOW });
    assert.equal(added.data?.ok, true, JSON.stringify(added.error ?? added.data));
    assert.equal(added.data.weekly_hours.length, 1);
    assert.equal(added.data.weekly_hours[0].starts_at_local, '09:00');
    assert.equal(added.data.weekly_hours[0].ends_at_local, '17:00');
    const storedWindow = await service.from('doctor_weekly_hours').select('weekday,starts_at_local,ends_at_local').eq('doctor_slug', DOCTOR_SLUG).single();
    assert.ifError(storedWindow.error);
    assert.equal(storedWindow.data.weekday, WEEKDAY_SUNDAY);

    // Revalidation: overlapping windows are refused; adjacent ones are not.
    const overlapped = await admin.client.rpc('admin_add_weekly_hours', {
      p_doctor: DOCTOR_SLUG, p_patch: { weekday: WEEKDAY_SUNDAY, starts_at_local: '16:00', ends_at_local: '18:00' },
    });
    assert.equal(overlapped.data?.ok, false, 'an overlapping window must be refused');
    assert.equal(overlapped.data?.code, 'overlapping_window');
    const adjacent = await admin.client.rpc('admin_add_weekly_hours', {
      p_doctor: DOCTOR_SLUG, p_patch: { weekday: WEEKDAY_SUNDAY, starts_at_local: '17:00', ends_at_local: '19:00' },
    });
    assert.equal(adjacent.data?.ok, true, JSON.stringify(adjacent.data));

    // Server-side validators: bad weekday, time format, inverted window, unknown field.
    for (const [patch, code] of [
      [{ weekday: 7, starts_at_local: '09:00', ends_at_local: '10:00' }, 'invalid_weekday'],
      [{ weekday: WEEKDAY_SUNDAY, starts_at_local: '9:00', ends_at_local: '10:00' }, 'invalid_time'],
      [{ weekday: WEEKDAY_SUNDAY, starts_at_local: '10:00', ends_at_local: '09:00' }, 'invalid_window'],
      [{ weekday: WEEKDAY_SUNDAY, starts_at_local: '09:00', ends_at_local: '10:00', reason_en: 'x' }, 'unknown_field'],
    ]) {
      const denied = await admin.client.rpc('admin_add_weekly_hours', { p_doctor: DOCTOR_SLUG, p_patch: patch });
      assert.equal(denied.data?.ok, false, JSON.stringify(patch));
      assert.equal(denied.data?.code, code, JSON.stringify(patch));
    }
    const unknownDoctor = await admin.client.rpc('admin_add_weekly_hours', { p_doctor: `dr-none-${RUN_TAG}`, p_patch: WINDOW });
    assert.equal(unknownDoctor.data?.ok, false);
    assert.equal(unknownDoctor.data?.code, 'not_found');

    // Delete one of the two windows; deleting it again is not idempotent.
    const snapshot = await admin.client.rpc('admin_list_weekly_hours', { p_doctor: DOCTOR_SLUG });
    const target = (snapshot.data.weekly_hours ?? []).find((row) => row.starts_at_local === '17:00');
    assert.ok(target);
    const removed = await admin.client.rpc('admin_delete_weekly_hours', { p_doctor: DOCTOR_SLUG, p_id: target.id });
    assert.equal(removed.data?.ok, true, JSON.stringify(removed.data));
    const removedAgain = await admin.client.rpc('admin_delete_weekly_hours', { p_doctor: DOCTOR_SLUG, p_id: target.id });
    assert.equal(removedAgain.data?.ok, false);
    assert.equal(removedAgain.data?.code, 'not_found');

    // Schedule exceptions: a full-day closure takes no window.
    const closure = await admin.client.rpc('admin_set_schedule_exception', {
      p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE, p_patch: { kind: 'closed', reason_en: 'Leave', reason_ar: 'عطلة' },
    });
    assert.equal(closure.data?.ok, true, JSON.stringify(closure.error ?? closure.data));
    assert.equal(closure.data.exception.kind, 'closed');
    assert.equal(closure.data.exception.starts_at_local, null);
    assert.equal(closure.data.exception.reason_en, 'Leave');

    // An adjusted-hours exception on another date carries a validated window.
    const adjusted = await admin.client.rpc('admin_set_schedule_exception', {
      p_doctor: DOCTOR_SLUG, p_date: ADJUSTED_DATE, p_patch: { kind: 'hours', starts_at_local: '10:00', ends_at_local: '14:00' },
    });
    assert.equal(adjusted.data?.ok, true, JSON.stringify(adjusted.data));
    assert.equal(adjusted.data.exception.starts_at_local, '10:00');

    // Upsert replaces the same date; invalid rules are refused again.
    const replaced = await admin.client.rpc('admin_set_schedule_exception', {
      p_doctor: DOCTOR_SLUG, p_date: ADJUSTED_DATE, p_patch: { kind: 'closed' },
    });
    assert.equal(replaced.data?.ok, true, JSON.stringify(replaced.data));
    assert.equal(replaced.data.exception.kind, 'closed');
    for (const [patch, code] of [
      [{ kind: 'closed', starts_at_local: '09:00' }, 'invalid_window'],
      [{ kind: 'leave' }, 'invalid_kind'],
      [{ kind: 'hours', starts_at_local: '14:00', ends_at_local: '10:00' }, 'invalid_window'],
      [{ kind: 'hours', starts_at_local: '9:00', ends_at_local: '10:00' }, 'invalid_time'],
      [{ kind: 'closed', reason_en: 'x'.repeat(501) }, 'invalid_reason'],
      [{ kind: 'closed', nope: 1 }, 'unknown_field'],
    ]) {
      const denied = await admin.client.rpc('admin_set_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE, p_patch: patch });
      assert.equal(denied.data?.ok, false, JSON.stringify(patch));
      assert.equal(denied.data?.code, code, JSON.stringify(patch));
    }
    const badDate = await admin.client.rpc('admin_set_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: null, p_patch: { kind: 'closed' } });
    assert.equal(badDate.data?.code, 'invalid_date');

    // Deleting an exception; deleting it again is refused.
    const deletedException = await admin.client.rpc('admin_delete_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: ADJUSTED_DATE });
    assert.equal(deletedException.data?.ok, true, JSON.stringify(deletedException.data));
    const deletedAgain = await admin.client.rpc('admin_delete_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: ADJUSTED_DATE });
    assert.equal(deletedAgain.data?.ok, false);
    assert.equal(deletedAgain.data?.code, 'not_found');

    // Every schedule write is attributed to the confirming administrator.
    const audit = await service.from('clinic_admin_audit').select('actor_user_id,action,entity_type').like('entity_id', `%${RUN_TAG}%`);
    assert.ifError(audit.error);
    for (const action of ['weekly_hours.create', 'weekly_hours.delete', 'schedule_exception.set', 'schedule_exception.delete']) {
      const rows = audit.data.filter((row) => row.action === action);
      assert.ok(rows.length > 0, `${action} must be audited`);
      for (const row of rows) assert.equal(row.actor_user_id, admin.userId, `${action} attribution is the confirming administrator`);
    }

    // Non-administrators are denied on every schedule read and write.
    for (const [name, args] of [
      ['admin_list_weekly_hours', { p_doctor: DOCTOR_SLUG }],
      ['admin_list_schedule_exceptions', { p_doctor: DOCTOR_SLUG }],
      ['admin_add_weekly_hours', { p_doctor: DOCTOR_SLUG, p_patch: WINDOW }],
      ['admin_delete_weekly_hours', { p_doctor: DOCTOR_SLUG, p_id: '00000000-0000-0000-0000-000000000000' }],
      ['admin_set_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE, p_patch: { kind: 'closed' } }],
      ['admin_delete_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE }],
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
      ['admin_list_weekly_hours', { p_doctor: DOCTOR_SLUG }],
      ['admin_list_schedule_exceptions', { p_doctor: DOCTOR_SLUG }],
      ['admin_add_weekly_hours', { p_doctor: DOCTOR_SLUG, p_patch: WINDOW }],
      ['admin_delete_weekly_hours', { p_doctor: DOCTOR_SLUG, p_id: '00000000-0000-0000-0000-000000000000' }],
      ['admin_set_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE, p_patch: { kind: 'closed' } }],
      ['admin_delete_schedule_exception', { p_doctor: DOCTOR_SLUG, p_date: CLOSURE_DATE }],
    ]) {
      const deniedAnonymous = await anonymous.rpc(name, args);
      assert.ok(deniedAnonymous.error, `anonymous callers cannot execute ${name}`);
    }

    // An expired (signed-out) administrator session is refused too: the RPC
    // sees no authenticated caller and fails closed.
    await admin.client.auth.signOut();
    const expiredWrite = await admin.client.rpc('admin_add_weekly_hours', { p_doctor: DOCTOR_SLUG, p_patch: WINDOW });
    assert.ok(expiredWrite.error ?? expiredWrite.data?.code === 'forbidden', 'an expired session cannot write schedule RPCs');
    const expiredRead = await admin.client.rpc('admin_list_weekly_hours', { p_doctor: DOCTOR_SLUG });
    assert.ok(expiredRead.error ?? expiredRead.data?.code === 'forbidden', 'an expired session cannot read schedule RPCs');

    await receptionist.client.auth.signOut();
    await ordinary.client.auth.signOut();
    await inactive.client.auth.signOut();
    // Leave a clean slate for the UI-harness test: the doctor is recreated there.
    await scheduleCleanup();
  });

  test('the administrator copilot prepares schedule drafts and saves them only on explicit confirmation', async () => {
    const admin = await provision('draft-admin', 'administrator');
    const createdDoctor = await admin.client.rpc('admin_create_doctor', { p_patch: {
      slug: DOCTOR_SLUG, name_ar: 'د. تجربة ١٨٦', name_en: 'Dr. Schedule 186',
      specialty_ar: 'تقويم', specialty_en: 'Orthodontics', is_active: true,
    } });
    assert.equal(createdDoctor.data?.ok, true, JSON.stringify(createdDoctor.error ?? createdDoctor.data));

    const harness = await startUiHarness(admin, 'administrator', 'weekly');
    const { waitFor, clickButton, mockElevenLabs } = harness;
    const storedWindows = async () => {
      const query = await service.from('doctor_weekly_hours').select('weekday,starts_at_local,ends_at_local').eq('doctor_slug', DOCTOR_SLUG).order('starts_at_local');
      assert.ifError(query.error);
      return query.data;
    };
    const storedExceptions = async () => {
      const query = await service.from('schedule_exceptions').select('exception_date,kind,starts_at_local,ends_at_local,reason_ar,reason_en').eq('doctor_slug', DOCTOR_SLUG);
      assert.ifError(query.error);
      return query.data;
    };

    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    await waitFor(() => mockElevenLabs.getSessionOptions()?.clientTools, 'mock agent session did not connect');
    const tools = mockElevenLabs.getSessionOptions().clientTools;

    // Weekly hours: search, prepare a create draft, discard, then confirm.
    const searchedHours = JSON.parse(await tools.search_admin_weekly_hours({ doctor_slug: DOCTOR_SLUG }));
    assert.deepEqual(searchedHours.weekly_hours, []);
    await tools.prepare_weekly_hours_draft({ action: 'create', doctor_slug: DOCTOR_SLUG, ...WINDOW });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-weekly-hours-draft"]') !== null, 'weekly-hours draft was not rendered');
    assert.equal((await storedWindows()).length, 0, 'preparing a create draft has no database side effect');

    await clickButton('Discard draft');
    assert.equal((await storedWindows()).length, 0, 'discarding the draft leaves weekly hours unchanged');

    await tools.prepare_weekly_hours_draft({ action: 'create', doctor_slug: DOCTOR_SLUG, ...WINDOW });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-weekly-hours-draft"]') !== null, 'second weekly-hours draft was not rendered');
    await clickButton('Confirm window');
    await waitFor(async () => (await storedWindows()).length === 1, 'explicit weekly-hours confirmation did not store the window');
    const hoursAudit = await service.from('clinic_admin_audit').select('actor_user_id,action').like('entity_id', `${DOCTOR_SLUG}/%`);
    assert.ifError(hoursAudit.error);
    assert.ok(hoursAudit.data.some((row) => row.action === 'weekly_hours.create' && row.actor_user_id === admin.userId), 'the weekly-hours create is audited for the confirming administrator');

    // A conflicting window is refused at confirmation with a visible error.
    await tools.prepare_weekly_hours_draft({
      action: 'create', doctor_slug: DOCTOR_SLUG, weekday: WEEKDAY_SUNDAY, starts_at_local: '16:00', ends_at_local: '18:00',
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-weekly-hours-draft"]') !== null, 'conflicting weekly-hours draft was not rendered');
    await clickButton('Confirm window');
    await waitFor(() => uiBrowser.window.document.querySelector('[role="alert"]')?.textContent.includes('overlap'), 'the overlapping window was not reported as an error');
    const alertCount = (await storedWindows()).length;
    assert.equal(alertCount, 1, 'a rejected window must not be stored');

    // Delete draft: prepared from the searched snapshot, confirmed in-page.
    await tools.search_admin_weekly_hours({ doctor_slug: DOCTOR_SLUG });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-weekly-hours-matches"]') !== null, 'weekly-hours matches were not rendered');
    await tools.prepare_weekly_hours_draft({
      action: 'delete', weekday: WEEKDAY_SUNDAY, starts_at_local: '09:00', ends_at_local: '17:00',
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-weekly-hours-draft"]') !== null, 'weekly-hours delete draft was not rendered');
    await clickButton('Confirm window removal');
    await waitFor(async () => (await storedWindows()).length === 0, 'explicit weekly-hours removal confirmation did not delete the window');

    // Schedule exceptions: a full-day closure, then adjusted hours, then delete.
    const searchedExceptions = JSON.parse(await tools.search_admin_schedule_exceptions({ doctor_slug: DOCTOR_SLUG }));
    assert.deepEqual(searchedExceptions.exceptions, []);
    await tools.prepare_schedule_exception_draft({
      action: 'set', doctor_slug: DOCTOR_SLUG, exception_date: CLOSURE_DATE, kind: 'closed', reason_en: 'Leave', reason_ar: 'عطلة',
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-schedule-exception-draft"]') !== null, 'schedule-exception draft was not rendered');
    await clickButton('Confirm exception');
    await waitFor(async () => {
      const rows = await storedExceptions();
      return rows.some((row) => row.exception_date === CLOSURE_DATE && row.kind === 'closed' && row.reason_en === 'Leave' && row.starts_at_local === null);
    }, 'explicit exception confirmation did not store the closure');

    // An inverted window is refused before any write.
    await assert.rejects(
      () => tools.prepare_schedule_exception_draft({
        action: 'set', doctor_slug: DOCTOR_SLUG, exception_date: ADJUSTED_DATE, kind: 'hours', starts_at_local: '14:00', ends_at_local: '10:00',
      }),
      (error) => error.message === 'invalid_window',
      'an inverted adjusted-hours window must be refused at prepare time',
    );
    await tools.prepare_schedule_exception_draft({
      action: 'set', doctor_slug: DOCTOR_SLUG, exception_date: ADJUSTED_DATE, kind: 'hours', starts_at_local: '10:00', ends_at_local: '14:00', reason_en: 'Short day',
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-schedule-exception-draft"]') !== null, 'adjusted-hours draft was not rendered');
    await clickButton('Confirm exception');
    await waitFor(async () => {
      const rows = await storedExceptions();
      return rows.some((row) => row.exception_date === ADJUSTED_DATE && row.kind === 'hours' && row.starts_at_local.startsWith('10:00'));
    }, `explicit adjusted-hours confirmation did not store the exception. Panel: ${uiBrowser.window.document.body.textContent.slice(0, 1500)}`);

    const exceptionAudit = await service.from('clinic_admin_audit').select('actor_user_id,action').like('entity_id', `${DOCTOR_SLUG}/%`);
    assert.ifError(exceptionAudit.error);
    assert.ok(exceptionAudit.data.some((row) => row.action === 'schedule_exception.set' && row.actor_user_id === admin.userId), 'the exception set is audited for the confirming administrator');

    await tools.search_admin_schedule_exceptions({ doctor_slug: DOCTOR_SLUG });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-schedule-exception-matches"]') !== null, 'schedule-exception matches were not rendered');
    await tools.prepare_schedule_exception_draft({
      action: 'delete', doctor_slug: DOCTOR_SLUG, exception_date: CLOSURE_DATE,
    });
    await waitFor(() => uiBrowser.window.document.querySelector('[data-testid="staff-copilot-schedule-exception-draft"]') !== null, 'exception delete draft was not rendered');
    await clickButton('Confirm exception removal');
    await waitFor(async () => {
      const rows = await storedExceptions();
      return rows.length === 1 && rows[0].exception_date === ADJUSTED_DATE;
    }, 'explicit exception deletion confirmation did not remove the closure');

    await admin.client.auth.signOut();
    await uiSupabase.auth.signOut();
    await closeUiHarness();
  });

  test('a receptionist copilot session cannot use the schedule tools', async () => {
    const receptionist = await provision('tool-reception', 'receptionist');
    const harness = await startUiHarness(receptionist, 'receptionist', 'weekly');
    const { clickButton, mockElevenLabs } = harness;
    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    const tools = mockElevenLabs.getSessionOptions().clientTools;
    for (const [tool, parameters] of [
      ['search_admin_weekly_hours', { doctor_slug: DOCTOR_SLUG }],
      ['prepare_weekly_hours_draft', { action: 'create', doctor_slug: DOCTOR_SLUG, ...WINDOW }],
      ['search_admin_schedule_exceptions', { doctor_slug: DOCTOR_SLUG }],
      ['prepare_schedule_exception_draft', { action: 'set', doctor_slug: DOCTOR_SLUG, exception_date: CLOSURE_DATE, kind: 'closed' }],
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
