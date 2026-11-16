// Administrator finance and analytics summaries via the voice copilot
// (issue #187) against an isolated local Supabase stack. Read-only: every
// figure comes from the server-calculated `admin_clinic_analytics` and
// `admin_kpi_analytics` SECURITY DEFINER RPCs, which recheck
// `is_clinic_administrator()` per request, so receptionists, ordinary users,
// inactive staff, anonymous callers, and expired sessions are denied
// server-side. The tool payloads keep the booked appointment value family
// (price snapshots, issue #85) separate from the recorded ledger family
// (ADR-0005) and include no patient-identifying details.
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
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-copilot-password-187';
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const LEDGER_AMOUNT = 150;
const LEDGER_EXPENSE = 40;

describeLocal('staff copilot administrator finance and analytics on isolated Supabase', () => {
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
    uiEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), `issue187-copilot-env-${role}-`));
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

  const ledgerCleanup = async () => {
    await service.from('clinic_finance_entries').delete().like('description', `%${RUN_TAG}%`);
    await service.from('staff_members').delete().like('display_name', `Copilot %${RUN_TAG}%`);
  };

  const insertLedgerRow = async (kind, amount) => {
    const inserted = await service.from('clinic_finance_entries').insert({
      kind,
      amount,
      currency: 'EGP',
      entry_date: new Date().toISOString().slice(0, 10),
      category: kind === 'revenue' ? 'consultation' : 'supplies',
      description: `copilot-187-fixture-${RUN_TAG}-${kind}`,
      appointment_id: null,
    }).select('id, kind, amount');
    assert.ifError(inserted.error);
    return inserted.data[0];
  };

  before(async () => {
    assert.ok(isLoopback, 'test refuses non-loopback Supabase URLs');
    service = createClient(TEST_URL, SERVICE_KEY, { auth: { persistSession: false } });
    await ledgerCleanup();
  });  after(async () => {
    if (service) await ledgerCleanup();
    await closeUiHarness();
  });

  test('admin finance and analytics RPCs authorize per request and separate booked values from recorded ledger entries', async () => {
    await ledgerCleanup();
    const admin = await provision('admin', 'administrator');
    const receptionist = await provision('reception', 'receptionist');
    const ordinary = await provision('ordinary', null);
    const inactive = await provision('inactive-admin', 'administrator', false);

    const revenue = await insertLedgerRow('revenue', LEDGER_AMOUNT);
    const expense = await insertLedgerRow('expense', LEDGER_EXPENSE);
    assert.ok(revenue.id && expense.id);

    const from = '2026-01-01';
    const to = new Date().toISOString().slice(0, 10);
    const rpcArgs = { p_from_date: from, p_to_date: to, p_doctor: null, p_service: null, p_status: null };

    // Finance: recorded ledger totals only (no appointments exist, so the
    // booked snapshot family is zero — the two families never mix).
    const finance = await admin.client.rpc('admin_clinic_analytics', rpcArgs);
    assert.equal(finance.data?.ok, true, JSON.stringify(finance.error ?? finance.data).slice(0, 400));
    assert.equal(finance.data.finance.total_revenue, LEDGER_AMOUNT);
    assert.equal(finance.data.finance.total_expenses, LEDGER_EXPENSE);
    assert.equal(finance.data.finance.net_income, LEDGER_AMOUNT - LEDGER_EXPENSE);
    assert.equal(finance.data.booked_value.total_booked, 0);

    // KPIs: money reports snapshots and ledger as distinct families.
    const kpis = await admin.client.rpc('admin_kpi_analytics', rpcArgs);
    assert.equal(kpis.data?.ok, true, JSON.stringify(kpis.error ?? kpis.data).slice(0, 400));
    assert.equal(kpis.data.kpis.money.snapshots.booked_total, 0);
    assert.equal(kpis.data.kpis.money.ledger.revenue, LEDGER_AMOUNT);
    assert.equal(kpis.data.kpis.money.ledger.net, LEDGER_AMOUNT - LEDGER_EXPENSE);

    // Validation: inverted or missing dates are refused.
    for (const bad of [{ ...rpcArgs, p_to_date: '2025-12-31' }, { ...rpcArgs, p_from_date: null }]) {
      const refused = await admin.client.rpc('admin_kpi_analytics', bad);
      assert.equal(refused.data?.ok, false, JSON.stringify(bad));
      assert.equal(refused.data?.code, 'invalid_date_range');
    }
    const badStatus = await admin.client.rpc('admin_kpi_analytics', { ...rpcArgs, p_status: 'no_show' });
    assert.equal(badStatus.data?.code, 'invalid_status');

    // Filters echo and ledger figures ignore doctor/service/status filters.
    const filtered = await admin.client.rpc('admin_clinic_analytics', { ...rpcArgs, p_doctor: 'dr-nobody', p_status: 'completed' });
    assert.equal(filtered.data?.ok, true);
    assert.equal(filtered.data.filters.doctor, 'dr-nobody');
    assert.equal(filtered.data.finance.total_revenue, LEDGER_AMOUNT, 'ledger figures follow entry_date only');
    assert.ok(filtered.data.finance.filter_note, 'a filtered ledger read explains its filter scope');

    const filteredKpis = await admin.client.rpc('admin_kpi_analytics', { ...rpcArgs, p_doctor: 'dr-nobody' });
    assert.equal(filteredKpis.data?.ok, true);
    assert.equal(filteredKpis.data.kpis.money.ledger.revenue, LEDGER_AMOUNT, 'the KPI ledger family ignores the doctor filter');
    assert.ok(filteredKpis.data.kpis.money.ledger.filter_note, 'a filtered KPI ledger read explains its filter scope');

    // Per-request server-side authorization: receptionist, ordinary, and
    // inactive tokens are refused on both reads.
    for (const [name, args] of [['admin_clinic_analytics', rpcArgs], ['admin_kpi_analytics', rpcArgs]]) {
      const deniedReceptionist = await receptionist.client.rpc(name, args);
      assert.equal(deniedReceptionist.data?.ok, false, `${name} must refuse a receptionist`);
      assert.equal(deniedReceptionist.data?.code, 'forbidden');
      const deniedOrdinary = await ordinary.client.rpc(name, args);
      assert.equal(deniedOrdinary.data?.ok, false, `${name} must refuse an ordinary user`);
      assert.equal(deniedOrdinary.data?.code, 'forbidden');
      const deniedInactive = await inactive.client.rpc(name, args);
      assert.equal(deniedInactive.data?.ok, false, `${name} must refuse inactive staff`);
      assert.equal(deniedInactive.data?.code, 'forbidden');
      const anonymous = createClient(TEST_URL, ANON_KEY, { auth: { persistSession: false } });
      const deniedAnonymous = await anonymous.rpc(name, args);
      assert.ok(deniedAnonymous.error ?? deniedAnonymous.data?.code === 'forbidden', `anonymous callers cannot execute ${name}`);
    }

    // Expired (signed-out) sessions are refused too.
    await admin.client.auth.signOut();
    const expiredFinance = await admin.client.rpc('admin_clinic_analytics', rpcArgs);
    assert.ok(expiredFinance.error ?? expiredFinance.data?.code === 'forbidden', 'an expired session cannot read finance analytics');
    const expiredKpis = await admin.client.rpc('admin_kpi_analytics', rpcArgs);
    assert.ok(expiredKpis.error ?? expiredKpis.data?.code === 'forbidden', 'an expired session cannot read KPI analytics');

    await receptionist.client.auth.signOut();
    await ordinary.client.auth.signOut();
    await inactive.client.auth.signOut();
  });

  test('the administrator copilot summarizes finance and KPI reads without patient identifiers', async () => {
    await ledgerCleanup();
    const admin = await provision('summary-admin', 'administrator');
    await insertLedgerRow('revenue', LEDGER_AMOUNT);
    await insertLedgerRow('expense', LEDGER_EXPENSE);

    const harness = await startUiHarness(admin, 'administrator', 'analytics');
    const { clickButton, mockElevenLabs } = harness;
    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    const tools = mockElevenLabs.getSessionOptions().clientTools;

    const finance = JSON.parse(await tools.summarize_admin_finance({}));
    assert.equal(finance.source, 'admin_clinic_finance');
    assert.equal(finance.money.total_revenue, LEDGER_AMOUNT);
    assert.equal(finance.money.total_expenses, LEDGER_EXPENSE);
    assert.equal(finance.booked_value.total_booked, 0, 'no appointments exist, so the snapshot family is zero');
    assert.ok(finance.note.includes('cannot create or modify finance entries'), 'the payload states the read-only doctrine');
    const financeText = JSON.stringify(finance);
    assert.ok(!financeText.includes('patient_code') && !financeText.includes('full_name') && !financeText.includes('phone'), 'the finance payload carries no patient-identifying fields');

    const kpis = JSON.parse(await tools.summarize_admin_kpis({}));
    assert.equal(kpis.source, 'admin_kpi_analytics');
    assert.equal(kpis.money.ledger.revenue, LEDGER_AMOUNT);
    assert.equal(kpis.money.snapshots.booked_total, 0);
    assert.ok(kpis.attendance, 'the KPI payload carries the attendance family');
    const kpiText = JSON.stringify(kpis);
    assert.ok(!kpiText.includes('patient_code') && !kpiText.includes('full_name') && !kpiText.includes('phone'), 'the KPI payload carries no patient-identifying fields');

    // Filters are accepted and echoed; an unsupported field is refused.
    const filtered = JSON.parse(await tools.summarize_admin_finance({
      date_from: '2026-01-01', date_to: new Date().toISOString().slice(0, 10), doctor: 'dr-nobody', status: 'completed',
    }));
    assert.equal(filtered.filters.doctor, 'dr-nobody');
    assert.equal(filtered.money.total_revenue, LEDGER_AMOUNT, 'ledger totals follow entry_date even under doctor/status filters');
    assert.ok(filtered.money.filter_note, 'a filtered finance summary surfaces the ledger filter note');
    await assert.rejects(() => tools.summarize_admin_finance({ kind: 'revenue' }), (error) => error.message === 'unsupported_dashboard_field');
    await assert.rejects(() => tools.summarize_admin_kpis({ status: 'no_show' }), (error) => error.message === 'invalid_dashboard_filters');

    await admin.client.auth.signOut();
    await uiSupabase.auth.signOut();
    await closeUiHarness();
  });

  test('a receptionist copilot session cannot use the administrator finance and analytics tools', async () => {
    await ledgerCleanup();
    const receptionist = await provision('tool-reception', 'receptionist');
    const harness = await startUiHarness(receptionist, 'receptionist', 'analytics');
    const { clickButton, mockElevenLabs } = harness;
    await clickButton('Open copilot');
    await clickButton('Start voice assistant');
    const tools = mockElevenLabs.getSessionOptions().clientTools;
    for (const [tool, parameters] of [
      ['summarize_admin_finance', {}],
      ['summarize_admin_finance', { date_from: '2026-01-01', date_to: '2026-12-31' }],
      ['summarize_admin_kpis', {}],
      ['summarize_admin_kpis', { status: 'completed' }],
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
