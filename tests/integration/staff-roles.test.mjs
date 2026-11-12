// Rendered role-workflow integration test for issue #11, extended for issue #15:
// "Provision showcase roles and add reusable patient records".
//
// THE SEAM UNDER TEST IS THE RENDERED STAFF PANEL plus the exact API calls
// its role users could make directly. This suite mounts the actual Staff
// page in isolated in-process browsers (jsdom) against one verified isolated
// local Supabase stack and drives the VISIBLE role boundaries:
//   * Rendered sign-in for both showcase roles; the server-provisioned
//     staff_members.role drives what each panel renders AND what the same
//     session may do through the raw API.
//   * Receptionist: only the shared appointment workflow (roster, patient
//     search, status actions) renders; administration tabs do not exist on
//     the page for this role, and direct API attempts to administer
//     doctors/services/schedules are refused by RLS — hiding controls alone
//     is explicitly NOT the boundary under test.
//   * Administrator: every tab renders and the role performs receptionist
//     workflows (patient search) and administration (duration/buffer save,
//     eligibility pill, weekly-hours publish) through the rendered controls.
//   * Anonymous visitors: can still book through the public RPC only, can
//     never read patient/appointment/schedule data, and a raw self-registered
//     auth user can neither add themselves to the roster nor self-assign a
//     role.
//
// ISOLATION CONTRACT (identical in spirit to schedule-to-booking.test.mjs):
//   * The stack URL must resolve to a loopback host; a hosted or malformed
//     URL makes the suite fail before creating a single client. Only the
//     SUPABASE_TEST_* variables are read (never .env.local, never a hosted
//     project — this suite refuses to touch any remote Supabase project).
//   * Vite dev servers render the pages with a UNIQUE, EMPTY temporary
//     envDir; only the harness-provided VITE_SUPABASE_URL /
//     VITE_SUPABASE_ANON_KEY reach the app.
//   * One JSDOM browser + one Vite server per showcase role (receptionist /
//     administrator), each with its own auth storage, exactly like
//     independent browser tabs.
//   * FIXTURE DATA IS APPROVED SYNTHETIC CONTENT: a uniquely named synthetic
//     doctor and service (run tag in every slug) created fresh by this
//     suite, two showcase-role auth accounts and one raw signup under
//     uniquer per-run e-mails, and unique per-run phone prefixes. No real
//     patient data is used; no notification channel is touched anywhere
//     (e-mail is never sent in tests).
//   * STATE PRESERVATION: everything this suite creates is removed in
//     `after()` even on failure, followed by a zero-leftover verification.
//     No pre-existing row is ever updated or deleted.
//   * Residual limitation: after an abrupt process crash mid-suite cleanup
//     cannot run; leftovers remain findable via the run tag / phone prefix /
//     clinic-test.local e-mail marker but are not self-healing.
//
// Configuration (environment variables — isolated local stack ONLY):
//   SUPABASE_TEST_URL            - e.g. http://127.0.0.1:54321 from `supabase start`
//   SUPABASE_TEST_SERVICE_KEY    - that stack's service key
//   SUPABASE_TEST_ANON_KEY       - that stack's anon/publishable key
//   SUPABASE_TEST_STAFF_PASSWORD - password for the accounts created by the suite
//   SUPABASE_TEST_MAILPIT_URL    - that stack's local Mailpit URL (no-send assertion)
//
// If the configuration is missing, the suite is reported as skipped — per
// the project gate it is never a silent pass, and it never substitutes a
// production project.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createServer as createViteServer } from 'vite';
import { clinicAnalyticsExportRows, exportClinicAnalytics } from '../../src/lib/clinicAnalyticsExport.ts';

const STACK_URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';
const MAILPIT_URL = process.env.SUPABASE_TEST_MAILPIT_URL;

const tested = Boolean(STACK_URL && SERVICE_KEY && ANON_KEY);

// The stack must be confirmed isolated BEFORE its credentials are used:
// only a loopback host is accepted. A malformed or hosted URL fails closed.
let loopbackHost = false;
if (tested) {
  try {
    loopbackHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(
      new globalThis.URL(STACK_URL).hostname,
    );
  } catch {
    loopbackHost = false;
  }
}

const CAIRO_TZ = 'Africa/Cairo';
const cairoToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().split('T')[0];
};

const describeOrNever = tested && loopbackHost ? describe : describe.skip;

describeOrNever('receptionist/administrator showcase roles (issue #11) on isolated Supabase', () => {
  let service;             // operator provisioning (service role, isolated stack)
  let adminServer;         // Vite/SSR rendering the staff page as the administrator
  let recepServer;         // Vite/SSR rendering the staff page as the receptionist
  let adminBrowser;        // jsdom browser rendering the administrator page
  let recepBrowser;        // jsdom browser rendering the receptionist page
  let adminEnvDir = null;
  let recepEnvDir = null;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  // Explicit, approved fixture configuration (never defaults, never coalesced).
  const DURATION_MINUTES = 30;
  const BUFFER_MINUTES = 10;
  const BASE_PRICE_EGP = 50;
  const WINDOW_START = '09:00';
  const WINDOW_END = '17:00';

  // Per-run unique identifiers (see ISOLATION CONTRACT).
  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const DOCTOR = `dr-issue11-${RUN_TAG}`;
  const ALTERNATE_DOCTOR = `dr-issue16-alt-${RUN_TAG}`;
  const ADMIN_CREATED_DOCTOR = `dr-issue11-admin-${RUN_TAG}`;
  const RENDERED_DOCTOR = `dr-issue14-rendered-${RUN_TAG}`;
  const DOCTOR_NAME = `Dr. Test Eleven ${RUN_TAG}`;
  const RENDERED_DOCTOR_NAME = `Dr. Rendered Fourteen ${RUN_TAG}`;
  const SERVICE = `svc-issue11-${RUN_TAG}`;
  const ALTERNATE_SERVICE = `svc-issue16-alt-${RUN_TAG}`;
  const SERVICE_NAME = `Test Service Eleven ${RUN_TAG}`;
  const ALTERNATE_SERVICE_NAME = `Test Service Issue 16 ${RUN_TAG}`;
  const PATIENT_NAME = `Issue 11 Patient ${RUN_TAG}`;
  const PATIENT_EMAIL = `issue11-patient-${RUN_TAG}@clinic-test.local`;
  const PHONE_PREFIX = `+2010${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const STORED_PHONE_PREFIX = `0${PHONE_PREFIX.replace(/\D/g, '').slice(2)}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const STORED_FIXTURE_PHONE = (n) => `${STORED_PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const RECEPTION_EMAIL = `issue11-reception-${RUN_TAG}@clinic-test.local`;
  const ADMIN_EMAIL = `issue11-admin-${RUN_TAG}@clinic-test.local`;
  const SIGNUP_EMAIL = `issue11-signup-${RUN_TAG}@clinic-test.local`;

  const createdUserIds = [];
  const financeEntryIds = [];
  const suiteErrors = [];
  /** The admin-published target day, chosen dynamically in Cairo. */
  let targetDay = null;
  let targetWeekday = null;
  let bookedAppointmentId = null;
  let bookedStart = null;
  let mailpitMessageBaseline = null;

  const readMailpitMessageCount = async () => {
    assert.ok(MAILPIT_URL, 'SUPABASE_TEST_MAILPIT_URL must point to the isolated local Mailpit instance');
    const host = new globalThis.URL(MAILPIT_URL).hostname;
    assert.ok(['localhost', '127.0.0.1', '[::1]', '::1'].includes(host), 'Mailpit test URL must be loopback');
    const response = await fetch(`${MAILPIT_URL.replace(/\/$/, '')}/api/v1/messages`);
    assert.equal(response.ok, true, 'isolated Mailpit API is available for no-notification verification');
    const payload = await response.json();
    assert.equal(typeof payload.total, 'number', 'Mailpit returns a total message count');
    return payload.total;
  };

  // -----------------------------------------------------------------------
  // jsdom browser plumbing (same pattern as schedule-to-booking.test.mjs):
  // two persistent per-role windows; exactly one is "active" while its page
  // is being rendered or driven.
  // -----------------------------------------------------------------------
  const GLOBAL_DOM_KEYS = [
    'window', 'document', 'navigator', 'location', 'history',
    'localStorage', 'sessionStorage',
    'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
    'HTMLButtonElement', 'HTMLAnchorElement',
    'Node', 'Element',
    'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'InputEvent',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver',
    'screen', 'Image',
  ];
  const savedGlobals = new Map();

  const activateGlobals = (browser) => {
    for (const key of GLOBAL_DOM_KEYS) {
      if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: browser.dom.window[key],
      });
    }
  };

  const makeBrowser = (server, url) => {
    const dom = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
      url,
      pretendToBeVisual: true,
    });
    const window = dom.window;
    // English UI everywhere: deterministic visible-text assertions.
    window.localStorage.setItem('clinic-language', 'en');
    const browser = {
      dom, window, server,
      container: window.document.getElementById('root'),
      root: null,
      async render(pagePath) {
        // Fresh mount each time: the panel reads its own staff row on mount.
        activateGlobals(browser);
        const { createRoot } = await import('react-dom/client');
        if (browser.root) {
          browser.root.unmount();
          browser.root = null;
          browser.container.innerHTML = '';
        }
        const [pageMod, langMod, routerMod] = await Promise.all([
          server.ssrLoadModule(pagePath),
          server.ssrLoadModule('/src/lib/language.tsx'),
          server.ssrLoadModule('react-router-dom'),
        ]);
        const el = React.createElement(
          langMod.LanguageProvider,
          null,
          React.createElement(routerMod.MemoryRouter, null, React.createElement(pageMod.default)),
        );
        browser.root = createRoot(browser.container);
        browser.root.render(el);
        await tick(60);
      },
      close() {
        if (browser.root) {
          try { browser.root.unmount(); } catch { /* already torn down */ }
        }
        window.close();
      },
    };
    return browser;
  };

  // -----------------------------------------------------------------------
  // Visible-control driving helpers: only read what a human reads.
  // -----------------------------------------------------------------------
  const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const textOf = (browser) =>
    (browser.window.document.body?.textContent ?? '').replace(/\s+/g, ' ');

  const waitForText = async (browser, text, { timeout = 15_000, absent = false } = {}) => {
    const deadline = Date.now() + timeout;
    const needle = text.replace(/\s+/g, ' ');
    for (;;) {
      const page = textOf(browser);
      if (page.includes(needle) !== absent) return;
      if (Date.now() > deadline) {
        throw new Error(
          `${absent ? 'expected the text to disappear' : 'waitForText timed out'}: "${text}"\n`
            + `--- visible page text ---\n${page.slice(0, 3000)}`,
        );
      }
      await tick(30);
    }
  };

  const findButton = (browser, matcher) => {
    const buttons = [...browser.window.document.querySelectorAll('button')];
    if (typeof matcher === 'string') {
      return buttons.filter((b) => b.textContent.replace(/\s+/g, ' ').includes(matcher));
    }
    return buttons.filter(matcher);
  };

  const expectButton = (browser, matcher, why) => {
    const found = findButton(browser, matcher);
    assert.ok(found.length > 0, `button not found (${why})`);
    return found[0];
  };

  const waitForButton = async (browser, matcher, why, timeout = 10_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = findButton(browser, matcher);
      if (found.length) return found[0];
      await tick(25);
    }
    assert.fail(`button did not render (${why})`);
  };

  const waitForWorkflow = async (browser) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const dialog = browser.window.document.querySelector('[data-testid="staff-appointment-workflow"]');
      if (dialog) return dialog;
      await tick(25);
    }
    assert.fail('staff appointment workflow did not render');
  };

  const waitForWorkflowClosed = async (browser) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!browser.window.document.querySelector('[data-testid="staff-appointment-workflow"]')) return;
      await tick(25);
    }
    assert.fail('staff appointment workflow did not close after save');
  };

  const press = (browser, matcher, why) => {
    const button = expectButton(browser, matcher, why);
    assert.ok(!button.disabled, `button must be enabled (${why})`);
    button.dispatchEvent(new browser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    return button;
  };

  /** Controlled-element value change, exactly what a user typing does. */
  const setValue = (browser, el, value) => {
    const window = browser.window;
    const proto = el.tagName === 'SELECT'
      ? window.HTMLSelectElement.prototype
      : el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    el.dispatchEvent(new window.Event('change', { bubbles: true }));
  };

  const inputByType = (browser, type, n = 0) => {
    const inputs = [...browser.window.document.querySelectorAll(`input[type="${type}"]`)];
    assert.ok(inputs.length > n, `input[type=${type}] #${n} not found`);
    return inputs[n];
  };

  const patientRecordSearch = (browser, language = 'en') => {
    const ariaLabel = language === 'ar'
      ? 'بحث برقم الهاتف أو معرّف المريض أو الاسم أو البريد الإلكتروني'
      : 'Search by phone, patient ID, name, or email';
    const input = browser.window.document.querySelector(`input[aria-label="${ariaLabel}"]`);
    assert.ok(input, 'patient-record search input is rendered');
    return input;
  };

  const healthCheck = async () =>
    fetch(`${STACK_URL}/auth/v1/health`).then((r) => r.status);

  /**
   * Rendered appointment actions are row-scoped: locate the roster table row
   * that contains our uniquely-named fixture patient, then the action button
   * with the given title inside it — exactly what a human scans for.
   */
  const fixtureRowButton = (browser, title, patientName, { required = true } = {}) => {
    const rows = [...browser.window.document.querySelectorAll('tr')];
    const row = rows.find((r) => r.textContent.includes(patientName));
    if (!row) {
      if (!required) return null;
      throw new Error(`roster row for ${patientName} not rendered`);
    }
    const button = [...row.querySelectorAll('button')].find((b) => b.getAttribute('title') === title);
    if (!button && required) throw new Error(`"${title}" button not rendered on the fixture row`);
    return button ?? null;
  };

  // Each rendered service card contains the service slug, three number
  // inputs (duration, buffer, base EGP price) and a Save button; located by
  // walking up from its slug text — mirroring what a user visually scans.
  const findServiceCard = (browser, slug) => {
    const spans = [...browser.window.document.querySelectorAll('span')];
    const slugSpan = spans.find((s) => s.textContent.trim() === slug);
    if (!slugSpan) return null;
    let node = slugSpan.parentElement;
    while (node && node !== browser.window.document.body) {
      if (
        node.querySelectorAll
        && node.querySelectorAll('input[type="number"]').length === 3
        && [...node.querySelectorAll('button')].some((button) => button.textContent.includes(DOCTOR_NAME))
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  };

  /**
   * The shared roster is server-paged with a Cairo-today default window:
   * fixtures booked on future days only render after the visible All dates
   * toggle widens the grid (issue #28 control).
   */
  const ensureAllDates = async (browser, why) => {
    const allDates = await waitForButton(
      browser,
      (button) => button.getAttribute('data-testid') === 'roster-all-dates',
      why,
    );
    if (allDates.getAttribute('aria-pressed') !== 'true') {
      allDates.dispatchEvent(new browser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    return allDates;
  };

  /** The rendered panel tabs the current role actually offers. */
  const visibleTabs = (browser) =>
    [...browser.window.document.querySelectorAll('button')]
      .map((b) => b.textContent.replace(/\s+/g, ' ').trim())
      .filter((t) =>
      ['Appointments', 'Patient Records', 'Waitlist', 'Doctor Profiles', 'Weekly Hours', 'Schedule Exceptions', 'Services & Durations', 'Revenue & Expenses', 'Analytics & Reports'].some((label) => t.includes(label)));

  const renderSignedIn = async (browser, email, password, roleTextFragment) => {
    await browser.render('/src/pages/Staff.tsx');
    await waitForText(browser, 'Clinic Staff Sign In');
    setValue(browser, inputByType(browser, 'email'), email);
    setValue(browser, inputByType(browser, 'password'), password);
    press(browser, 'Sign In', 'the rendered login submit button');
    await waitForText(browser, roleTextFragment, { timeout: 20_000 });
  };

  before(async () => {
    // Harness-provided VITE variables BEFORE the servers exist; unique empty
    // envDirs so repository .env files are never read.
    process.env.VITE_SUPABASE_URL = STACK_URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    adminEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue11-admin-env-'));
    recepEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue11-recep-env-'));
    const viteOptions = (envDir) => ({
      envDir,
      resolve: {
        alias: {
          'react-router-dom': path.join(process.cwd(), 'node_modules/react-router-dom/dist/index.mjs'),
        },
      },
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
      ssr: { noExternal: ['react-router-dom'] },
    });
    adminServer = await createViteServer(viteOptions(adminEnvDir));
    recepServer = await createViteServer(viteOptions(recepEnvDir));

    adminBrowser = makeBrowser(adminServer, 'http://localhost:3000/staff-admin');
    recepBrowser = makeBrowser(recepServer, 'http://localhost:3000/staff-reception');

    service = createClient(STACK_URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    // Sweep only auth users previously created by THIS suite (its namespace).
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^issue11-(reception|admin|signup)-[a-f0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    // --- Operator provisioning (the documented showcase setup step) ------
    // Two showcase accounts, one per role. Roster insertions carry the role
    // explicitly; nothing is defaulted.
    const recep = await service.auth.admin.createUser({
      email: RECEPTION_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(recep.error);
    createdUserIds.push(recep.data.user.id);
    const recepRow = await service.from('staff_members').insert({
      user_id: recep.data.user.id, display_name: 'Demo Receptionist (test)', role: 'receptionist',
    });
    assert.ifError(recepRow.error);

    const admin = await service.auth.admin.createUser({
      email: ADMIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(admin.error);
    createdUserIds.push(admin.data.user.id);
    const adminRow = await service.from('staff_members').insert({
      user_id: admin.data.user.id, display_name: 'Demo Clinic Administrator (test)', role: 'administrator',
    });
    assert.ifError(adminRow.error);

    // The synthetic doctor/service — brand new (run tag in every slug), so
    // nothing pre-existing is ever touched.
    const doc = await service.from('doctors').insert({
      slug: DOCTOR,
      name_ar: 'د. اختبار الأدوار',
      name_en: DOCTOR_NAME,
      specialty_ar: 'اختبار',
      specialty_en: 'Testing',
      bio_en: `Synthetic doctor for the issue #11 run ${RUN_TAG}`,
    });
    assert.ifError(doc.error);
    const alternateDoctor = await service.from('doctors').insert({
      slug: ALTERNATE_DOCTOR,
      name_ar: 'د. اختبار إعادة الجدولة',
      name_en: `Dr. Issue 16 Alternate ${RUN_TAG}`,
      specialty_ar: 'اختبار',
      specialty_en: 'Testing',
      bio_en: `Synthetic alternate doctor for issue #16 run ${RUN_TAG}`,
    });
    assert.ifError(alternateDoctor.error);

    // Created WITHOUT duration/buffer: not bookable until the ADMINISTRATOR
    // (role workflow) configures both.
    const svc = await service.from('services').insert({
      slug: SERVICE,
      name_ar: 'خدمة اختبار الأدوار',
      name_en: SERVICE_NAME,
      description_en: `Synthetic service for the issue #11 run ${RUN_TAG}`,
    });
    assert.ifError(svc.error);
    const alternateService = await service.from('services').insert({
      slug: ALTERNATE_SERVICE,
      name_ar: 'خدمة اختبار بديلة',
      name_en: ALTERNATE_SERVICE_NAME,
      description_en: `Synthetic alternate service for issue #16 run ${RUN_TAG}`,
      duration_minutes: DURATION_MINUTES,
      buffer_minutes: BUFFER_MINUTES,
      price_egp: BASE_PRICE_EGP,
    });
    assert.ifError(alternateService.error);
    const alternateEligibility = await service.from('doctor_services').insert({
      doctor_slug: DOCTOR, service_slug: ALTERNATE_SERVICE,
    });
    assert.ifError(alternateEligibility.error);
    const alternateDoctorEligibility = await service.from('doctor_services').insert({
      doctor_slug: ALTERNATE_DOCTOR, service_slug: ALTERNATE_SERVICE,
    });
    assert.ifError(alternateDoctorEligibility.error);
    // Dynamic, Cairo-local, lead/horizon-safe target day.
    targetDay = addDays(cairoToday(), 3);
    targetWeekday = new Date(`${targetDay}T12:00:00Z`).getUTCDay();
    const alternateDoctorHours = await service.from('doctor_weekly_hours').insert({
      doctor_slug: ALTERNATE_DOCTOR,
      weekday: targetWeekday,
      starts_at_local: WINDOW_START,
      ends_at_local: WINDOW_END,
    });
    assert.ifError(alternateDoctorHours.error);

    // Sanity: the harness itself is alive end-to-end before rendering pages.
    assert.equal(await healthCheck(), 200, 'isolated stack auth health');
  });

  after(async () => {
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('appointments', async () => {
        // Self-service tokens cascade with the appointments (FK on delete).
        for (const prefix of [PHONE_PREFIX, STORED_PHONE_PREFIX]) {
          const appt = await service.from('appointments').delete().like('phone', `${prefix}%`);
          assert.ifError(appt.error);
        }
      });
      if (bookedAppointmentId) {
        await track('primary booked appointment cleanup', async () => {
          const appt = await service.from('appointments').delete().eq('id', bookedAppointmentId);
          assert.ifError(appt.error);
        });
      }
      await track('patient records', async () => {
        const del = await service.from('patient_records').delete().like('phone', `${STORED_PHONE_PREFIX}%`);
        assert.ifError(del.error);
      });
      await track('weekly hours', async () => {
        const del = await service.from('doctor_weekly_hours').delete().in('doctor_slug', [DOCTOR, ALTERNATE_DOCTOR]);
        assert.ifError(del.error);
      });
      await track('schedule exceptions', async () => {
        const del = await service.from('schedule_exceptions').delete().in('doctor_slug', [DOCTOR, ALTERNATE_DOCTOR]);
        assert.ifError(del.error);
      });
      await track('doctor eligibility', async () => {
        const del = await service.from('doctor_services').delete().in('doctor_slug', [DOCTOR, ALTERNATE_DOCTOR]);
        assert.ifError(del.error);
      });
      await track('service row', async () => {
        const del = await service.from('services').delete().in('slug', [SERVICE, ALTERNATE_SERVICE]);
        assert.ifError(del.error);
      });
      await track('doctor row', async () => {
        const del = await service.from('doctors').delete().eq('slug', DOCTOR);
        assert.ifError(del.error);
      });
      await track('alternate doctor row', async () => {
        const del = await service.from('doctors').delete().eq('slug', ALTERNATE_DOCTOR);
        assert.ifError(del.error);
      });
      await track('administrator-created doctor row', async () => {
        const del = await service.from('doctors').delete().eq('slug', ADMIN_CREATED_DOCTOR);
        assert.ifError(del.error);
      });
      await track('rendered administrator-created doctor row', async () => {
        const del = await service.from('doctors').delete().eq('slug', RENDERED_DOCTOR);
        assert.ifError(del.error);
      });
      await track('finance entries', async () => {
        if (!financeEntryIds.length) return;
        const del = await service.from('clinic_finance_entries').delete().in('id', financeEntryIds);
        assert.ifError(del.error);
      });
      for (const id of createdUserIds) {
        // Cascades the roster row (FK on auth.users).
        await track(`auth user ${id}`, () => service.auth.admin.deleteUser(id));
      }
      // Fixture-cleanup verification: NOTHING the suite created may remain.
      await track('zero leftovers', async () => {
        const checks = await Promise.all([
          service.from('appointments').select('id').like('phone', `${PHONE_PREFIX}%`),
          service.from('appointments').select('id').like('phone', `${STORED_PHONE_PREFIX}%`),
          service.from('patient_records').select('id').like('phone', `${STORED_PHONE_PREFIX}%`),
          service.from('doctors').select('slug').eq('slug', DOCTOR),
          service.from('doctors').select('slug').eq('slug', ALTERNATE_DOCTOR),
          service.from('doctors').select('slug').eq('slug', ADMIN_CREATED_DOCTOR),
          service.from('doctors').select('slug').eq('slug', RENDERED_DOCTOR),
          service.from('services').select('slug').eq('slug', SERVICE),
          service.from('services').select('slug').eq('slug', ALTERNATE_SERVICE),
          service.from('doctor_weekly_hours').select('id').eq('doctor_slug', DOCTOR),
          service.from('doctor_weekly_hours').select('id').eq('doctor_slug', ALTERNATE_DOCTOR),
          service.from('schedule_exceptions').select('id').eq('doctor_slug', DOCTOR),
          service.from('doctor_services').select('doctor_slug').eq('doctor_slug', DOCTOR),
          service.from('doctor_services').select('doctor_slug').eq('doctor_slug', ALTERNATE_DOCTOR),
          service.from('staff_members').select('user_id').in('user_id', createdUserIds),
        ]);
        for (const c of checks) assert.ifError(c.error);
        const leftovers = checks.reduce((n, c) => n + (c.data?.length ?? 0), 0);
        assert.equal(leftovers, 0, 'every isolation-contract row was removed from the stack');
        const users = await service.auth.admin.listUsers();
        const stragglers = (users.data?.users ?? []).filter(
          (u) => [RECEPTION_EMAIL, ADMIN_EMAIL, SIGNUP_EMAIL].includes(u.email ?? ''),
        );
        assert.equal(stragglers.length, 0, 'no synthetic auth accounts are left on the stack');
      });
    }
    if (recepBrowser) await track('close reception browser', () => recepBrowser.close());
    if (adminBrowser) await track('close admin browser', () => adminBrowser.close());
    // The pages' in-page Supabase singletons were loaded via Vite SSR inside
    // this node process; a signed-in session schedules auth auto-refresh
    // timers that would keep the test process alive after the suite ends.
    for (const [name, srv] of [['receptionist', recepServer], ['administrator', adminServer]]) {
      if (!srv) continue;
      await track(`stop ${name} page supabase timers`, async () => {
        const mod = await srv.ssrLoadModule('/src/lib/supabase.ts');
        if (mod.supabase) {
          await mod.supabase.auth.signOut().catch(() => { /* no session to clear */ });
          mod.supabase.auth.stopAutoRefresh();
        }
      });
    }
    if (recepServer) await track('close reception Vite server', () => recepServer.close());
    if (adminServer) await track('close admin Vite server', () => adminServer.close());
    if (recepEnvDir) await track('reception envDir cleanup', () => { fs.rmSync(recepEnvDir, { recursive: true, force: true }); });
    if (adminEnvDir) await track('admin envDir cleanup', () => { fs.rmSync(adminEnvDir, { recursive: true, force: true }); });
    if (originalViteSupabaseEnv.url === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = originalViteSupabaseEnv.url;
    if (originalViteSupabaseEnv.anonKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = originalViteSupabaseEnv.anonKey;
    // Restore the jsdom-managed globals to their originals.
    for (const [key, descriptor] of savedGlobals.entries()) {
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
    assert.deepEqual(suiteErrors, [], 'all issue-11 fixture rows, auth users, temporary env dirs, browsers, and servers are cleaned up');
  });

  test('operator provisions exactly one receptionist and one administrator showcase account', async () => {
    const { data, error } = await service
      .from('staff_members')
      .select('user_id, display_name, is_active, role')
      .in('user_id', createdUserIds);
    assert.ifError(error);
    const roles = data.map((r) => r.role).sort();
    assert.deepEqual(roles, ['administrator', 'receptionist'], 'one showcase account per role');
    assert.ok(data.every((r) => r.is_active), 'both showcase accounts are active');
    assert.ok(
      data.every((r) => r.display_name.includes('showcase') || r.display_name.includes('test')),
      'synthetic roster rows carry the showcase marker',
    );
  });

  test('rendered administrator lands on every administration tab', async () => {
    await renderSignedIn(adminBrowser, ADMIN_EMAIL, STAFF_PASSWORD, 'Authorized Staff Member · Clinic Administrator');

    const tabs = visibleTabs(adminBrowser);
    for (const expected of ['Appointments', 'Weekly Hours', 'Schedule Exceptions', 'Services & Durations', 'Analytics & Reports']) {
      assert.ok(tabs.some((t) => t.includes(expected)), `the administrator renders the ${expected} tab`);
    }
  });

  test('rendered administrator creates, edits, and deactivates a doctor profile (issue #14)', async () => {
    press(adminBrowser, 'Doctor Profiles', 'open the doctor profiles tab');
    await waitForText(adminBrowser, 'Doctor Profiles Management');

    const setPlaceholder = (placeholder, value) => {
      const input = adminBrowser.window.document.querySelector('input[placeholder="' + placeholder + '"]');
      assert.ok(input, 'visible doctor form input "' + placeholder + '" is rendered');
      setValue(adminBrowser, input, value);
    };
    setPlaceholder('dr-sarah-ahmed', RENDERED_DOCTOR);
    setPlaceholder('Dr. Sarah Ahmed', RENDERED_DOCTOR_NAME);
    setPlaceholder('د. سارة أحمد', 'د. طبيب العرض');
    setPlaceholder('Orthodontics', 'Rendered Profile Test');
    setPlaceholder('تقويم الأسنان', 'اختبار الملف المعروض');
    press(adminBrowser, 'Add Doctor', 'create the synthetic doctor profile');
    await waitForText(adminBrowser, RENDERED_DOCTOR_NAME);

    const created = await service.from('doctors').select('slug, name_en, is_active')
      .eq('slug', RENDERED_DOCTOR).single();
    assert.ifError(created.error);
    assert.equal(created.data.name_en, RENDERED_DOCTOR_NAME, 'the rendered create action persisted the profile');
    assert.equal(created.data.is_active, true, 'new profiles start active');

    const card = adminBrowser.window.document.querySelector('[data-doctor-slug="' + RENDERED_DOCTOR + '"]');
    assert.ok(card, 'the new profile appears in the rendered doctor list');
    const edit = [...card.querySelectorAll('button')].find((button) => button.textContent.includes('Edit'));
    assert.ok(edit, 'the rendered profile offers an Edit action');
    edit.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(adminBrowser, 'Edit Doctor Details');
    const nameInput = card.querySelector('input[type="text"]');
    assert.ok(nameInput, 'the edit form exposes the doctor name');
    setValue(adminBrowser, nameInput, RENDERED_DOCTOR_NAME + ' Updated');
    const save = [...card.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Save');
    assert.ok(save, 'the edit form offers Save');
    save.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(adminBrowser, RENDERED_DOCTOR_NAME + ' Updated');

    const updated = await service.from('doctors').select('name_en')
      .eq('slug', RENDERED_DOCTOR).single();
    assert.ifError(updated.error);
    assert.equal(updated.data.name_en, RENDERED_DOCTOR_NAME + ' Updated', 'the rendered edit action persisted');

    const deactivate = [...card.querySelectorAll('button')].find((button) => button.textContent.includes('Deactivate'));
    assert.ok(deactivate, 'the rendered profile offers a deactivate action');
    deactivate.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    let inactive = null;
    const deactivateDeadline = Date.now() + 5_000;
    while (Date.now() < deactivateDeadline) {
      const result = await service.from('doctors').select('is_active')
        .eq('slug', RENDERED_DOCTOR).single();
      assert.ifError(result.error);
      if (result.data.is_active === false) {
        inactive = result.data;
        break;
      }
      await tick(25);
    }
    assert.equal(inactive?.is_active, false, 'the rendered deactivate action persisted for this doctor');
    await waitForText(adminBrowser, 'Inactive (Not Bookable)');

    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const hiddenFromPublicCatalog = await anon.from('doctors').select('slug').eq('slug', RENDERED_DOCTOR);
    assert.ifError(hiddenFromPublicCatalog.error);
    assert.deepEqual(hiddenFromPublicCatalog.data, [], 'inactive doctors are unavailable through the public catalog');
    const unavailableSlots = await anon.rpc('available_slots', {
      p_doctor: RENDERED_DOCTOR, p_service: SERVICE, p_day: targetDay,
    });
    assert.ifError(unavailableSlots.error);
    assert.deepEqual(unavailableSlots.data, { ok: false, code: 'unavailable', slots: [] }, 'inactive doctors cannot produce public booking slots');
  });

  test('rendered administrator configures durations, buffers and eligibility (role workflow)', async () => {
    press(adminBrowser, 'Services & Durations', 'open the services tab');
    await waitForText(adminBrowser, 'Service Durations & Doctor Eligibility');
    await waitForText(adminBrowser, SERVICE_NAME);
    const card = findServiceCard(adminBrowser, SERVICE);
    assert.ok(card, 'the synthetic service card is rendered for the administrator');
    assert.ok(
      card.textContent.includes('Not Bookable (Duration or Buffer Unset)'),
      'the card honestly reports the unset duration/buffer before the save',
    );

    const numberInputs = [...card.querySelectorAll('input[type="number"]')];
    setValue(adminBrowser, numberInputs[0], String(DURATION_MINUTES));
    setValue(adminBrowser, numberInputs[1], String(BUFFER_MINUTES));
    // Pricing (issue #85): the card's third explicit input; unset prices are
    // refused by the booking pricing rules, so the role workflow sets one.
    setValue(adminBrowser, numberInputs[2], String(BASE_PRICE_EGP));
    const saveService = [...card.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === 'Save');
    assert.ok(saveService, 'the service card has its own Save button');
    saveService.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(adminBrowser, `Bookable (${BUFFER_MINUTES}m buffer)`);
    await waitForText(adminBrowser, `Saved settings for: ${SERVICE_NAME}`);

    // Eligibility pill for the synthetic doctor.
    const updatedCard = findServiceCard(adminBrowser, SERVICE);
    assert.ok(updatedCard, 'the service card remains visible after saving');
    const doctorPill = [...updatedCard.querySelectorAll('button')]
      .find((button) => button.textContent.includes(DOCTOR_NAME));
    assert.ok(doctorPill, 'the service card has the doctor eligibility pill');
    doctorPill.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const eligibilityDeadline = Date.now() + 5_000;
    while (!doctorPill.className.includes('bg-primary-50') && Date.now() < eligibilityDeadline) await tick(20);
    assert.ok(doctorPill.className.includes('bg-primary-50'), 'the panel shows the saved eligibility');
  });

  test('rendered administrator publishes the weekly Cairo window', async () => {
    press(adminBrowser, 'Weekly Hours', 'open the weekly hours tab');
    await waitForText(adminBrowser, 'Add Recurring Weekly Working Window');

    const selects = [...adminBrowser.window.document.querySelectorAll('select')];
    assert.ok(selects.length >= 2, 'doctor and weekday pickers are rendered');
    const waitForSelectOption = async (select, value) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        if ([...select.options].some((o) => o.value === value)) return;
        if (Date.now() > deadline) throw new Error(`select option "${value}" never rendered`);
        await tick(30);
      }
    };
    await waitForSelectOption(selects[0], DOCTOR);
    setValue(adminBrowser, selects[0], DOCTOR);
    await waitForSelectOption(selects[1], String(targetWeekday));
    setValue(adminBrowser, selects[1], String(targetWeekday));
    await tick(120);
    assert.equal(selects[0].value, DOCTOR, 'chosen doctor is held by the rendered picker');
    assert.equal(selects[1].value, String(targetWeekday), 'chosen weekday is held by the rendered picker');
    const timeInputs = [...adminBrowser.window.document.querySelectorAll('input[type="time"]')];
    assert.ok(timeInputs.length >= 2, 'window start/end time inputs are rendered');
    setValue(adminBrowser, timeInputs[0], WINDOW_START);
    setValue(adminBrowser, timeInputs[1], WINDOW_END);
    await tick(60);
    press(adminBrowser, 'Add Window', 'publish the weekly window');

    await waitForText(adminBrowser, 'Weekly hours added successfully.');
    await waitForText(adminBrowser, WINDOW_START, { timeout: 10_000 });
    await waitForText(adminBrowser, WINDOW_END, { timeout: 10_000 });
  });

  test('the published schedule is publicly bookable (shared public RPC, unchanged)', async () => {
    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: listing, error } = await anon.rpc('available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay,
    });
    assert.ifError(error);
    assert.equal(listing.ok, true, 'the admin-published schedule offers public slots');
    assert.ok(listing.slots.length > 0);

    const slot = listing.slots[0];
    bookedStart = slot.start;
    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: slot.start,
      p_full_name: PATIENT_NAME, p_phone: FIXTURE_PHONE(1), p_email: null, p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true);
    bookedAppointmentId = booked.data.id;
  });

  test('online multi-service booking stores and reserves the full ordered visit (issue #47)', async () => {
    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const day = addDays(targetDay, 14);
    const selected = [SERVICE, ALTERNATE_SERVICE];
    const available = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_services: selected, p_day: day });
    assert.ifError(available.error);
    assert.equal(available.data.ok, true, 'the doctor has available capacity for the full combined duration');
    const slot = available.data.slots[0];
    const booked = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_services: selected, p_start: slot.start,
      p_full_name: `Online Multi Service ${RUN_TAG}`, p_phone: FIXTURE_PHONE(42), p_email: null, p_notes: null,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true, 'public booking accepts the multi-service selection');
    const items = await service.from('appointment_services').select('service,position').eq('appointment_id', booked.data.id).order('position');
    assert.ifError(items.error);
    assert.deepEqual(items.data.map((item) => item.service), selected, 'the service order is preserved');
    const appointment = await service.from('appointments').select('starts_at,ends_at,duration_minutes,buffer_minutes').eq('id', booked.data.id).single();
    assert.ifError(appointment.error);
    assert.equal(appointment.data.duration_minutes, 60);
    assert.equal(appointment.data.buffer_minutes, 20);
    assert.equal(new Date(appointment.data.ends_at).getTime() - new Date(appointment.data.starts_at).getTime(), 80 * 60_000);
    const after = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_services: selected, p_day: day });
    assert.ifError(after.error);
    assert.ok(after.data.slots.every((candidate) => {
      const start = new Date(candidate.start).getTime();
      const end = start + 80 * 60_000;
      return end <= new Date(appointment.data.starts_at).getTime() || start >= new Date(appointment.data.ends_at).getTime();
    }), 'all starts overlapping the full reserved interval are removed');
    const invalidDoctor = await anon.rpc('available_slots', { p_doctor: ALTERNATE_DOCTOR, p_services: selected, p_day: day });
    assert.ifError(invalidDoctor.error);
    assert.equal(invalidDoctor.data.code, 'not_offered', 'a doctor must be eligible for every selected service');
  });

  test('rendered receptionist sees the shared appointment, patient, and waitlist workflows', async () => {
    await renderSignedIn(recepBrowser, RECEPTION_EMAIL, STAFF_PASSWORD, 'Authorized Staff Member · Receptionist');

    const tabs = visibleTabs(recepBrowser);
    assert.equal(tabs.length, 3, 'the receptionist renders appointment, patient-record, and waitlist tabs');
    assert.ok(tabs.some((tab) => tab.includes('Appointments')), 'the receptionist has the appointment workflow');
    assert.ok(tabs.some((tab) => tab.includes('Patient Records')), 'the receptionist can open reusable patient records');
    assert.ok(tabs.some((tab) => tab.includes('Waitlist')), 'the receptionist can manage the waitlist');
    assert.ok(!tabs.some((tab) => tab.includes('Analytics & Reports')), 'clinic-wide reports remain administrator-only');
    for (const forbidden of ['Doctor Profiles', 'Weekly Hours', 'Schedule Exceptions', 'Services & Durations']) {
      assert.ok(!tabs.some((t) => t.includes(forbidden)), `${forbidden} does not render for the receptionist`);
    }
    await waitForText(recepBrowser, 'Doctor Profiles Management', { absent: true });
    const doctorManagementActions = findButton(recepBrowser, (button) =>
      ['Add Doctor', 'Edit', 'Deactivate Account', 'Activate Account'].some((label) =>
        button.textContent.replace(/\s+/g, ' ').includes(label),
      ),
    );
    assert.deepEqual(doctorManagementActions, [], 'doctor create/edit/deactivate controls are unavailable to the receptionist');
    assert.equal(recepBrowser.window.document.querySelector('[data-doctor-slug]'), null, 'doctor profile cards do not render for the receptionist');
    // The shared server-paged appointment roster (issue #28) is rendered.
    await waitForText(recepBrowser, 'Live search (no submit button)');
  });

  test('rendered receptionist searches the patient roster', async () => {
    // The appointment booked through the public RPC sits on targetDay
    // (Cairo today + 3), outside the roster's server-side Cairo-today
    // default window: the All dates toggle is the visible control
    // that widens the grid to every date.
    const allDatesButton = await waitForButton(
      recepBrowser,
      (button) => button.getAttribute('data-testid') === 'roster-all-dates',
      'roster all-dates toggle',
    );
    if (allDatesButton.getAttribute('aria-pressed') !== 'true') {
      allDatesButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    // Search by the full unique name: the fixture row stays visible.
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), PATIENT_NAME);
    await waitForText(recepBrowser, `${PATIENT_NAME.replace(/\s+/g, ' ').split(' ').at(-1)}`, { timeout: 5_000 });
    await waitForText(recepBrowser, 'appointment(s) match the current filters');

    // Searching with the local Egyptian form finds the same appointment even
    // though online booking stored its phone in +20 format.
    const localPhone = `0${FIXTURE_PHONE(1).replace(/\D/g, '').slice(2)}`;
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), localPhone);
    await waitForText(recepBrowser, PATIENT_NAME);
    assert.ok(!textOf(recepBrowser).includes('No appointments match the current filters and search.'), 'normalized phone search finds the international-format appointment');

    // A nonsense query matches nothing: the roster honestly reports it.
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), `nobody-at-all-${RUN_TAG}`);
    await waitForText(recepBrowser, 'No appointments match the current filters and search.');

    // Clearing the query restores the grid: the live result line reports
    // the unfiltered (all-dates) count again.
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), '');
    await waitForText(recepBrowser, 'match the current filters');
  });

  test('rendered patient-record search, history, legacy link review, and ambiguous public booking', async () => {
    const recordLookup = await service.from('patient_records').select('*').eq('phone', STORED_FIXTURE_PHONE(1)).single();
    assert.ifError(recordLookup.error);
    const originalRecordId = recordLookup.data.id;
    const searchableEmail = `maillookup-${RUN_TAG}@example.test`;
    const emailUpdate = await service.from('patient_records').update({ email: searchableEmail }).eq('id', originalRecordId);
    assert.ifError(emailUpdate.error);
    const appointmentBefore = await service.from('appointments').select('phone').eq('id', bookedAppointmentId).single();
    assert.ifError(appointmentBefore.error);
    const localPhone = `0${FIXTURE_PHONE(1).replace(/\D/g, '').slice(2)}`;

    // Simulate an existing legacy appointment: it remains unlinked until
    // staff review and explicitly confirms the match in the rendered UI. Store
    // its phone in local format while the patient record remains in the same canonical local form.
    const legacyUnlink = await service.from('appointments').update({ patient_record_id: null, phone: localPhone }).eq('id', bookedAppointmentId);
    assert.ifError(legacyUnlink.error);
    press(recepBrowser, 'Patient Records', 'open the staff patient-record tab');
    await waitForText(recepBrowser, 'Search patient records');
    assert.ok(
      [...recepBrowser.window.document.querySelectorAll('summary')].some((summary) => summary.textContent.includes('Create patient record')),
      'the receptionist can start a patient profile before searching',
    );
    const recordSearch = patientRecordSearch(recepBrowser);
    setValue(recepBrowser, recordSearch, 'maillookup');
    const emailResult = await waitForButton(recepBrowser, (button) => button.textContent.includes(PATIENT_NAME), 'live partial email search finds the patient record');
    assert.ok(emailResult.textContent.includes(recordLookup.data.patient_code), 'patient search results show the Patient ID');

    setValue(recepBrowser, recordSearch, localPhone);
    const resultButton = await waitForButton(recepBrowser, (button) => button.textContent.includes(PATIENT_NAME), 'open a phone search result');
    assert.ok(resultButton.textContent.includes(recordLookup.data.patient_code), 'phone results also show the Patient ID');
    resultButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, 'Unlinked legacy appointments');
    await waitForText(recepBrowser, 'Contact details only');
    assert.ok(textOf(recepBrowser).includes(PATIENT_NAME), 'record detail shows the patient name');
    assert.ok(textOf(recepBrowser).includes(STORED_FIXTURE_PHONE(1)), 'record detail shows the normalized phone number');
    assert.ok(textOf(recepBrowser).includes(recordLookup.data.patient_code), 'selected record details show the Patient ID');

    recepBrowser.window.confirm = () => true;
    await waitForButton(recepBrowser, 'Confirm link', 'wait for the matching legacy appointment to load');
    press(recepBrowser, 'Confirm link', 'confirm reviewed historical appointment match');
    let linkedHistory;
    const linkDeadline = Date.now() + 5_000;
    do {
      linkedHistory = await service.from('appointments').select('patient_record_id').eq('id', bookedAppointmentId).single();
      assert.ifError(linkedHistory.error);
      if (linkedHistory.data.patient_record_id === originalRecordId) break;
      await tick(25);
    } while (Date.now() < linkDeadline);
    assert.equal(linkedHistory.data.patient_record_id, originalRecordId, 'legacy history links only after staff confirmation');
    const restoredPhone = await service.from('appointments').update({ phone: appointmentBefore.data.phone }).eq('id', bookedAppointmentId);
    assert.ifError(restoredPhone.error);

    // An online booking with the same phone and a different name creates a
    // separate record and a pending candidate review, never an auto-merge.
    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const listing = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    assert.ifError(listing.error);
    assert.ok(listing.data.slots.length > 1, 'fixture schedule has another synthetic booking slot');
    const ambiguousName = `Ambiguous Patient ${RUN_TAG}`;
    const ambiguousBooking = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: listing.data.slots[1].start,
      p_full_name: ambiguousName, p_phone: FIXTURE_PHONE(1), p_email: null, p_notes: null,
    });
    assert.ifError(ambiguousBooking.error);
    assert.equal(ambiguousBooking.data.ok, true);
    const newAppointment = await service.from('appointments').select('patient_record_id').eq('id', ambiguousBooking.data.id).single();
    assert.ifError(newAppointment.error);
    assert.notEqual(newAppointment.data.patient_record_id, originalRecordId, 'ambiguous booking has its own record');
    const pendingReview = await service.from('patient_candidate_reviews').select('id,status').eq('patient_record_id', newAppointment.data.patient_record_id).eq('candidate_patient_record_id', originalRecordId).single();
    assert.ifError(pendingReview.error);
    assert.equal(pendingReview.data.status, 'pending', 'ambiguous candidate is visible to receptionists');

    setValue(recepBrowser, patientRecordSearch(recepBrowser), FIXTURE_PHONE(1));
    const ambiguousResult = await waitForButton(recepBrowser, (button) => button.textContent.includes(ambiguousName), 'explicitly select the new ambiguous record');
    ambiguousResult.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, 'Phone matches for review');
    assert.ok(textOf(recepBrowser).includes(PATIENT_NAME), 'candidate identity is visible for staff review');
    press(recepBrowser, 'Different person', 'dismiss ambiguity without merging');
    await waitForText(recepBrowser, 'Phone matches for review', { absent: true });
    const separateRecords = await service.from('patient_records').select('id').like('phone', `${STORED_PHONE_PREFIX}%`);
    assert.ifError(separateRecords.error);
    assert.ok(separateRecords.data.some((row) => row.id === originalRecordId));
    assert.ok(separateRecords.data.some((row) => row.id === newAppointment.data.patient_record_id), 'the dismissed match remains a separate record');

    const unmatchedName = `Receptionist Created ${RUN_TAG}`;
    setValue(recepBrowser, patientRecordSearch(recepBrowser), '');
    const createSummary = [...recepBrowser.window.document.querySelectorAll('summary')].find((summary) => summary.textContent.includes('Create patient record'));
    assert.ok(createSummary, 'record creation section is rendered without a search result');
    createSummary.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick(30);
    const nameInput = createSummary.parentElement.querySelector('input:not([type]), input[type="text"]');
    assert.ok(nameInput, 'patient name field is rendered');
    setValue(recepBrowser, nameInput, unmatchedName);
    setValue(recepBrowser, inputByType(recepBrowser, 'tel'), FIXTURE_PHONE(9));
    press(recepBrowser, 'Create record', 'create a patient record without searching');
    await waitForText(recepBrowser, 'Patient record created.');
    const created = await service.from('patient_records').select('id,full_name').eq('phone', STORED_FIXTURE_PHONE(9)).single();
    assert.ifError(created.error);
    assert.equal(created.data.full_name, unmatchedName, 'the receptionist-created record is persisted');
  });

  test('online booking matching multiple pre-existing records creates separate record and surfaces every candidate for review (issue #12)', async () => {
    // Acceptance requirement (issue #12):
    // "If an online booking phone number matches multiple records, the booking is
    // linked to a separate new patient record and a potential match is surfaced for
    // receptionist review."
    const multiMatchPhone = FIXTURE_PHONE(30);
    const preExistingPatient1 = `PreExisting Patient A ${RUN_TAG}`;
    const preExistingPatient2 = `PreExisting Patient B ${RUN_TAG}`;

    const insertPre1 = await service.from('patient_records').insert({
      full_name: preExistingPatient1,
      phone: multiMatchPhone,
      email: `pre1-${RUN_TAG}@clinic-test.local`,
    }).select('*').single();
    assert.ifError(insertPre1.error);
    const preRecord1 = insertPre1.data;

    const insertPre2 = await service.from('patient_records').insert({
      full_name: preExistingPatient2,
      phone: multiMatchPhone,
      email: `pre2-${RUN_TAG}@clinic-test.local`,
    }).select('*').single();
    assert.ifError(insertPre2.error);
    const preRecord2 = insertPre2.data;

    assert.notEqual(preRecord1.id, preRecord2.id, 'two distinct pre-existing records share the same phone');

    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const listing = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    assert.ifError(listing.error);
    assert.ok(listing.data.slots.length > 0, 'schedule has an available slot for the public booking');

    const multiBookingName = `Online MultiMatch Patient ${RUN_TAG}`;
    const multiBooking = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_service: SERVICE,
      p_start: listing.data.slots[0].start,
      p_full_name: multiBookingName,
      p_phone: multiMatchPhone,
      p_email: null,
      p_notes: 'Multiple pre-existing match booking',
    });
    assert.ifError(multiBooking.error);
    assert.equal(multiBooking.data.ok, true, 'online booking succeeds');

    // 1. Verify distinct new patient record (not linked/merged to either pre-existing record)
    const newAppointment = await service
      .from('appointments')
      .select('id,patient_record_id')
      .eq('id', multiBooking.data.id)
      .single();
    assert.ifError(newAppointment.error);
    const newRecordId = newAppointment.data.patient_record_id;
    assert.ok(newRecordId, 'the booking is linked to a patient record');
    assert.notEqual(newRecordId, preRecord1.id, 'booking is not merged with pre-existing record 1');
    assert.notEqual(newRecordId, preRecord2.id, 'booking is not merged with pre-existing record 2');

    const distinctRecord = await service.from('patient_records').select('*').eq('id', newRecordId).single();
    assert.ifError(distinctRecord.error);
    assert.equal(distinctRecord.data.full_name, multiBookingName);
    assert.equal(distinctRecord.data.phone, STORED_FIXTURE_PHONE(30));

    // 2. Verify pending candidate-review rows created for EVERY pre-existing match
    const reviews = await service
      .from('patient_candidate_reviews')
      .select('id,patient_record_id,candidate_patient_record_id,status')
      .eq('patient_record_id', newRecordId);
    assert.ifError(reviews.error);
    assert.equal(reviews.data.length, 2, 'candidate reviews created for every pre-existing match');
    assert.ok(reviews.data.every((r) => r.status === 'pending'), 'all created candidate reviews are in pending status');
    const candidateIds = reviews.data.map((r) => r.candidate_patient_record_id);
    assert.ok(candidateIds.includes(preRecord1.id), 'candidate reviews include pre-existing match 1');
    assert.ok(candidateIds.includes(preRecord2.id), 'candidate reviews include pre-existing match 2');

    // 3. Verify rendered receptionist patient-record detail surfaces both candidates for manual review
    press(recepBrowser, 'Patient Records', 're-select patient records tab to reset search state');
    await waitForText(recepBrowser, 'Search patient records');
    setValue(recepBrowser, patientRecordSearch(recepBrowser), multiMatchPhone);
    const targetPatientResult = await waitForButton(
      recepBrowser,
      (button) => button.textContent.includes(multiBookingName),
      'locate the newly created online booking patient record in search results',
    );
    targetPatientResult.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    await waitForText(recepBrowser, 'Phone matches for review');
    const renderedText = textOf(recepBrowser);
    assert.ok(renderedText.includes(preExistingPatient1), 'rendered review surfaces first candidate for manual review');
    assert.ok(renderedText.includes(preExistingPatient2), 'rendered review surfaces second candidate for manual review');

    const differentPersonButtons = findButton(recepBrowser, 'Different person');
    const confirmMergeButtons = findButton(recepBrowser, 'Confirm match and merge');
    assert.equal(differentPersonButtons.length, 2, 'manual review dismiss actions surfaced for both candidates');
    assert.equal(confirmMergeButtons.length, 2, 'manual review merge actions surfaced for both candidates');
  });

  test('rendered receptionist completes an appointment (shared staff workflow)', async () => {
    press(recepBrowser, 'Appointments', 'return to the receptionist appointment workflow');
    await waitForText(recepBrowser, 'Live search (no submit button)');
    // Keep the widened window active (the booking sits on Cairo today + 3)
    // and make the fixture row the only visible result: search-scoped rows
    // cannot be displaced by other runs' rows on the shared stack.
    const allDatesButton = await waitForButton(
      recepBrowser,
      (button) => button.getAttribute('data-testid') === 'roster-all-dates',
      'roster all-dates toggle (before completing the fixture)',
    );
    if (allDatesButton.getAttribute('aria-pressed') !== 'true') {
      allDatesButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), PATIENT_NAME);
    await waitForText(recepBrowser, PATIENT_NAME, { timeout: 10_000 });
    const completedButton = fixtureRowButton(recepBrowser, 'Mark Completed', PATIENT_NAME);
    assert.ok(completedButton, 'the fixture row offers the Mark Completed action');
    assert.ok(completedButton.getAttribute('title') !== 'Call Patient');
    completedButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, 'Appointment updated to completed.');

    const after = await service.from('appointments').select('status').eq('id', bookedAppointmentId).single();
    assert.ifError(after.error);
    assert.equal(after.data.status, 'completed', 'the receptionist status change is a real server effect');
  });

  test('receptionist books for an existing patient and admin can use the same staff booking RPC', async () => {
    mailpitMessageBaseline = await readMailpitMessageCount();
    const emailPatient = await service.from('patient_records').insert({
      full_name: PATIENT_NAME, phone: FIXTURE_PHONE(20), email: PATIENT_EMAIL,
    }).select('id').single();
    assert.ifError(emailPatient.error);
    press(recepBrowser, 'New Appointment', 'open staff booking');
    const dialog = await waitForWorkflow(recepBrowser);
    const patientSearch = dialog.querySelector('#appointment-patient-search');
    assert.ok(patientSearch, 'existing patient search is available in the booking form');
    setValue(recepBrowser, patientSearch, PATIENT_EMAIL);
    const searchButton = [...dialog.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Search');
    assert.ok(searchButton, 'patient search action is rendered');
    searchButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const patientDeadline = Date.now() + 5_000;
    let patientResult;
    while (Date.now() < patientDeadline) {
      patientResult = [...dialog.querySelectorAll('[aria-label="Patient matches"] button')]
        .find((button) => button.textContent.includes(PATIENT_NAME));
      if (patientResult) break;
      await tick(25);
    }
    assert.ok(patientResult, 'the receptionist can select the existing patient record');
    patientResult.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    const selectors = [...dialog.querySelectorAll('select')];
    assert.equal(selectors.length, 2, 'doctor and available-time pickers are rendered; services use multi-select checkboxes');
    const waitForOption = async (select, value) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if ([...select.options].some((option) => option.value === value)) return;
        await tick(25);
      }
      assert.fail(`select option "${value}" never rendered`);
    };
    await waitForOption(selectors[0], DOCTOR);
    setValue(recepBrowser, selectors[0], DOCTOR);
    const serviceChoice = dialog.querySelector(`[data-service-slug="${SERVICE}"]`);
    assert.ok(serviceChoice, 'the offered service appears as a selectable service');
    serviceChoice.click();
    const secondServiceChoice = dialog.querySelector(`[data-service-slug="${ALTERNATE_SERVICE}"]`);
    assert.ok(secondServiceChoice, 'the second offered service can be selected for the same visit');
    secondServiceChoice.click();
    setValue(recepBrowser, dialog.querySelector('input[type="date"]'), targetDay);
    const slotDeadline = Date.now() + 10_000;
    let choices = [];
    while (Date.now() < slotDeadline) {
      choices = [...selectors[1].options].map((option) => option.value).filter(Boolean);
      if (choices.length) break;
      await tick(25);
    }
    assert.ok(choices.length, 'available slots load from the server');
    const chosenStart = choices[0];
    setValue(recepBrowser, selectors[1], chosenStart);
    press(recepBrowser, 'Confirm appointment', 'confirm a receptionist booking');
    await waitForWorkflowClosed(recepBrowser);
    await waitForText(recepBrowser, 'Appointment confirmed. Share the booking ID with the patient.');

    const record = await service.from('patient_records').select('id').eq('id', emailPatient.data.id).single();
    assert.ifError(record.error);
    const created = await service.from('appointments').select('id,booking_reference,status,patient_record_id,starts_at')
      .eq('starts_at', chosenStart).eq('doctor', DOCTOR).eq('service', SERVICE)
      .eq('patient_record_id', record.data.id).order('created_at', { ascending: false }).limit(1).single();
    assert.ifError(created.error);
    assert.equal(created.data.status, 'confirmed', 'staff booking is confirmed only after the database accepts it');
    assert.equal(created.data.patient_record_id, record.data.id, 'the selected reusable patient record is linked');
    const itemized = await service.from('appointment_services').select('service,position,duration_minutes,buffer_minutes')
      .eq('appointment_id', created.data.id).order('position');
    assert.ifError(itemized.error);
    assert.deepEqual(itemized.data.map((entry) => entry.service), [SERVICE, ALTERNATE_SERVICE], 'both selected services are stored in order');
    assert.deepEqual(itemized.data.map((entry) => [entry.duration_minutes, entry.buffer_minutes]), [[30, 10], [DURATION_MINUTES, BUFFER_MINUTES]], 'duration/buffer are snapshotted for each service');
    const combined = await service.from('appointments').select('duration_minutes,buffer_minutes,ends_at').eq('id', created.data.id).single();
    assert.ifError(combined.error);
    assert.equal(combined.data.duration_minutes, 30 + DURATION_MINUTES);
    assert.equal(combined.data.buffer_minutes, 10 + BUFFER_MINUTES);
    assert.equal(new Date(combined.data.ends_at).getTime() - new Date(created.data.starts_at).getTime(), (40 + DURATION_MINUTES + BUFFER_MINUTES) * 60_000, 'the reserved interval covers all service durations and buffers');
    const sharedRef = created.data.booking_reference ?? created.data.id;
    assert.equal(recepBrowser.window.document.querySelector('[data-testid="staff-booking-reference"]')?.textContent, sharedRef, 'the receptionist sees the readable booking reference to share');
    // Issue #32: the patient's self-service page opens only through the secure
    // e-mailed token link; booking IDs are never minted into URLs.
    assert.ok(!recepBrowser.window.document.querySelector('a[href^="/appointment/"]'), 'staff UI never links patients to a Booking-ID tracking URL');
    await waitForText(recepBrowser, `${SERVICE_NAME} + ${ALTERNATE_SERVICE_NAME}`, { timeout: 5_000 });

    // The shared component and server-authoritative RPC are available to the
    // administrator role as well as the receptionist.
    assert.ok(visibleTabs(adminBrowser).includes('Appointments'), 'the administrator retains the shared appointment workflow');
    press(adminBrowser, 'Appointments', 'switch administrator to the appointment roster');
    // The administrator books on targetDay + 7: widen the roster window the
    // same way a human would, so the fresh row can render at all.
    await ensureAllDates(adminBrowser, 'administrator all-dates toggle before the booking');
    const newAppointmentButton = await waitForButton(adminBrowser, 'New Appointment', 'open the shared administrator booking form');
    newAppointmentButton.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const adminDialog = await waitForWorkflow(adminBrowser);
    const admin = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInError } = await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInError);
    const adminSlots = await admin.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay, p_exclude_appointment_id: null,
    });
    assert.ifError(adminSlots.error);
    assert.equal(adminSlots.data.ok, true, 'administrator can read staff-only availability');
    const baseStarts = adminSlots.data.slots.map((slot) => slot.start);
    assert.equal(new Set(baseStarts).size, baseStarts.length, 'staff availability contains unique starts');
    const overlappingWindow = await service.from('doctor_weekly_hours').insert({
      doctor_slug: DOCTOR, weekday: targetWeekday, starts_at_local: '10:00', ends_at_local: '15:00',
    }).select('id').single();
    assert.ifError(overlappingWindow.error);
    const overlappingSlots = await admin.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay, p_exclude_appointment_id: null,
    });
    assert.ifError(overlappingSlots.error);
    const starts = overlappingSlots.data.slots.map((slot) => slot.start);
    assert.equal(new Set(starts).size, starts.length, 'overlapping clinic hours do not duplicate staff booking slots');
    const removeOverlappingWindow = await service.from('doctor_weekly_hours').delete().eq('id', overlappingWindow.data.id);
    assert.ifError(removeOverlappingWindow.error);

    const adminPatientSearch = adminDialog.querySelector('#appointment-patient-search');
    setValue(adminBrowser, adminPatientSearch, PATIENT_EMAIL);
    const adminSearchButton = [...adminDialog.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Search');
    adminSearchButton.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const adminPatientDeadline = Date.now() + 5_000;
    let adminPatientResult;
    while (Date.now() < adminPatientDeadline) {
      adminPatientResult = [...adminDialog.querySelectorAll('[aria-label="Patient matches"] button')]
        .find((button) => button.textContent.includes(PATIENT_NAME));
      if (adminPatientResult) break;
      await tick(25);
    }
    assert.ok(adminPatientResult, 'the administrator can search the same patient record by e-mail');
    adminPatientResult.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const adminSelectors = [...adminDialog.querySelectorAll('select')];
    const waitForAdminOption = async (select, value) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if ([...select.options].some((option) => option.value === value)) return;
        await tick(25);
      }
      assert.fail(`administrator select option "${value}" never rendered`);
    };
    await waitForAdminOption(adminSelectors[0], DOCTOR);
    setValue(adminBrowser, adminSelectors[0], DOCTOR);
    const adminServiceChoice = adminDialog.querySelector(`[data-service-slug="${SERVICE}"]`);
    assert.ok(adminServiceChoice, 'the offered service appears in the administrator booking form');
    adminServiceChoice.click();
    const adminBookingDay = addDays(targetDay, 7);
    setValue(adminBrowser, adminDialog.querySelector('input[type="date"]'), adminBookingDay);
    const adminSlotDeadline = Date.now() + 10_000;
    let adminChoices = [];
    while (Date.now() < adminSlotDeadline) {
      adminChoices = [...adminSelectors[1].options].map((option) => option.value).filter((value) =>
        value && new Date(value).toISOString().slice(0, 10) === adminBookingDay,
      );
      if (adminChoices.length) break;
      await tick(25);
    }
    assert.ok(adminChoices.length, 'the administrator can choose a real available slot in the staff form');
    const adminStart = adminChoices[0];
    setValue(adminBrowser, adminSelectors[1], adminStart);
    press(adminBrowser, 'Confirm appointment', 'confirm the administrator booking from the rendered form');
    await waitForWorkflowClosed(adminBrowser);
    await waitForText(adminBrowser, 'Appointment confirmed. Share the booking ID with the patient.');
    const adminCreated = await service.from('appointments').select('id,booking_reference,status,patient_record_id,starts_at')
      .eq('starts_at', adminStart).eq('doctor', DOCTOR).eq('service', SERVICE)
      .eq('patient_record_id', record.data.id).order('created_at', { ascending: false }).limit(1).single();
    assert.ifError(adminCreated.error);
    assert.equal(adminCreated.data.status, 'confirmed', 'administrator creation is confirmed through the rendered staff flow');
    assert.equal(adminBrowser.window.document.querySelector('[data-testid="staff-booking-reference"]')?.textContent, adminCreated.data.booking_reference ?? adminCreated.data.id, 'administrator bookings also display the readable booking reference');
    const adminRowSelector = `[data-appointment-id="${adminCreated.data.id}"]`;
    const adminEditDeadline = Date.now() + 5_000;
    let adminEdit = adminBrowser.window.document.querySelector(`${adminRowSelector} button[title="Edit appointment and patient details"]`);
    while (!adminEdit && Date.now() < adminEditDeadline) {
      await tick(25);
      adminEdit = adminBrowser.window.document.querySelector(`${adminRowSelector} button[title="Edit appointment and patient details"]`);
    }
    assert.ok(adminEdit, 'administrator can edit the newly booked appointment in the rendered roster');
    adminEdit.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const adminEditDialog = await waitForWorkflow(adminBrowser);
    const adminRescheduleDay = addDays(targetDay, 14);
    setValue(adminBrowser, adminEditDialog.querySelector('input[type="date"]'), adminRescheduleDay);
    const adminEditSelectors = [...adminEditDialog.querySelectorAll('select')];
    const adminEditSlotDeadline = Date.now() + 10_000;
    let adminEditChoices = [];
    while (Date.now() < adminEditSlotDeadline) {
      adminEditChoices = [...adminEditSelectors[1].options].map((option) => option.value).filter((value) =>
        value && new Date(value).toISOString().slice(0, 10) === adminRescheduleDay,
      );
      if (adminEditChoices.length) break;
      await tick(25);
    }
    assert.ok(adminEditChoices.length, 'administrator can choose an available reschedule time');
    const adminMovedStart = adminEditChoices[0];
    setValue(adminBrowser, adminEditSelectors[1], adminMovedStart);
    press(adminBrowser, 'Save changes', 'reschedule the appointment as administrator');
    await waitForWorkflowClosed(adminBrowser);
    await waitForText(adminBrowser, 'Changes saved. Contact the patient manually.');
    const adminRescheduled = await service.from('appointments').select('status,starts_at')
      .eq('id', adminCreated.data.id).single();
    assert.ifError(adminRescheduled.error);
    assert.equal(adminRescheduled.data.status, 'confirmed');
    assert.equal(new Date(adminRescheduled.data.starts_at).toISOString(), new Date(adminMovedStart).toISOString());

    const adminCancelDeadline = Date.now() + 5_000;
    let adminCancel = adminBrowser.window.document.querySelector(`${adminRowSelector} button[title="Cancel Appointment"]`);
    while (!adminCancel && Date.now() < adminCancelDeadline) {
      await tick(25);
      adminCancel = adminBrowser.window.document.querySelector(`${adminRowSelector} button[title="Cancel Appointment"]`);
    }
    assert.ok(adminCancel, 'administrator can cancel from the rendered roster');
    adminCancel.dispatchEvent(new adminBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(adminBrowser, 'Appointment cancelled. Contact the patient manually.');
    const adminCancelled = await service.from('appointments').select('status').eq('id', adminCreated.data.id).single();
    assert.ifError(adminCancelled.error);
    assert.equal(adminCancelled.data.status, 'cancelled', 'administrator cancellation preserves the appointment row');
    assert.equal(await readMailpitMessageCount(), mailpitMessageBaseline, 'staff booking, editing, rescheduling, and cancellation send no e-mail notifications');
  });

  test('receptionist creates a new patient with a booking, edits and reschedules atomically, then cancels', async () => {
    const mailpitBaseline = await readMailpitMessageCount();
    const patientName = `Issue 16 New Patient ${RUN_TAG}`;
    const patientPhone = FIXTURE_PHONE(16);
    setValue(recepBrowser, inputByType(recepBrowser, 'search'), '');
    press(recepBrowser, 'New Appointment', 'open staff booking for a new patient');
    const dialog = await waitForWorkflow(recepBrowser);
    const newPatientButton = [...dialog.querySelectorAll('button')].find((button) => button.textContent.trim() === 'New patient');
    assert.ok(newPatientButton, 'the receptionist can create a new patient as part of booking');
    newPatientButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, 'Patient name');
    const nameLabel = [...dialog.querySelectorAll('label')].find((label) => label.textContent.includes('Patient name'));
    const nameInput = nameLabel?.querySelector('input');
    assert.ok(nameInput, 'new patient name field is shown');
    setValue(recepBrowser, nameInput, patientName);
    setValue(recepBrowser, dialog.querySelector('input[type="tel"]'), patientPhone);

    const selectors = [...dialog.querySelectorAll('select')];
    const waitForOption = async (select, value) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if ([...select.options].some((option) => option.value === value)) return;
        await tick(25);
      }
      assert.fail(`select option "${value}" never rendered`);
    };
    await waitForOption(selectors[0], DOCTOR);
    setValue(recepBrowser, selectors[0], DOCTOR);
    const serviceChoice = dialog.querySelector(`[data-service-slug="${SERVICE}"]`);
    assert.ok(serviceChoice, 'the offered service appears as a selectable service');
    serviceChoice.click();
    setValue(recepBrowser, dialog.querySelector('input[type="date"]'), targetDay);
    const slotDeadline = Date.now() + 10_000;
    let choices = [];
    while (Date.now() < slotDeadline) {
      choices = [...selectors[1].options].map((option) => option.value).filter(Boolean);
      if (choices.length) break;
      await tick(25);
    }
    assert.ok(choices.length, 'the server supplies slots for the selected synthetic schedule');
    const firstStart = choices[0];
    setValue(recepBrowser, selectors[1], firstStart);
    press(recepBrowser, 'Confirm appointment', 'create a new patient and confirmed appointment');
    await waitForWorkflowClosed(recepBrowser);
    await waitForText(recepBrowser, 'Appointment confirmed. Share the booking ID with the patient.');
    // The booking lands on targetDay (Cairo today + 3); widen the roster the
    // same way a human would before asserting the row renders.
    await ensureAllDates(recepBrowser, 'receptionist all-dates toggle before the roster check');

    const patient = await service.from('patient_records').select('id,full_name,phone').eq('phone', STORED_FIXTURE_PHONE(16)).single();
    assert.ifError(patient.error);
    assert.equal(patient.data.full_name, patientName, 'the new contact-only patient record is stored');
    let created = await service.from('appointments').select('*')
      .eq('starts_at', firstStart).eq('doctor', DOCTOR).eq('service', SERVICE)
      .eq('patient_record_id', patient.data.id).single();
    assert.ifError(created.error);
    assert.equal(created.data.patient_record_id, patient.data.id, 'the new appointment links its newly created patient record');
    const sharedRef13 = created.data.booking_reference ?? created.data.id;
    assert.equal(recepBrowser.window.document.querySelector('[data-testid="staff-booking-reference"]')?.textContent, sharedRef13, 'the receptionist sees the readable booking reference to share');
    assert.ok(!recepBrowser.window.document.querySelector('a[href^="/appointment/"]'), 'no Booking-ID tracking URL is offered to patients');

    // The fresh row renders on the server-paged roster once the live reload
    // lands (debounced 250 ms + the fetch itself); poll with the same
    // patience a human scan grants.
    let row = null;
    const rowDeadline = Date.now() + 5_000;
    while (!row && Date.now() < rowDeadline) {
      row = recepBrowser.window.document.querySelector(`[data-appointment-id="${created.data.id}"]`);
      if (!row) await tick(25);
    }
    assert.ok(row, 'the confirmed staff appointment appears in the receptionist roster');
    const editDeadline = Date.now() + 5_000;
    let edit = row.querySelector('button[title="Edit appointment and patient details"]');
    while (!edit && Date.now() < editDeadline) {
      await tick(25);
      row = recepBrowser.window.document.querySelector(`[data-appointment-id="${created.data.id}"]`);
      edit = row?.querySelector('button[title="Edit appointment and patient details"]');
    }
    assert.ok(edit, 'the receptionist can edit the appointment');
    edit.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const editDialog = await waitForWorkflow(recepBrowser);
    const editPhone = editDialog.querySelector('input[type="tel"]');
    setValue(recepBrowser, editPhone, FIXTURE_PHONE(17));
    const editSelectors = [...editDialog.querySelectorAll('select')];
    await waitForOption(editSelectors[0], ALTERNATE_DOCTOR);
    setValue(recepBrowser, editSelectors[0], ALTERNATE_DOCTOR);
    const alternateServiceChoice = editDialog.querySelector(`[data-service-slug="${ALTERNATE_SERVICE}"]`);
    assert.ok(alternateServiceChoice, 'the newly selected doctor offers the existing service');
    alternateServiceChoice.click();
    const editDay = addDays(targetDay, 7);
    setValue(recepBrowser, editDialog.querySelector('input[type="date"]'), editDay);
    const editSlotDeadline = Date.now() + 10_000;
    let editChoices = [];
    while (Date.now() < editSlotDeadline) {
      editChoices = [...editSelectors[1].options].map((option) => option.value).filter((value) =>
        value && new Date(value).toISOString().slice(0, 10) === editDay,
      );
      if (editChoices.some((value) => value !== firstStart)) break;
      await tick(25);
    }
    assert.ok(editChoices.length, 'edit availability excludes the appointment being moved');
    const movedStart = editChoices.find((value) => value !== firstStart);
    assert.notEqual(movedStart, firstStart, 'the rescheduled start changes');
    setValue(recepBrowser, editSelectors[1], movedStart);
    press(recepBrowser, 'Save changes', 'save contact and appointment changes');
    await waitForText(recepBrowser, 'Changes saved. Contact the patient manually.');

    created = await service.from('appointments').select('id,phone,doctor,service,starts_at,status,patient_record_id').eq('id', created.data.id).single();
    assert.ifError(created.error);
    assert.equal(created.data.phone, FIXTURE_PHONE(17), 'appointment contact is corrected');
    assert.equal(created.data.doctor, ALTERNATE_DOCTOR, 'staff can move the appointment to another eligible doctor');
    assert.equal(created.data.service, ALTERNATE_SERVICE, 'staff can change an appointment to another service offered by the doctor');
    assert.equal(new Date(created.data.starts_at).toISOString(), new Date(movedStart).toISOString(), 'the appointment moves to the selected available time');
    assert.equal(created.data.status, 'confirmed', 'the confirmed appointment stays confirmed after rescheduling');
    const updatedPatient = await service.from('patient_records').select('phone').eq('id', patient.data.id).single();
    assert.ifError(updatedPatient.error);
    assert.equal(updatedPatient.data.phone, STORED_FIXTURE_PHONE(17), 'linked patient contact details are normalized as well');

    // The server-paged roster re-renders ~250 ms after a save. The edit
    // dialog inherits doctor/service/time from the ROSTER ROW, so wait until
    // the visible row actually carries the moved state; a stale row would
    // hand the race scenario the old doctor and break its conflict outcome.
    await waitForText(recepBrowser, FIXTURE_PHONE(17), { timeout: 5_000 });
    await waitForText(recepBrowser, addDays(targetDay, 7), { timeout: 5_000 });

    const reception = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInError } = await reception.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInError);
    const updatedRow = recepBrowser.window.document.querySelector(`[data-appointment-id="${created.data.id}"]`);
    let editAgain = updatedRow?.querySelector('button[title="Edit appointment and patient details"]');
    const reopenDeadline = Date.now() + 5_000;
    while (!editAgain && Date.now() < reopenDeadline) {
      await tick(25);
      editAgain = recepBrowser.window.document.querySelector(`[data-appointment-id="${created.data.id}"] button[title="Edit appointment and patient details"]`);
    }
    assert.ok(editAgain, `the receptionist can reopen the appointment after editing: ${updatedRow?.textContent.replace(/\s+/g, ' ').trim() ?? 'row missing'}`);
    editAgain.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const conflictDialog = await waitForWorkflow(recepBrowser);
    setValue(recepBrowser, conflictDialog.querySelector('input[type="date"]'), targetDay);
    const conflictSelects = [...conflictDialog.querySelectorAll('select')];
    const conflictDeadline = Date.now() + 10_000;
    let conflictChoices = [];
    while (Date.now() < conflictDeadline) {
      conflictChoices = [...conflictSelects[1].options].map((option) => option.value).filter((value) =>
        value && new Date(value).toISOString().slice(0, 10) === targetDay,
      );
      if (conflictChoices.length) break;
      await tick(25);
    }
    assert.ok(conflictChoices.length, 'the reschedule form shows currently available slots');
    const racedStart = conflictChoices[0];
    const competingBooking = await reception.rpc('staff_create_appointment', {
      p_doctor: ALTERNATE_DOCTOR, p_service: ALTERNATE_SERVICE, p_start: racedStart,
      p_full_name: `Issue 16 Competing Patient ${RUN_TAG}`, p_phone: FIXTURE_PHONE(18),
    });
    assert.ifError(competingBooking.error);
    assert.equal(competingBooking.data.ok, true, 'a competing receptionist booking takes the selected slot');
    setValue(recepBrowser, conflictSelects[1], racedStart);
    press(recepBrowser, 'Save changes', 'attempt to reschedule into a slot booked moments ago');
    await waitForText(recepBrowser, 'That time was just booked by someone else. Please choose another time.');
    const afterConflict = await service.from('appointments').select('phone,starts_at,status').eq('id', created.data.id).single();
    assert.ifError(afterConflict.error);
    assert.equal(new Date(afterConflict.data.starts_at).toISOString(), new Date(movedStart).toISOString(), 'failed reschedule keeps the old reservation');
    assert.equal(afterConflict.data.phone, FIXTURE_PHONE(17), 'failed reschedule preserves the corrected contact details');

    const closeConflict = [...conflictDialog.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Close');
    closeConflict.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const rowBeforeCancel = recepBrowser.window.document.querySelector(`[data-appointment-id="${created.data.id}"]`);
    const cancel = rowBeforeCancel?.querySelector('button[title="Cancel Appointment"]');
    assert.ok(cancel, 'the receptionist can cancel a confirmed appointment');
    cancel.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, 'Appointment cancelled. Contact the patient manually.');
    const cancelled = await service.from('appointments').select('status').eq('id', created.data.id).single();
    assert.ifError(cancelled.error);
    assert.equal(cancelled.data.status, 'cancelled', 'cancel keeps the appointment history row');
    const released = await service.rpc('available_slots', {
      p_doctor: ALTERNATE_DOCTOR, p_service: ALTERNATE_SERVICE, p_day: addDays(targetDay, 7),
    });
    assert.ifError(released.error);
    assert.ok(released.data.slots.some((slot) => slot.start === movedStart), 'the cancelled appointment releases its time');

    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const deniedSlots = await anon.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay, p_exclude_appointment_id: null,
    });
    assert.ok(deniedSlots.error, 'anonymous visitors cannot call the staff-only availability RPC');
    const deniedCreate = await anon.rpc('staff_create_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: bookedStart,
      p_full_name: `Anonymous ${RUN_TAG}`, p_phone: FIXTURE_PHONE(18),
    });
    assert.ok(deniedCreate.error, 'anonymous visitors cannot create through the staff-only RPC');
    assert.equal(await readMailpitMessageCount(), mailpitBaseline, 'new-patient booking, failed reschedule, and cancellation send no e-mail notifications');
  });

  test('signed-in receptionist via raw API cannot administer services, eligibility, or schedules', async () => {
    const reception = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInErr } = await reception.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);

    // The server-side role check agrees with the UI: not an administrator.
    const role = await reception.rpc('is_clinic_administrator');
    assert.ifError(role.error);
    assert.equal(role.data, false, 'is_clinic_administrator() is server-authoritative for this session');

    const doctorBefore = await service.from('doctors').select('bio_en').eq('slug', DOCTOR).single();
    assert.ifError(doctorBefore.error);
    const doctorInsert = await reception.from('doctors').insert({
      slug: `dr-reception-denied-${RUN_TAG}`,
      name_ar: 'مرفوض', name_en: 'Denied Doctor', specialty_ar: 'اختبار', specialty_en: 'Testing',
    });
    assert.ok(doctorInsert.error, 'a receptionist cannot create doctor profiles');
    assert.equal(doctorInsert.error.code, '42501');
    const doctorUpdate = await reception
      .from('doctors')
      .update({ bio_en: 'unauthorized receptionist edit' })
      .eq('slug', DOCTOR)
      .select('slug');
    assert.ifError(doctorUpdate.error);
    assert.equal((doctorUpdate.data ?? []).length, 0, 'a receptionist updates zero doctor profiles');
    const doctorAfter = await service.from('doctors').select('bio_en').eq('slug', DOCTOR).single();
    assert.ifError(doctorAfter.error);
    assert.deepEqual(doctorAfter.data, doctorBefore.data, 'the doctor profile was not changed');

    // INSERT attempts (WITH CHECK fails -> PostgREST error, code 42501):
    const hoursInsert = await reception.from('doctor_weekly_hours').insert({
      doctor_slug: DOCTOR, weekday: targetWeekday, starts_at_local: '20:00:00', ends_at_local: '21:00:00',
    });
    assert.ok(hoursInsert.error, 'schedule edit insert is refused');
    assert.equal(hoursInsert.error.code, '42501');

    const exceptionInsert = await reception.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: addDays(cairoToday(), 8), kind: 'closed',
    });
    assert.ok(exceptionInsert.error, 'closure insert is refused');
    assert.equal(exceptionInsert.error.code, '42501');

    const eligibilityInsert = await reception.from('doctor_services').insert({
      doctor_slug: DOCTOR, service_slug: 'teeth-cleaning',
    });
    assert.ok(eligibilityInsert.error, 'eligibility insert is refused');
    assert.equal(eligibilityInsert.error.code, '42501');

    // UPDATE/DELETE attempts are RLS-silenced to ZERO rows, so each is
    // verified against actual server state, not just the empty response.
    const serviceValue = await service
      .from('services').select('duration_minutes, buffer_minutes').eq('slug', SERVICE).single();
    assert.ifError(serviceValue.error);

    const serviceUpdate = await reception
      .from('services')
      .update({ buffer_minutes: 99 })
      .eq('slug', SERVICE)
      .select('slug');
    assert.ifError(serviceUpdate.error);
    assert.equal((serviceUpdate.data ?? []).length, 0, 'receptionist updates zero service rows');

    const serviceAfter = await service
      .from('services').select('duration_minutes, buffer_minutes').eq('slug', SERVICE).single();
    assert.ifError(serviceAfter.error);
    assert.deepEqual(serviceAfter.data, serviceValue.data, 'the service configuration was not changed');

    const eligibilityDelete = await reception
      .from('doctor_services')
      .delete()
      .match({ doctor_slug: DOCTOR, service_slug: SERVICE })
      .select('doctor_slug');
    assert.ifError(eligibilityDelete.error);
    assert.equal((eligibilityDelete.data ?? []).length, 0, 'receptionist deletes zero eligibility rows');
    const eligibilityAfter = await service
      .from('doctor_services').select('service_slug').eq('doctor_slug', DOCTOR);
    assert.ok((eligibilityAfter.data ?? []).some((r) => r.service_slug === SERVICE), 'eligibility survives');

    // Administration tables are not even readable for this role.
    const scheduleReads = await Promise.all([
      reception.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
      reception.from('schedule_exceptions').select('*').eq('doctor_slug', DOCTOR),
    ]);
    for (const r of scheduleReads) {
      assert.ok(r.error || r.data.length === 0, 'receptionist cannot read schedule administration tables');
    }

    // Role self-assignment also fails through the API: the roster grants no
    // write privilege to authenticated users.
    const selfRow = await service
      .from('staff_members').select('user_id').eq('display_name', 'Demo Receptionist (test)').single();
    assert.ifError(selfRow.error);
    const roleUpdate = await reception
      .from('staff_members')
      .update({ role: 'administrator' })
      .eq('user_id', selfRow.data.user_id);
    assert.ok(roleUpdate.error, 'self-assigning the administrator role is refused');
    // No UPDATE grant and no policy covers this table: PostgREST answers with
    // a permission/RLS denial rather than silently zero rows here.
    assert.ok(
      ['42501', 'PGRST301'].includes(roleUpdate.error.code ?? ''),
      `unexpected refusal code: ${roleUpdate.error.code}`,
    );

    // The shared appointment workflow still works over the raw API.
    const apptUpdate = await reception
      .from('appointments')
      .update({ status: 'cancelled' })
      .eq('id', bookedAppointmentId)
      .select('status');
    assert.ifError(apptUpdate.error);
    assert.equal((apptUpdate.data ?? []).length, 1, 'receptionist still manages appointments');
  });

  test('signed-in administrator via raw API administers clinic data, including doctor profiles', async () => {
    const admin = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInErr } = await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);

    const role = await admin.rpc('is_clinic_administrator');
    assert.ifError(role.error);
    assert.equal(role.data, true, 'the administrator session passes the server-side role check');

    const doctorInsert = await admin.from('doctors').insert({
      slug: ADMIN_CREATED_DOCTOR,
      name_ar: 'د. مسؤول الاختبار',
      name_en: 'Admin Test Doctor',
      specialty_ar: 'اختبار',
      specialty_en: 'Testing',
    }).select('slug');
    assert.ifError(doctorInsert.error);
    assert.equal(doctorInsert.data.length, 1, 'the administrator can create doctor profiles');

    const doctorUpdate = await admin
      .from('doctors')
      .update({ bio_en: `Administrator profile edit ${RUN_TAG}` })
      .eq('slug', ADMIN_CREATED_DOCTOR)
      .select('slug');
    assert.ifError(doctorUpdate.error);
    assert.equal(doctorUpdate.data.length, 1, 'the administrator can edit doctor profiles');

    const existingDoctorUpdate = await admin
      .from('doctors')
      .update({ bio_en: `Administrator profile edit ${RUN_TAG}` })
      .eq('slug', DOCTOR)
      .select('slug');
    assert.ifError(existingDoctorUpdate.error);
    assert.equal(existingDoctorUpdate.data.length, 1, 'the administrator can edit existing doctor profiles');

    const hoursInsert = await admin.from('doctor_weekly_hours').insert({
      doctor_slug: DOCTOR, weekday: (targetWeekday + 1) % 7, starts_at_local: '08:00:00', ends_at_local: '09:00:00',
    }).select('id');
    assert.ifError(hoursInsert.error);
    assert.ok(hoursInsert.data.length === 1);

    const exceptionInsert = await admin.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: addDays(cairoToday(), 9), kind: 'hours',
      starts_at_local: '10:00:00', ends_at_local: '12:00:00',
      reason_ar: '', reason_en: `issue 11 admin exception ${RUN_TAG}`,
    });
    assert.ifError(exceptionInsert.error);

    const eligibilityInsert = await admin.from('doctor_services').insert({
      doctor_slug: DOCTOR, service_slug: 'teeth-whitening',
    });
    assert.ifError(eligibilityInsert.error);

    // Eligibility cleanup for this extra pair only (the doctor cascade
    // covers the rest in `after`).
    const del = await admin
      .from('doctor_services')
      .delete()
      .match({ doctor_slug: DOCTOR, service_slug: 'teeth-whitening' });
    assert.ifError(del.error);

    const doctorDeactivate = await admin
      .from('doctors')
      .update({ is_active: false })
      .eq('slug', ADMIN_CREATED_DOCTOR)
      .select('slug');
    assert.ifError(doctorDeactivate.error);
    assert.equal(doctorDeactivate.data.length, 1, 'the administrator can deactivate a doctor profile');

    // Reading administration tables works for this role.
    const { data: hours } = await admin
      .from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR);
    assert.ok(hours.length >= 2, 'the administrator reads the schedule');
  });

  test('administrator manages the finance ledger while receptionist and anonymous access are denied (issue #49)', async () => {
    press(adminBrowser, 'Revenue & Expenses', 'open administrator finance ledger');
    await waitForText(adminBrowser, 'Record amounts actually collected or paid.');
    const form = adminBrowser.window.document.querySelector('[data-testid="finance-entry-form"]');
    assert.ok(form, 'the finance entry form is rendered only in the administrator panel');
    setValue(adminBrowser, form.querySelector('input[type="number"]'), '125.50');
    setValue(adminBrowser, form.querySelector('input[type="date"]'), cairoToday());
    const textInputs = [...form.querySelectorAll('input:not([type])')];
    assert.ok(textInputs.length >= 1, 'category input is rendered');
    setValue(adminBrowser, textInputs[0], `Consultation ${RUN_TAG}`);
    setValue(adminBrowser, form.querySelector('textarea'), 'Collected in reception');
    press(adminBrowser, 'Add entry', 'create an audited clinic revenue entry');
    await waitForText(adminBrowser, `Consultation ${RUN_TAG}`);
    const created = await service.from('clinic_finance_entries').select('*').eq('category', `Consultation ${RUN_TAG}`).single();
    assert.ifError(created.error);
    financeEntryIds.push(created.data.id);
    const adminClient = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: signedIn, error: signedInError } = await adminClient.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signedInError);
    const adminId = signedIn.user.id;
    assert.equal(created.data.currency, 'EGP');
    assert.equal(created.data.created_by, adminId, 'creator is stamped by the database');
    assert.equal(created.data.updated_by, adminId, 'initial updater is stamped by the database');

    const correction = [...adminBrowser.window.document.querySelectorAll('[data-testid="finance-entry-row"] button')]
      .find((button) => button.textContent.includes('Correct'));
    assert.ok(correction, 'the admin can correct a ledger entry');
    correction.click();
    setValue(adminBrowser, form.querySelector('input[type="number"]'), '150.75');
    setValue(adminBrowser, form.querySelector('textarea'), 'Corrected amount after reconciliation');
    press(adminBrowser, 'Save correction', 'save the audited correction');
    await waitForText(adminBrowser, '150.75');
    const corrected = await service.from('clinic_finance_entries').select('*').eq('id', created.data.id).single();
    assert.ifError(corrected.error);
    assert.equal(Number(corrected.data.amount), 150.75);
    assert.equal(corrected.data.created_by, created.data.created_by, 'correction preserves creator');
    assert.equal(corrected.data.created_at, created.data.created_at, 'correction preserves creation time');
    assert.ok(new Date(corrected.data.updated_at) >= new Date(created.data.updated_at), 'correction advances the audit timestamp');

    const receptionist = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInError } = await receptionist.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInError);
    const anonymous = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const [receptionRead, anonRead] = await Promise.all([
      receptionist.from('clinic_finance_entries').select('id').eq('id', created.data.id),
      anonymous.from('clinic_finance_entries').select('id').eq('id', created.data.id),
    ]);
    assert.ok(receptionRead.error || receptionRead.data.length === 0, 'reception cannot read ledger rows');
    assert.ok(anonRead.error || anonRead.data.length === 0, 'anonymous callers cannot read ledger rows');
    const [receptionInsert, anonInsert] = await Promise.all([
      receptionist.from('clinic_finance_entries').insert({ kind: 'expense', amount: 1, currency: 'EGP', entry_date: cairoToday(), category: 'Denied', description: '' }),
      anonymous.from('clinic_finance_entries').insert({ kind: 'expense', amount: 1, currency: 'EGP', entry_date: cairoToday(), category: 'Denied', description: '' }),
    ]);
    assert.ok(receptionInsert.error, 'reception cannot insert ledger rows');
    assert.ok(anonInsert.error, 'anonymous callers cannot insert ledger rows');
    const deleteAttempt = await adminClient.from('clinic_finance_entries').delete().eq('id', created.data.id);
    assert.ok(deleteAttempt.error, 'even an administrator corrects entries instead of deleting the audit record');
  });

  test('CRM, staff waitlist, and admin analytics stay behind their role boundaries (issues #50–#52)', async () => {
    const admin = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const receptionist = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const anonymous = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const adminLogin = await admin.auth.signInWithPassword({ email: ADMIN_EMAIL, password: STAFF_PASSWORD });
    const recepLogin = await receptionist.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(adminLogin.error);
    assert.ifError(recepLogin.error);

    const phone = STORED_FIXTURE_PHONE(90);
    const patientInsert = await service.from('patient_records').insert({
      full_name: `Issue 46 CRM Patient ${RUN_TAG}`,
      phone,
      email: `issue46-crm-${RUN_TAG}@clinic-test.local`,
    }).select('id, patient_code').single();
    assert.ifError(patientInsert.error);

    // Rendered staff workspaces surface the new role-appropriate panels.
    press(recepBrowser, 'Waitlist', 'open receptionist waitlist');
    await waitForText(recepBrowser, 'Appointment waitlist');
    assert.ok(recepBrowser.window.document.querySelector('[data-testid="staff-waitlist-panel"]'));
    press(adminBrowser, 'Analytics & Reports', 'open administrator analytics');
    await waitForText(adminBrowser, 'Clinic analytics and reports');
    assert.ok(adminBrowser.window.document.querySelector('[data-testid="admin-analytics-panel"]'));

    // Reusable CRM profile, staff audit authors, and restricted table access.
    const update = await receptionist.rpc('update_patient_profile', {
      p_patient_id: patientInsert.data.id,
      p_full_name: `Issue 46 CRM Patient ${RUN_TAG}`,
      p_phone: phone,
      p_email: `issue46-crm-${RUN_TAG}@clinic-test.local`,
      p_date_of_birth: '1992-04-11',
      p_gender: 'female',
    });
    assert.ifError(update.error);
    assert.equal(update.data.ok, true, 'reception may update optional demographics through the shared RPC');
    const note = await receptionist.rpc('add_patient_admin_note', {
      p_patient_record_id: patientInsert.data.id, p_note: `Scheduling note ${RUN_TAG}`,
    });
    assert.ifError(note.error);
    assert.equal(note.data.ok, true);
    const contact = await receptionist.rpc('add_patient_contact_log', {
      p_patient_record_id: patientInsert.data.id,
      p_channel: 'phone', p_direction: 'outbound', p_summary: `Manual call ${RUN_TAG}`,
    });
    assert.ifError(contact.error);
    assert.equal(contact.data.ok, true);
    const profile = await admin.rpc('get_patient_profile', { p_patient_id: patientInsert.data.id });
    assert.ifError(profile.error);
    assert.equal(profile.data.patient.date_of_birth, '1992-04-11');
    assert.equal(profile.data.patient.gender, 'female');
    assert.equal(profile.data.appointments.length, 0, 'CRM starts without fabricated visit history');
    assert.equal(profile.data.notes[0].note, `Scheduling note ${RUN_TAG}`);
    assert.equal(profile.data.notes[0].staff_id, recepLogin.data.user.id, 'note author is taken from the signed-in staff identity');
    assert.equal(profile.data.contact_logs[0].staff_id, recepLogin.data.user.id, 'contact author is audited from the signed-in staff identity');
    assert.ok(profile.data.notes[0].created_at);
    assert.ok(profile.data.contact_logs[0].contact_time);
    const [directCrm, anonymousProfile, unauthorizedEdit] = await Promise.all([
      receptionist.from('patient_contact_logs').select('id').eq('patient_record_id', patientInsert.data.id),
      anonymous.rpc('get_patient_profile', { p_patient_id: patientInsert.data.id }),
      receptionist.from('patient_records').update({ full_name: 'bypass' }).eq('id', patientInsert.data.id),
    ]);
    assert.ok(directCrm.error, 'CRM rows cannot be read by direct table access');
    assert.ok(anonymousProfile.error || anonymousProfile.data?.ok === false, 'anonymous users cannot load a patient profile');
    assert.ok(unauthorizedEdit.error, 'demographic edits must pass through the validating RPC');

    press(recepBrowser, 'Patient Records', 'open patient records for CRM');
    await waitForText(recepBrowser, 'Search patient records');
    setValue(recepBrowser, patientRecordSearch(recepBrowser), phone);
    const patientButton = await waitForButton(recepBrowser, (button) => button.textContent.includes(`Issue 46 CRM Patient ${RUN_TAG}`), 'find CRM test record');
    patientButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, `Scheduling note ${RUN_TAG}`);
    assert.ok(recepBrowser.window.document.querySelector('[data-testid="patient-crm-profile"]'), 'reception sees the editable contact profile and CRM history');

    // Bilingual CRM UI: switch to Arabic and verify key section headings render
    // in Arabic using the existing language harness (localStorage key).  This
    // covers the missing bilingual CRM UI state identified in the spec review.
    recepBrowser.window.localStorage.setItem('clinic-language', 'ar');
    await recepBrowser.render('/src/pages/Staff.tsx');
    press(recepBrowser, 'سجلات المرضى', 'open patient records – Arabic CRM check');
    await waitForText(recepBrowser, 'بحث سجلات المرضى');
    setValue(recepBrowser, patientRecordSearch(recepBrowser, 'ar'), phone);
    const arPatientButton = await waitForButton(recepBrowser, (button) => button.textContent.includes(`Issue 46 CRM Patient ${RUN_TAG}`), 'find CRM record for Arabic render');
    arPatientButton.dispatchEvent(new recepBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(recepBrowser, `Scheduling note ${RUN_TAG}`);
    const crmArText = (recepBrowser.window.document.body?.textContent ?? '').replace(/\s+/g, ' ');
    assert.ok(crmArText.includes('\u0633\u062C\u0644 \u0627\u0644\u062A\u0648\u0627\u0635\u0644'), 'CRM renders contact-log heading in Arabic');
    assert.ok(crmArText.includes('\u0645\u0644\u0627\u062D\u0638\u0627\u062A \u0625\u062F\u0627\u0631\u064A\u0629'), 'CRM renders notes heading in Arabic');
    // Restore English so subsequent assertions match English visible text.
    recepBrowser.window.localStorage.setItem('clinic-language', 'en');
    await recepBrowser.render('/src/pages/Staff.tsx');

    // Public request accepts contact details but creates no appointment.
    const publicPhone = STORED_FIXTURE_PHONE(91);
    const publicRequest = await anonymous.rpc('submit_waitlist_request', {
      p_doctor: DOCTOR,
      p_services: [ALTERNATE_SERVICE],
      p_full_name: `Issue 46 Public Waitlist ${RUN_TAG}`,
      p_phone: publicPhone,
      p_email: null,
      p_preferred_date_start: targetDay,
      p_preferred_date_end: targetDay,
      p_preferred_time_of_day: 'any',
      p_notes: null,
    });
    assert.ifError(publicRequest.error);
    assert.equal(publicRequest.data.ok, true);
    const publicAppointments = await service.from('appointments').select('id').eq('phone', publicPhone);
    assert.ifError(publicAppointments.error);
    assert.equal(publicAppointments.data.length, 0, 'waitlist submission does not create an appointment');
    const publicTableRead = await anonymous.from('waitlist_requests').select('id');
    assert.ok(publicTableRead.error, 'waitlist rows are never public-readable');

    // Drive the actual public no-availability form against a synthetic
    // closed date, while keeping all patient identity and request data unique.
    const closedDate = addDays(targetDay, 2);
    const closedDay = await service.from('schedule_exceptions').insert({
      doctor_slug: DOCTOR, exception_date: closedDate, kind: 'closed',
      reason_ar: 'اختبار قائمة الانتظار', reason_en: `Issue 46 waitlist test ${RUN_TAG}`,
    }).select('id').single();
    assert.ifError(closedDay.error);
    const publicBrowser = makeBrowser(adminServer, 'http://localhost:3000/issue46-public-booking');
    try {
      await publicBrowser.render('/src/pages/Booking.tsx');
      await waitForText(publicBrowser, 'Select a Doctor First');
      await waitForText(publicBrowser, DOCTOR_NAME);
      press(publicBrowser, DOCTOR_NAME, 'select doctor for no-slot waitlist test');
      await waitForText(publicBrowser, ALTERNATE_SERVICE_NAME);
      press(publicBrowser, ALTERNATE_SERVICE_NAME, 'select service for no-slot waitlist test');
      const continueToDate = expectButton(publicBrowser, 'Continue to Date & Time', 'continue after selecting a waitlist service');
      const continueDeadline = Date.now() + 2_000;
      while (continueToDate.disabled && Date.now() < continueDeadline) await tick(20);
      assert.ok(!continueToDate.disabled, 'selecting a service enables the date step');
      press(publicBrowser, 'Continue to Date & Time', 'continue to the no-slot date');
      await waitForText(publicBrowser, 'Select Date (Next 30 Days)');
      setValue(publicBrowser, inputByType(publicBrowser, 'date'), closedDate);
      await waitForText(publicBrowser, 'Join the waitlist');
      setValue(publicBrowser, publicBrowser.window.document.querySelector('input[name="waitlistName"]'), `Issue 46 UI Waitlist ${RUN_TAG}`);
      const uiPhone = STORED_FIXTURE_PHONE(92);
      setValue(publicBrowser, publicBrowser.window.document.querySelector('input[name="waitlistPhone"]'), uiPhone);
      press(publicBrowser, 'Submit waitlist request', 'submit the public waitlist form');
      await waitForText(publicBrowser, 'Your request was recorded for this date. It is not a confirmed booking');
      const uiPatient = await service.from('patient_records').select('id').eq('phone', uiPhone).single();
      assert.ifError(uiPatient.error);
      const uiRequests = await service.from('waitlist_requests').select('id').eq('patient_record_id', uiPatient.data.id);
      assert.ifError(uiRequests.error);
      assert.equal(uiRequests.data.length, 1, 'the rendered public form persisted one request');
      const uiAppointments = await service.from('appointments').select('id').eq('phone', uiPhone);
      assert.ifError(uiAppointments.error);
      assert.equal(uiAppointments.data.length, 0, 'the public form did not book the closed date');
    } finally {
      publicBrowser.close();
      const exceptionCleanup = await service.from('schedule_exceptions').delete().eq('id', closedDay.data.id);
      assert.ifError(exceptionCleanup.error);
    }

    const staffRequest = await receptionist.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientInsert.data.id,
      p_doctor: DOCTOR,
      p_services: [SERVICE, ALTERNATE_SERVICE],
      p_preferred_date_start: addDays(targetDay, 7),
      p_preferred_date_end: addDays(targetDay, 7),
      p_preferred_time_of_day: 'any',
      p_notes: `Waitlist note ${RUN_TAG}`,
    });
    assert.ifError(staffRequest.error);
    assert.equal(staffRequest.data.ok, true);
    const noAppointmentYet = await service.from('appointments').select('id').eq('patient_record_id', patientInsert.data.id);
    assert.ifError(noAppointmentYet.error);
    assert.equal(noAppointmentYet.data.length, 0, 'staff request also does not create a booking');
    const listed = await receptionist.rpc('staff_list_waitlist_requests', {
      p_status: 'waiting', p_doctor: DOCTOR, p_service: ALTERNATE_SERVICE,
      p_query: patientInsert.data.patient_code, p_limit: 20, p_offset: 0,
    });
    assert.ifError(listed.error);
    assert.equal(listed.data.total, 1, 'staff filters are applied server-side');
    assert.equal(listed.data.rows[0].id, staffRequest.data.id);
    const withdrawnRequest = await receptionist.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientInsert.data.id,
      p_doctor: DOCTOR,
      p_services: [ALTERNATE_SERVICE],
      p_preferred_date_start: addDays(targetDay, 8),
      p_preferred_date_end: addDays(targetDay, 8),
      p_preferred_time_of_day: 'any',
      p_notes: `Withdrawn waitlist ${RUN_TAG}`,
    });
    assert.ifError(withdrawnRequest.error);
    const withdrawn = await receptionist.rpc('staff_update_waitlist_status', {
      p_waitlist_id: withdrawnRequest.data.id, p_status: 'withdrawn',
    });
    assert.ifError(withdrawn.error);
    assert.equal(withdrawn.data.ok, true, 'staff can withdraw a waiting request');
    const withdrawnFilter = await receptionist.rpc('staff_list_waitlist_requests', {
      p_status: 'withdrawn', p_doctor: DOCTOR, p_limit: 20, p_offset: 0,
    });
    assert.ifError(withdrawnFilter.error);
    assert.ok(withdrawnFilter.data.rows.some((row) => row.id === withdrawnRequest.data.id), 'status filters include withdrawn requests');

    const expiredRequest = await receptionist.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientInsert.data.id,
      p_doctor: DOCTOR,
      p_services: [ALTERNATE_SERVICE],
      p_preferred_date_start: addDays(targetDay, 9),
      p_preferred_date_end: addDays(targetDay, 9),
      p_preferred_time_of_day: 'any',
      p_notes: `Expired waitlist ${RUN_TAG}`,
    });
    assert.ifError(expiredRequest.error);
    const expired = await receptionist.rpc('staff_update_waitlist_status', {
      p_waitlist_id: expiredRequest.data.id, p_status: 'expired',
    });
    assert.ifError(expired.error);
    assert.equal(expired.data.ok, true, 'staff can expire a waiting request');
    const expiredFilter = await receptionist.rpc('staff_list_waitlist_requests', {
      p_status: 'expired', p_doctor: DOCTOR, p_limit: 20, p_offset: 0,
    });
    assert.ifError(expiredFilter.error);
    assert.ok(expiredFilter.data.rows.some((row) => row.id === expiredRequest.data.id), 'status filters include expired requests');
    const terminalExpired = await receptionist.rpc('staff_update_waitlist_status', {
      p_waitlist_id: expiredRequest.data.id, p_status: 'waiting',
    });
    assert.ifError(terminalExpired.error);
    assert.equal(terminalExpired.data.code, 'terminal_status', 'an expired request cannot be reopened');
    const anonymousList = await anonymous.rpc('staff_list_waitlist_requests', { p_limit: 20, p_offset: 0 });
    assert.ok(anonymousList.error, 'anonymous callers cannot invoke the staff list endpoint');

    const offerDay = addDays(targetDay, 7);
    const offeredSlotResult = await receptionist.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay, p_exclude_appointment_id: null,
    });
    assert.ifError(offeredSlotResult.error);
    assert.ok(offeredSlotResult.data.ok && offeredSlotResult.data.slots.length > 0, 'fixture schedule has a valid opening');
    const offeredStart = offeredSlotResult.data.slots[0].start;
    const offer = await receptionist.rpc('staff_update_waitlist_status', {
      p_waitlist_id: staffRequest.data.id, p_status: 'offered', p_offered_slot: offeredStart,
      p_contact_channel: 'phone', p_contact_summary: `Offered by phone ${RUN_TAG}`,
    });
    assert.ifError(offer.error);
    assert.equal(offer.data.ok, true);
    const stillOpen = await receptionist.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay, p_exclude_appointment_id: null,
    });
    assert.ifError(stillOpen.error);
    assert.ok(stillOpen.data.slots.some((slot) => slot.start === offeredStart), 'offering a slot does not reserve it');

    // The manual offer contact is appended to the patient CRM log with the
    // signed-in receptionist as the audited author (issue #51).
    const offerHistory = await receptionist.rpc('get_patient_profile', { p_patient_id: patientInsert.data.id });
    assert.ifError(offerHistory.error);
    const offerLog = offerHistory.data.contact_logs.find((entry) => entry.summary.includes(`Offered by phone ${RUN_TAG}`));
    assert.ok(offerLog, 'staff offering a slot appends the manual contact to the CRM history');
    assert.equal(offerLog.direction, 'outbound');
    assert.equal(offerLog.staff_id, recepLogin.data.user.id, 'the offer contact is audited from the signed-in staff identity');

    const booking = await receptionist.rpc('staff_create_appointment', {
      p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_start: offeredStart,
      p_patient_record_id: patientInsert.data.id, p_full_name: null, p_phone: null, p_email: null,
    });
    assert.ifError(booking.error);
    assert.equal(booking.data.ok, true, 'final waitlist booking uses the normal atomic appointment path');
    const booked = await receptionist.rpc('staff_confirm_waitlist_booking', {
      p_waitlist_id: staffRequest.data.id, p_booking_reference: booking.data.booking_reference,
    });
    assert.ifError(booked.error);
    assert.equal(booked.data.ok, true);
    const bookedPatientProfile = await receptionist.rpc('get_patient_profile', { p_patient_id: patientInsert.data.id });
    assert.ifError(bookedPatientProfile.error);
    assert.equal(bookedPatientProfile.data.appointments.length, 1, 'CRM history includes the newly booked visit');
    assert.deepEqual(
      bookedPatientProfile.data.appointments[0].services.map((serviceItem) => serviceItem.service),
      [SERVICE, ALTERNATE_SERVICE],
      'CRM retains the ordered multi-service appointment history',
    );
    const confirmedRace = await Promise.all([1, 2].map(() => receptionist.rpc('staff_confirm_waitlist_booking', {
      p_waitlist_id: staffRequest.data.id, p_booking_reference: booking.data.booking_reference,
    })));
    assert.equal(confirmedRace.filter((result) => result.data?.ok).length, 0, 'a booked request cannot be consumed twice');

    // Slot race (issue #51): an offer reserves nothing. When a competing
    // booking takes the offered time first, the waitlist patient's booking
    // attempt fails safely on the normal atomic path, the request itself is
    // untouched (stays offered), confirming the competitor's booking is
    // refused as a mismatch, and staff can only complete a fresh re-offer of
    // another real available time.
    const raceRequest = await receptionist.rpc('staff_create_waitlist_request', {
      p_patient_record_id: patientInsert.data.id,
      p_doctor: DOCTOR,
      p_services: [SERVICE, ALTERNATE_SERVICE],
      p_preferred_date_start: offerDay,
      p_preferred_date_end: offerDay,
      p_preferred_time_of_day: 'any',
      p_notes: `Slot race ${RUN_TAG}`,
    });
    assert.ifError(raceRequest.error);
    assert.equal(raceRequest.data.ok, true);
    // Fresh availability AFTER the confirmed booking: neighbouring starts of
    // the confirmed visit are no longer bookable.
    const { data: freshRaceSlots, error: freshRaceSlotsError } = await receptionist.rpc('staff_available_slots', {
      p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay, p_exclude_appointment_id: null,
    });
    assert.ifError(freshRaceSlotsError);
    const raceSlots = freshRaceSlots.slots.map((slot) => slot.start);
    assert.ok(raceSlots.length >= 2, 'the fixture schedule keeps spare openings for the race');
    const raceOffer = await receptionist.rpc('staff_update_waitlist_status', {
      p_waitlist_id: raceRequest.data.id, p_status: 'offered', p_offered_slot: raceSlots[0],
      p_contact_channel: 'phone', p_contact_summary: `Race offer ${RUN_TAG}`,
    });
    assert.ifError(raceOffer.error);
    assert.equal(raceOffer.data.ok, true, 'staff offer a real opening for the raced request');

    // The offer reserves nothing, so the competitor and the waitlist patient
    // may reach the same offered time at the same moment. Both fire the normal
    // atomic multi-service booking path CONCURRENTLY: the doctor-row lock and
    // the appointment overlap check make exactly one win; the loser is refused
    // with 'conflict' and both appointments stay internally consistent.
    const [competitorBooking, waitlistBooking] = await Promise.all([
      receptionist.rpc('staff_create_appointment', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_start: raceSlots[0],
        p_full_name: `Issue 51 Competing Race ${RUN_TAG}`, p_phone: FIXTURE_PHONE(97),
      }),
      receptionist.rpc('staff_create_appointment', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_start: raceSlots[0],
        p_patient_record_id: patientInsert.data.id, p_full_name: null, p_phone: null, p_email: null,
      }),
    ]);
    assert.ifError(competitorBooking.error);
    assert.ifError(waitlistBooking.error);
    const competitorWon = competitorBooking.data?.ok === true;
    assert.notEqual(competitorWon, waitlistBooking.data?.ok === true, 'exactly one concurrent booking wins the offered slot');
    const lostBooking = competitorWon ? waitlistBooking : competitorBooking;
    const winningBooking = competitorWon ? competitorBooking : waitlistBooking;
    assert.equal(lostBooking.data.code, 'conflict', 'the concurrent booking loser is refused as a conflicting reservation');
    assert.ok(winningBooking.data.id, 'the winning booking keeps its own atomic reservation');

    // An unrelated competitor (a different patient) can never satisfy the
    // offered waitlist request: confirming their booking reference is refused
    // and the request itself is untouched. When the waitlist patient won the
    // slot, the competitor books an unrelated opening to obtain a reference.
    if (!competitorWon) {
      const unrelated = await receptionist.rpc('staff_available_slots', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay, p_exclude_appointment_id: null,
      });
      assert.ifError(unrelated.error);
      assert.equal(unrelated.data.ok, true);
      const unrelatedStart = unrelated.data.slots.find((slot) => slot.start !== raceSlots[0])?.start;
      assert.ok(unrelatedStart, 'an unrelated opening exists for the competitor after a won race');
      const unrelatedBooking = await receptionist.rpc('staff_create_appointment', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_start: unrelatedStart,
        p_full_name: `Issue 51 Unrelated Competitor ${RUN_TAG}`, p_phone: FIXTURE_PHONE(97),
      });
      assert.ifError(unrelatedBooking.error);
      assert.equal(unrelatedBooking.data.ok, true);
      competitorBooking.data = unrelatedBooking.data;
    }
    const competitorConfirm = await receptionist.rpc('staff_confirm_waitlist_booking', {
      p_waitlist_id: raceRequest.data.id, p_booking_reference: competitorBooking.data.booking_reference,
    });
    assert.ifError(competitorConfirm.error);
    assert.equal(competitorConfirm.data.ok, false, 'the competitor booking can never satisfy the offered request');
    assert.equal(competitorConfirm.data.code, 'booking_mismatch', 'confirming against another patient fails as a mismatch');

    const raceStatusAfterRace = await service.from('waitlist_requests').select('status, offered_slot')
      .eq('id', raceRequest.data.id).single();
    assert.ifError(raceStatusAfterRace.error);
    assert.equal(raceStatusAfterRace.data.status, 'offered', 'the request stays offered after the race');
    assert.equal(new Date(raceStatusAfterRace.data.offered_slot).toISOString(), new Date(raceSlots[0]).toISOString());

    // The request may end booked ONLY through the waitlist patient's own
    // confirmed appointment: with the competitor winning the slot, staff
    // re-offer another real available time first.
    let raceConfirmReference = waitlistBooking.data.booking_reference;
    if (competitorWon) {
      const reofferSlots = await receptionist.rpc('staff_available_slots', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay, p_exclude_appointment_id: null,
      });
      assert.ifError(reofferSlots.error);
      const reofferStart = reofferSlots.data.slots.find((slot) => slot.start !== raceSlots[0])?.start;
      assert.ok(reofferStart, 'another opening exists to re-offer after the competitor won the race');
      const reoffer = await receptionist.rpc('staff_update_waitlist_status', {
        p_waitlist_id: raceRequest.data.id, p_status: 'offered', p_offered_slot: reofferStart,
        p_contact_channel: 'phone', p_contact_summary: `Race re-offer ${RUN_TAG}`,
      });
      assert.ifError(reoffer.error);
      assert.equal(reoffer.data.ok, true, 'staff re-offer another real available time');
      const raceBooking = await receptionist.rpc('staff_create_appointment', {
        p_doctor: DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_start: reofferStart,
        p_patient_record_id: patientInsert.data.id, p_full_name: null, p_phone: null, p_email: null,
      });
      assert.ifError(raceBooking.error);
      assert.equal(raceBooking.data.ok, true, 'the re-offered time books through the normal atomic path');
      raceConfirmReference = raceBooking.data.booking_reference;
    }
    const raceConfirm = await receptionist.rpc('staff_confirm_waitlist_booking', {
      p_waitlist_id: raceRequest.data.id, p_booking_reference: raceConfirmReference,
    });
    assert.ifError(raceConfirm.error);
    assert.equal(raceConfirm.data.ok, true, 'the waitlist confirmation completes with the patient’s own confirmed booking');
    const raceBookedStatus = await service.from('waitlist_requests').select('status').eq('id', raceRequest.data.id).single();
    assert.ifError(raceBookedStatus.error);
    assert.equal(raceBookedStatus.data.status, 'booked', 'the raced request ends booked only through a real confirmed appointment');

    // Issue #52: deterministic report fixture spans itemized multi-service
    // visits and ledger dates. The +7 day report window has only this test's
    // completed synthetic visits plus the existing confirmed waitlist races.
    const analyticsPatient = await service.from('patient_records').insert({
      full_name: `Issue 52 Analytics Patient ${RUN_TAG}`,
      phone: STORED_FIXTURE_PHONE(91),
      email: `issue52-analytics-${RUN_TAG}@clinic-test.local`,
    }).select('id').single();
    assert.ifError(analyticsPatient.error);
    const analyticsEligibility = await service.from('doctor_services').insert({
      doctor_slug: ALTERNATE_DOCTOR, service_slug: SERVICE,
    });
    assert.ifError(analyticsEligibility.error);
    const createAnalyticsAppointment = async (services) => {
      const available = await receptionist.rpc('staff_available_slots', {
        p_doctor: ALTERNATE_DOCTOR, p_services: [SERVICE, ALTERNATE_SERVICE], p_day: offerDay,
        p_exclude_appointment_id: null,
      });
      assert.ifError(available.error);
      assert.equal(available.data.ok, true, `the deterministic analytics day has open fixture slots: ${JSON.stringify(available.data)}`);
      const created = await receptionist.rpc('staff_create_appointment', {
        p_doctor: ALTERNATE_DOCTOR, p_services: services, p_start: available.data.slots[0].start,
        p_patient_record_id: analyticsPatient.data.id, p_full_name: null, p_phone: null, p_email: null,
      });
      assert.ifError(created.error);
      assert.equal(created.data.ok, true, 'the analytics fixture is created through the normal appointment API');
      return created.data;
    };
    const completedSingle = await createAnalyticsAppointment([SERVICE]);
    const completedMulti = await createAnalyticsAppointment([SERVICE, ALTERNATE_SERVICE]);
    const cancelledSingle = await createAnalyticsAppointment([ALTERNATE_SERVICE]);
    for (const appointment of [completedSingle, completedMulti]) {
      const markedCompleted = await service.from('appointments').update({ status: 'completed' }).eq('id', appointment.id);
      assert.ifError(markedCompleted.error);
    }
    const cancelled = await receptionist.rpc('staff_cancel_appointment', { p_id: cancelledSingle.id });
    assert.ifError(cancelled.error);
    assert.equal(cancelled.data.ok, true);

    const analyticsFinance = await admin.from('clinic_finance_entries').insert([
      { kind: 'revenue', amount: 345.67, currency: 'EGP', entry_date: offerDay, category: `Issue 52 Revenue ${RUN_TAG}`, description: 'deterministic analytics fixture' },
      { kind: 'expense', amount: 45.67, currency: 'EGP', entry_date: offerDay, category: `Issue 52 Expense ${RUN_TAG}`, description: 'deterministic analytics fixture' },
      { kind: 'revenue', amount: 8888.88, currency: 'EGP', entry_date: addDays(offerDay, 1), category: `Issue 52 Outside Range ${RUN_TAG}`, description: 'excluded by the report date range' },
    ]).select('id');
    assert.ifError(analyticsFinance.error);
    financeEntryIds.push(...analyticsFinance.data.map((entry) => entry.id));

    const analytics = await admin.rpc('admin_clinic_analytics', {
      p_from_date: offerDay, p_to_date: offerDay,
      p_doctor: ALTERNATE_DOCTOR, p_service: null, p_status: 'completed',
    });
    assert.ifError(analytics.error);
    assert.equal(analytics.data.ok, true);
    assert.deepEqual(analytics.data.date_range, { from: offerDay, to: offerDay });
    assert.equal(analytics.data.filters.doctor, ALTERNATE_DOCTOR);
    assert.equal(analytics.data.filters.service, null);
    assert.equal(analytics.data.filters.status, 'completed');
    assert.equal(analytics.data.summary.total_appointments, 2, 'date, doctor, and status filters select the two completed fixture visits');
    assert.equal(analytics.data.summary.unique_patients, 1);
    assert.deepEqual(analytics.data.summary.status_breakdown, { confirmed: 0, completed: 2, cancelled: 0, pending: 0 });
    assert.equal(analytics.data.completed_visits_per_doctor.find((visit) => visit.doctor_slug === ALTERNATE_DOCTOR)?.completed_count, 2);
    assert.equal(analytics.data.service_volumes.find((item) => item.service_slug === SERVICE)?.volume, 2, 'service volume counts itemized copies across completed appointments');
    assert.equal(analytics.data.service_volumes.find((item) => item.service_slug === ALTERNATE_SERVICE)?.volume, 1, 'multi-service visit contributes its second requested service');
    assert.equal(analytics.data.currency, 'EGP');
    assert.equal(analytics.data.finance.currency, 'EGP');
    assert.equal(analytics.data.finance.total_revenue, 345.67, 'only recorded in-range revenue contributes');
    assert.equal(analytics.data.finance.total_expenses, 45.67, 'only recorded in-range expenses contribute');
    assert.equal(analytics.data.finance.net_income, 300);
    assert.deepEqual(analytics.data.finance.daily_ledger, [{ date: offerDay, revenue: 345.67, expenses: 45.67, net: 300 }]);
    assert.deepEqual(analytics.data.finance.monthly_ledger, [{ month: offerDay.slice(0, 7), revenue: 345.67, expenses: 45.67, net: 300 }]);
    assert.match(analytics.data.finance.filter_note, /date range only/i);

    const serviceFiltered = await admin.rpc('admin_clinic_analytics', {
      p_from_date: offerDay, p_to_date: offerDay,
      p_doctor: ALTERNATE_DOCTOR, p_service: ALTERNATE_SERVICE, p_status: 'completed',
    });
    assert.ifError(serviceFiltered.error);
    assert.equal(serviceFiltered.data.summary.total_appointments, 1, 'service filtering selects only the itemized multi-service visit');
    assert.equal(serviceFiltered.data.completed_visits_per_doctor.find((visit) => visit.doctor_slug === ALTERNATE_DOCTOR)?.completed_count, 1);
    assert.equal(serviceFiltered.data.service_volumes[0].volume, 1);
    assert.equal(serviceFiltered.data.finance.total_revenue, 345.67, 'doctor/service/status filters do not rewrite the date-scoped finance ledger');

    const filteredExportRows = clinicAnalyticsExportRows(analytics.data, 'en');
    assert.ok(filteredExportRows.some((row) => row[0] === 'Doctor' && row[1] === ALTERNATE_DOCTOR));
    assert.ok(filteredExportRows.some((row) => row[0] === 'Appointment status' && row[1] === 'completed'));
    assert.ok(filteredExportRows.some((row) => row[0] === 'Appointments' && row[1] === 2));
    assert.ok(filteredExportRows.some((row) => row[0] === 'Recorded revenue' && row[1] === 345.67));
    assert.ok(filteredExportRows.some((row) => row[0] === 'Recorded expenses' && row[1] === 45.67));
    assert.ok(filteredExportRows.some((row) => row[0] === offerDay && row[3] === 300));
    assert.ok(filteredExportRows.some((row) => row[0] === offerDay.slice(0, 7) && row[3] === 300));
    let xlsxCapture;
    await exportClinicAnalytics('xlsx', analytics.data, 'en', {
      spreadsheet: (rows, filename) => { xlsxCapture = { rows, filename }; },
      printPdf: () => assert.fail('XLSX export must not invoke the PDF adapter'),
    });
    assert.equal(xlsxCapture.filename, `pure-smile-report-${offerDay}-${offerDay}.xlsx`);
    assert.deepEqual(xlsxCapture.rows, filteredExportRows, 'Excel adapter receives the same server-calculated rows as the dashboard');
    let pdfCapture;
    await exportClinicAnalytics('pdf', analytics.data, 'en', {
      spreadsheet: () => assert.fail('PDF export must not invoke the spreadsheet adapter'),
      printPdf: (html) => { pdfCapture = html; },
    });
    assert.match(pdfCapture, new RegExp(offerDay));
    assert.match(pdfCapture, /345\.67/);
    assert.match(pdfCapture, /45\.67/);
    assert.match(pdfCapture, /300/);

    const receptionAnalytics = await receptionist.rpc('admin_clinic_analytics', {
      p_from_date: cairoToday(), p_to_date: offerDay,
    });
    assert.ifError(receptionAnalytics.error);
    assert.equal(receptionAnalytics.data.code, 'forbidden', 'clinic analytics are administrator-only at the RPC boundary');
    const anonymousAnalytics = await anonymous.rpc('admin_clinic_analytics', {
      p_from_date: offerDay, p_to_date: offerDay,
    });
    assert.ok(anonymousAnalytics.error, 'anonymous callers cannot execute the analytics RPC');
    const patientAuth = await service.auth.admin.createUser({
      email: `issue52-patient-${RUN_TAG}@clinic-test.local`, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(patientAuth.error);
    createdUserIds.push(patientAuth.data.user.id);
    const patient = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const patientLogin = await patient.auth.signInWithPassword({ email: `issue52-patient-${RUN_TAG}@clinic-test.local`, password: STAFF_PASSWORD });
    assert.ifError(patientLogin.error);
    const patientAnalytics = await patient.rpc('admin_clinic_analytics', {
      p_from_date: offerDay, p_to_date: offerDay,
    });
    assert.ifError(patientAnalytics.error);
    assert.equal(patientAnalytics.data.code, 'forbidden', 'a signed-in patient identity cannot access clinic-wide analytics');
    assert.equal(patientAnalytics.data.summary, undefined, 'forbidden responses contain no analytics payload');
    const patientLedger = await patient.from('clinic_finance_entries').select('id');
    assert.ok(patientLedger.error || patientLedger.data.length === 0, 'patient identities cannot read financial ledger rows');
    const patientAccessToken = crypto.randomBytes(32).toString('base64url');
    const patientTokenHash = crypto.createHash('sha256').update(patientAccessToken).digest('hex');
    const tokenRow = await service.from('appointment_access_tokens').insert({
      token_hash: patientTokenHash, appointment_id: completedSingle.id,
    });
    assert.ifError(tokenRow.error);
    const patientTokenUse = await anonymous.rpc('self_service_get', { p_token: patientAccessToken });
    assert.ifError(patientTokenUse.error);
    assert.equal(patientTokenUse.data.ok, true, 'the fixture bearer is a valid patient self-service token');
    const tokenAsAuth = await fetch(`${STACK_URL}/rest/v1/rpc/admin_clinic_analytics`, {
      method: 'POST',
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${patientAccessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_from_date: offerDay, p_to_date: offerDay }),
    });
    assert.equal(tokenAsAuth.status, 401, 'a patient self-service token is not an authenticated Supabase identity and cannot call analytics');
    await patient.auth.signOut();
  });

  test('rapid waitlist filter changes render only the newest fetched page (issue #51 stale-response race)', async () => {
    // Distinct doctor per fixture request: each filtered page renders a row
    // with a visibly different doctor label, so a stale response from the
    // previous filter could not hide itself. Phone (96) cascades all
    // waitlist/contact rows with the suite's patient cleanup.
    const racePatient = await service.from('patient_records').insert({
      full_name: `Issue 51 Filter Race ${RUN_TAG}`, phone: FIXTURE_PHONE(96),
      email: `issue51-filter-${RUN_TAG}@clinic-test.local`,
    }).select('id').single();
    assert.ifError(racePatient.error);
    const staffClient = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInErr } = await staffClient.auth.signInWithPassword({ email: RECEPTION_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signInErr);
    const createRaceRequest = (p_doctor, day) => staffClient.rpc('staff_create_waitlist_request', {
      p_patient_record_id: racePatient.data.id, p_doctor,
      p_services: [ALTERNATE_SERVICE], p_preferred_date_start: day, p_preferred_date_end: day,
      p_preferred_time_of_day: 'any', p_notes: `Filter race ${RUN_TAG}`,
    });
    const doctorOneRequest = await createRaceRequest(DOCTOR, addDays(targetDay, 22));
    assert.ifError(doctorOneRequest.error);
    assert.equal(doctorOneRequest.data.ok, true);
    const doctorTwoRequest = await createRaceRequest(ALTERNATE_DOCTOR, addDays(targetDay, 23));
    assert.ifError(doctorTwoRequest.error);
    assert.equal(doctorTwoRequest.data.ok, true);

    press(recepBrowser, 'Waitlist', 'open the waitlist panel for the filter race');
    await waitForText(recepBrowser, 'Appointment waitlist');
    const selects = [...recepBrowser.window.document.querySelectorAll('select')];
    const doctorFilter = selects.find((select) =>
      [...select.options].some((option) => option.value === '' && option.textContent.includes('All doctors')));
    const statusFilter = selects.find((select) =>
      [...select.options].some((option) => option.value === 'all'));
    assert.ok(doctorFilter, 'the doctor filter select is rendered');
    assert.ok(statusFilter, 'the status filter select is rendered');
    setValue(recepBrowser, statusFilter, 'all');

    // Article-scoped waits: the create form's doctor <select> carries the
    // same labels in its invisible options, so only a rendered waitlist row
    // can prove a page result.
    const waitForArticleText = async (needle, timeout = 10_000) => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const articles = [...recepBrowser.window.document.querySelectorAll('[data-testid="waitlist-row"]')];
        if (articles.some((article) => article.textContent.includes(needle))) return;
        if (Date.now() > deadline) {
          throw new Error(`waitlist row with "${needle}" never rendered`);
        }
        await tick(30);
      }
    };
    await waitForArticleText(`Dr. Test Eleven ${RUN_TAG}`);

    // Delay ONLY the next staff-list fetch (the first doctor flip) so its
    // response resolves after the second flip's. Only the newest request may
    // update rows/total/error/busy; a stale response would repaint the first
    // doctor's rows after the flip.
    let delayedNextListCall = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String((input && input.url) ?? input);
      if (delayedNextListCall && url.includes('staff_list_waitlist_requests')) {
        delayedNextListCall = false;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return realFetch(input, init);
    };
    try {
      delayedNextListCall = true;
      setValue(recepBrowser, doctorFilter, DOCTOR);
      setValue(recepBrowser, doctorFilter, ALTERNATE_DOCTOR);

      await waitForArticleText(`Dr. Issue 16 Alternate ${RUN_TAG}`);
      // Settle past the delayed first response: without the guard it would
      // overwrite the newest rows right about here.
      await tick(900);
      const articles = [...recepBrowser.window.document.querySelectorAll('[data-testid="waitlist-row"]')];
      assert.ok(articles.length > 0, 'the newest filter still renders its rows');
      for (const article of articles) {
        assert.ok(!article.textContent.includes(`Dr. Test Eleven ${RUN_TAG}`), 'a stale response for the previous doctor filter was discarded');
      }
      await waitForArticleText(`Dr. Issue 16 Alternate ${RUN_TAG}`, 3_000);
      await waitForText(recepBrowser, 'Loading...', { absent: true, timeout: 5_000 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('anonymous visitors cannot read patient, staff, or schedule data and cannot self-provision', async () => {
    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    const reads = await Promise.all([
      anon.from('appointments').select('id').like('phone', `${PHONE_PREFIX}%`),
      anon.from('patient_records').select('id'),
      anon.from('patient_candidate_reviews').select('id'),
      anon.from('staff_members').select('user_id'),
      anon.from('doctor_weekly_hours').select('id').eq('doctor_slug', DOCTOR),
      anon.from('schedule_exceptions').select('id').eq('doctor_slug', DOCTOR),
    ]);
    for (const r of reads) {
      assert.ok(r.error || r.data.length === 0, 'anonymous read is denied or empty');
    }

    // A raw signup (as an API caller could do) must gain NOTHING: no roster
    // insert, no role self-assignment, no patient/appointment data.
    const signup = await anon.auth.signUp({ email: SIGNUP_EMAIL, password: STAFF_PASSWORD });
    assert.ifError(signup.error);
    assert.ok(signup.data.user);
    createdUserIds.push(signup.data.user.id);

    const missingRole = await service.from('staff_members').insert({
      user_id: signup.data.user.id,
      display_name: 'Missing Role',
    });
    assert.ok(missingRole.error, 'operator provisioning must supply a role explicitly');
    assert.equal(missingRole.error.code, '23502', 'staff rows have no implicit role default');

    const rosterInsert = await anon.from('staff_members').insert({
      user_id: signup.data.user.id, display_name: 'Self Provisioned', role: 'administrator',
    });
    assert.ok(rosterInsert.error, 'self-registering on the staff roster is refused');
    assert.equal(rosterInsert.error.code, '42501');

    const roleUpdate = await anon
      .from('staff_members')
      .update({ role: 'administrator' })
      .eq('user_id', signup.data.user.id);
    assert.ok(roleUpdate.error, 'self-assigning a role is refused');

    const patientRead = await anon.from('appointments').select('*').like('phone', `${PHONE_PREFIX}%`);
    assert.ok(patientRead.error || patientRead.data.length === 0, 'a signed-up visitor cannot read patient data');
    const patientRecordRead = await anon.from('patient_records').select('*');
    assert.ok(patientRecordRead.error || patientRecordRead.data.length === 0, 'a signed-up visitor cannot read reusable patient records');

    // Issue #50: a signed-up user who is NOT staff cannot fetch another
    // patient's CRM profile, notes, or contact logs. The staff gate must run
    // before any patient lookup, and the CRM tables must stay revoked from
    // every non-staff authenticated identity.
    const gatePatient = await service.from('patient_records').insert({
      full_name: `Issue 46 CRM Gate Patient ${RUN_TAG}`,
      phone: STORED_FIXTURE_PHONE(93),
      email: `issue46-gate-${RUN_TAG}@clinic-test.local`,
    }).select('id').single();
    assert.ifError(gatePatient.error);
    const signedUpIdentity = await anon.auth.getUser();
    assert.ok(signedUpIdentity.data.user, 'the raw signup holds an authenticated session for the denial checks');
    const signedUpProfile = await anon.rpc('get_patient_profile', {
      p_patient_id: gatePatient.data.id,
    });
    assert.ok(signedUpProfile.error || signedUpProfile.data?.ok === false, 'a signed-up non-staff user cannot load another patient’s CRM profile');
    assert.equal(signedUpProfile.data?.code, 'forbidden', 'the staff gate denies CRM profiles before any patient lookup');
    assert.ok(signedUpProfile.data?.patient === undefined, 'no patient CRM payload leaks to a non-staff user');
    const signedUpCrmReads = await Promise.all([
      anon.from('patient_contact_logs').select('id').eq('patient_record_id', gatePatient.data.id),
      anon.from('patient_admin_notes').select('id').eq('patient_record_id', gatePatient.data.id),
    ]);
    for (const read of signedUpCrmReads) {
      assert.ok(read.error || read.data.length === 0, 'administrative notes and contact logs are staff-only at the table boundary');
    }

    const notStaff = await anon.rpc('is_clinic_administrator');
    assert.equal(notStaff.data, false, 'a visitor is not an administrator');

    // Sign out so the leftover session never lingers.
    await anon.auth.signOut();
  });
});

if (!(tested && loopbackHost)) {
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated local Supabase stack (`supabase start`, Docker) plus '
      + 'SUPABASE_TEST_URL (e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack service_role), '
      + 'SUPABASE_TEST_ANON_KEY (that stack anon key).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set (requires an isolated Supabase stack; Docker daemon '
          + 'appears unavailable in this run). Nothing connected anywhere.',
      );
    },
  );
}
