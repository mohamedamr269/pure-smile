// Vertical-slice integration test for issue #5:
// "Test employee-to-patient booking flow on isolated Supabase".
//
// THE SEAM UNDER TEST IS THE RENDERED EXPERIENCE. This suite mounts the
// actual React pages in isolated in-process browsers (jsdom) and drives
// their VISIBLE controls end to end against one verified isolated local
// Supabase stack:
//   * Employee side: src/pages/Staff.tsx — the rendered login form, the
//     "Services & Durations" tab (duration + buffer inputs, Save, doctor
//     eligibility pills) and the "Weekly Hours" tab (doctor/weekday pickers
//     and the Add Window form).
//   * Patient side: src/pages/Booking.tsx — the rendered doctor cards,
//     offered-service cards, date input, slot grid and the patient details
//     step, asserting the visible on-page confirmation card.
// Direct Supabase API checks are kept ONLY where the UI cannot express the
// behavior: operator provisioning (setup), the stale competing overlapping
// request (two browsers cannot race one visible button), and the
// authorization/privacy guarantees (anonymous and non-employee denial).
//
// Narrative (state carried sequentially through the file):
//   1. Patient: rendered Booking page with the synthetic doctor selected
//      shows NO bookable availability (no eligible services -> cannot even
//      open the time step).
//   2. Employee: signs in through the rendered Staff login page, configures
//      duration = 30 and buffer = 10 explicitly (badge flips to "Bookable")
//      and assigns the synthetic service to the synthetic doctor.
//   3. Patient: service is now selectable, but with the date chosen the
//      rendered slot view still shows "clinic has not published this
//      doctor's times yet" (not_published) — no times.
//   4. Employee: publishes the weekly window (09:00-17:00 on the target
//      day's weekday) through the Weekly Hours tab.
//   5. Patient: picks the doctor, service, date and the first offered slot
//      and submits the details; the page renders the visible "Your
//      Appointment is Confirmed!" card with the chosen details.
//   6. A stale competing overlapping request (supabase API — what a second
//      browser would call) is refused with `conflict` and reserves nothing.
//   7-8. Anonymous clients and signed-in NON-employees cannot manage
//      schedules or read patient appointment data.
//
// ISOLATION CONTRACT
//   * The stack is validated before anything connects: the test stack URL
//     must resolve to a loopback host (localhost / 127.0.0.1 / ::1). A
//     hosted or malformed URL makes the suite FAIL before creating a single
//     client — nothing is ever written to a non-isolated stack, and only the
//     SUPABASE_TEST_* variables documented below are ever read (never
//     .env.local, never production credentials, never remote settings).
//   * Vite dev servers render the pages with a UNIQUE, EMPTY, temporary
//     envDir; only the harness-provided VITE_SUPABASE_URL /
//     VITE_SUPABASE_ANON_KEY (pointing at the loopback stack) reach the
//     app, so repository .env files are never loaded. The temp directories
//     are deleted again in `after()`.
//   * One JSDOM browser + one Vite server per role (patient/staff), so each
//     rendered app instance gets its own auth storage and session exactly
//     like independent browser tabs. The patient browser is never signed
//     in; the staff browser only belongs to the synthetic employee.
//   * FIXTURE DATA IS APPROVED SYNTHETIC CONTENT: a per-run uniquely named
//     doctor and service (run tag in every slug), a synthetic employee and
//     a plain non-employee auth account under per-run e-mails, unique
//     per-run phone prefixes. No real clinic record is used or modified.
//   * STATE PRESERVATION: every row this suite creates carries the run tag
//     or the run's phone prefix/e-mail namespace, is addressed by unique
//     primary-key rid at cleanup, and is removed in `after()` even on
//     failure, followed by a zero-leftover verification. No pre-existing
//     row is ever updated or deleted.
//   * Residual limitation: after an abrupt process crash mid-suite, cleanup
//     cannot run; leftovers remain findable via the run tag / phone prefix
//     / clinic-test.local e-mail marker but are not self-healing.
//
// Configuration (environment variables — isolated local stack ONLY):
//   SUPABASE_TEST_URL            - e.g. http://127.0.0.1:54321 from `supabase start`
//   SUPABASE_TEST_SERVICE_KEY    - that stack's service key
//   SUPABASE_TEST_ANON_KEY       - that stack's anon/publishable key
//   SUPABASE_TEST_STAFF_PASSWORD - password for the employee created by the suite
//
// If the environment is not configured, or the URL is not loopback, the run
// FAILS with the reason — it is never reported as a skip or a pass.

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

// STACK_URL (not `URL`): the constant must not shadow the global URL
// constructor used by the loopback guard below.
const STACK_URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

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

const plusMinutes = (iso, minutes) =>
  new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();

/**
 * Absolute instant whose Africa/Cairo wall clock reads exactly
 * dateStr@hh:mm (12-hour '9:15 AM' / '9:15 م' labels from the rendered
 * slot buttons are converted to 24h first). Cairo is UTC+2, with UTC+3 DST
 * windows, so both offsets are tried and format-verified against the wall
 * clock.
 */
const instantForCairoWall = (dateStr, hh, mm) => {
  const padded = (n) => String(n).padStart(2, '0');
  const matchesCairoWall = (ms) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}` === dateStr
      && Number(parts.hour) === hh && Number(parts.minute) === mm;
  };
  for (const offsetMinutes of [120, 180]) {
    const ms = Date.parse(`${dateStr}T${padded(hh)}:${padded(mm)}:00Z`) - offsetMinutes * 60_000;
    if (matchesCairoWall(ms)) return new Date(ms).toISOString();
  }
  throw new Error(`cannot resolve Cairo wall time ${dateStr} ${padded(hh)}:${padded(mm)}`);
};

const describeOrNever = tested && loopbackHost ? describe : describe.skip;

// Rendered slot buttons carry Cairo-local 12-hour labels ("9:15 AM" /
// "9:15 م") — the committed display contract of `formatSlotLabel`
// (src/lib/onlineBooking.ts), shared by the booking grid, the reschedule
// grid and the staff workflow.
const SLOT_BUTTON_RE = /^\s*\d{1,2}:\d{2}\s*(AM|PM|ص|م)\s*$/;

describeOrNever('employee-to-patient booking flow (issue #5) on isolated Supabase', () => {
  let service;             // operator provisioning (isolated stack service role)
  let patientServer;       // Vite/SSR rendering the patient Booking page
  let staffServer;         // Vite/SSR rendering the Staff panel page
  let patientBrowser;      // jsdom browser rendering the patient page
  let staffBrowser;        // jsdom browser rendering the employee page
  let patientEnvDir = null;
  let staffEnvDir = null;
  const originalViteSupabaseEnv = {
    url: process.env.VITE_SUPABASE_URL,
    anonKey: process.env.VITE_SUPABASE_ANON_KEY,
  };

  // Fixture constants: EXPLICIT duration, buffer, and base EGP price
  // approved for the isolated stack (never defaults, never coalesced).
  const DURATION_MINUTES = 30;
  const BUFFER_MINUTES = 10;
  const BASE_PRICE_EGP = 50;

  // Window start/end are Cairo LOCAL times, exactly as the employee's
  // rendered Weekly-hours form stores them.
  const WINDOW_START = '09:00';
  const WINDOW_END = '17:00';
  const PATIENT_NAME = 'Integration Booking Patient';

  // Per-run unique identifiers (see ISOLATION CONTRACT).
  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const DOCTOR = `dr-issue5-${RUN_TAG}`;
  const DOCTOR_NAME = `Dr. Test ${RUN_TAG}`;
  const SERVICE = `svc-issue5-${RUN_TAG}`;
  const SERVICE_NAME = `Test Service ${RUN_TAG}`;
  // Prefix stays ≤ 12 digits: FIXTURE_PHONE appends a 3-digit suffix and
  // stored phones validate to 10-15 digits in total (contact validation).
  const PHONE_PREFIX =
    `+2011${String(Date.now() % 1_000_000).padStart(6, '0')}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(3, '0')}`;
  const STAFF_EMAIL = `issue5-staff-${RUN_TAG}@clinic-test.local`;
  const PLAIN_EMAIL = `issue5-plain-${RUN_TAG}@clinic-test.local`;

  // Secure self-service tokens (issue #32): the raw value travels only inside
  // the e-mailed link; the server stores its SHA-256 hash.
  const tokenFor = () => crypto.randomBytes(32).toString('base64url');
  const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

  const createdUserIds = [];
  const suiteErrors = [];
  /** The employee-published target day, chosen dynamically in Cairo. */
  let targetDay = null;
  let targetWeekday = null;
  /** The reserved instants (set by the rendered patient booking). */
  let reservedStart = null;
  let reservedCompetingStart = null;
  let bookedId = null;

  // -----------------------------------------------------------------------
  // jsdom browser plumbing: two persistent per-role windows; exactly one
  // is "active" while its page is being rendered or driven.
  // -----------------------------------------------------------------------
  const GLOBAL_DOM_KEYS = [
    'window', 'document', 'navigator', 'location', 'history',
    'localStorage', 'sessionStorage',
    'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
    'HTMLButtonElement', 'HTMLAnchorElement',
    'Node', 'Element',
    'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'InputEvent',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver',
    'screen', 'Image', 'confirm',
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
      currentPath: null,
      async reloadedModule(path) {
        return server.ssrLoadModule(path);
      },
      async render(pagePath, routePath = null) {
        // Fresh mount each time: the pages fetch their catalog on mount,
        // so a re-mount is the rendered equivalent of loading the page.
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
        const page = React.createElement(pageMod.default);
        const el = React.createElement(
          langMod.LanguageProvider,
          null,
          // A routePath mounts the page under its real URL, so `useParams`
          // sees the same path segments the production router provides.
          routePath
            ? React.createElement(
              routerMod.MemoryRouter,
              { initialEntries: [routePath] },
              React.createElement(
                routerMod.Routes,
                null,
                React.createElement(routerMod.Route, { path: '/appointment/:token', element: page }),
              ),
            )
            : React.createElement(routerMod.MemoryRouter, null, page),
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
  // Visible-control driving helpers. These only read what a human reads:
  // page text, buttons by their label, inputs by their type.
  // -----------------------------------------------------------------------
  const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const textOf = (browser) =>
    (browser.window.document.body?.textContent ?? '').replace(/\s+/g, ' ');

  const waitForText = async (browser, text, { timeout = 15_000, absent = false } = {}) => {
    const deadline = Date.now() + timeout;
    // Ignore React's whitespace differences when matching.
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

  const healthCheck = async () =>
    fetch(`${STACK_URL}/auth/v1/health`).then((r) => r.status);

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

  before(async () => {
    // Set the harness-provided VITE variables BEFORE the servers exist and
    // give each server a unique empty envDir: repository .env files are
    // never read, and only these two VITE values reach the rendered pages.
    process.env.VITE_SUPABASE_URL = STACK_URL;
    process.env.VITE_SUPABASE_ANON_KEY = ANON_KEY;
    patientEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue5-patient-env-'));
    staffEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue5-staff-env-'));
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
      // Externalization ignores the alias above and would resolve the CJS
      // entry (dist/index.js), whose named exports (Link, ...) break under
      // node ESM interop. Keep it inside Vite's module graph; it is true
      // ESM that re-exports 'react-router' (still externalized), so the
      // pages and this test share one Router context instance.
      ssr: { noExternal: ['react-router-dom'] },
    });
    patientServer = await createViteServer(viteOptions(patientEnvDir));
    staffServer = await createViteServer(viteOptions(staffEnvDir));

    patientBrowser = makeBrowser(patientServer, 'http://localhost:3000/booking');
    staffBrowser = makeBrowser(staffServer, 'http://localhost:3000/staff');

    service = createClient(STACK_URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    // Every run uses a unique fixture namespace. The suite cleans only its
    // own rows in `after()` so concurrent test processes cannot remove one
    // another's active fixtures.

    // --- Operator provisioning (documented operator step) -----------------
    // The synthetic employee who will sign in through the rendered panel.
    const createdStaff = await service.auth.admin.createUser({
      email: STAFF_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(createdStaff.error);
    createdUserIds.push(createdStaff.data.user.id);
    const roster = await service.from('staff_members').insert({
      user_id: createdStaff.data.user.id, display_name: 'Issue 5 Test Employee', is_active: true,
      role: 'administrator',
    });
    assert.ifError(roster.error);

    // A signed-in user who is NOT on the roster (denial assertions).
    const createdPlain = await service.auth.admin.createUser({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(createdPlain.error);
    createdUserIds.push(createdPlain.data.user.id);

    // The synthetic doctor (exactly one) — brand new on an empty-schedule
    // stack, therefore ZERO published availability to start.
    const doc = await service.from('doctors').insert({
      slug: DOCTOR,
      name_ar: 'د. اختبار خمسة',
      name_en: DOCTOR_NAME,
      specialty_ar: 'اختبار',
      specialty_en: 'Testing',
      bio_en: `Synthetic doctor for issue #5 run ${RUN_TAG}`,
    });
    assert.ifError(doc.error);

    // The synthetic service — created WITHOUT duration/buffer: booking must
    // stay unavailable until the employee explicitly configures both.
    const svc = await service.from('services').insert({
      slug: SERVICE,
      name_ar: 'خدمة اختبار',
      name_en: SERVICE_NAME,
      description_en: `Synthetic service for issue #5 run ${RUN_TAG}`,
    });
    assert.ifError(svc.error);

    // Dynamic, Cairo-local, lead/horizon-safe target day (3 days ahead:
    // any start that day clears the 2-hour lead).
    targetDay = addDays(cairoToday(), 3);
    assert.ok(targetDay >= cairoToday(), 'target day is not in the past in Cairo');
    assert.ok(targetDay <= addDays(cairoToday(), 30), 'target day is inside the 30-day horizon');
    targetWeekday = new Date(`${targetDay}T12:00:00Z`).getUTCDay();

    // Sanity: the harness itself is alive end-to-end before rendering pages.
    assert.equal(await healthCheck(), 200, 'isolated stack auth health');
  });

  after(async () => {
    const track = async (name, fn) => {
      try { await fn(); } catch (e) { suiteErrors.push(`${name}: ${e?.message ?? e}`); }
    };
    if (service) {
      await track('appointments', async () => {
        const appt = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
        assert.ifError(appt.error); // self-service tokens cascade
      });
      await track('weekly hours', async () => {
        const del = await service.from('doctor_weekly_hours').delete().eq('doctor_slug', DOCTOR);
        assert.ifError(del.error);
      });
      await track('schedule exceptions', async () => {
        const del = await service.from('schedule_exceptions').delete().eq('doctor_slug', DOCTOR);
        assert.ifError(del.error);
      });
      await track('doctor eligibility', async () => {
        const del = await service.from('doctor_services').delete().eq('doctor_slug', DOCTOR);
        assert.ifError(del.error);
      });
      await track('service row', async () => {
        const del = await service.from('services').delete().eq('slug', SERVICE);
        assert.ifError(del.error);
      });
      await track('doctor row', async () => {
        // Cascades the employee-created weekly hours and eligibility rows.
        const del = await service.from('doctors').delete().eq('slug', DOCTOR);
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
          service.from('doctors').select('slug').eq('slug', DOCTOR),
          service.from('services').select('slug').eq('slug', SERVICE),
          service.from('doctor_weekly_hours').select('id').eq('doctor_slug', DOCTOR),
          service.from('schedule_exceptions').select('id').eq('doctor_slug', DOCTOR),
          service.from('doctor_services').select('doctor_slug').eq('doctor_slug', DOCTOR),
        ]);
        for (const [i, c] of checks.entries()) assert.ifError(c.error);
        const leftovers = checks.reduce((n, c) => n + (c.data?.length ?? 0), 0);
        assert.equal(leftovers, 0, 'every isolation-contract row was removed from the stack');
        const users = await service.auth.admin.listUsers();
        const stragglers = (users.data?.users ?? []).filter(
          (u) => [STAFF_EMAIL, PLAIN_EMAIL].includes(u.email ?? ''),
        );
        assert.equal(stragglers.length, 0, 'no synthetic auth accounts are left on the stack');
      });
    }
    if (patientBrowser) await track('close patient browser', () => patientBrowser.close());
    if (staffBrowser) await track('close staff browser', () => staffBrowser.close());
    // The pages' in-page Supabase singletons were loaded via Vite SSR inside
    // this node process; a signed-in session schedules auth auto-refresh
    // timers that would keep the test process alive after the suite ends.
    // Sign out and stop each singleton's timers before closing the servers.
    const pageServers = [['patient', patientServer], ['staff', staffServer]];
    for (const [name, srv] of pageServers) {
      if (!srv) continue;
      await track(`stop ${name} page supabase timers`, async () => {
        const mod = await srv.ssrLoadModule('/src/lib/supabase.ts');
        if (mod.supabase) {
          await mod.supabase.auth.signOut().catch(() => { /* no session to clear */ });
          mod.supabase.auth.stopAutoRefresh();
        }
      });
    }
    if (patientServer) await track('close patient Vite server', () => patientServer.close());
    if (staffServer) await track('close staff Vite server', () => staffServer.close());
    if (patientEnvDir) await track('patient envDir cleanup', () => { fs.rmSync(patientEnvDir, { recursive: true, force: true }); });
    if (staffEnvDir) await track('staff envDir cleanup', () => { fs.rmSync(staffEnvDir, { recursive: true, force: true }); });
    if (originalViteSupabaseEnv.url === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = originalViteSupabaseEnv.url;
    if (originalViteSupabaseEnv.anonKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = originalViteSupabaseEnv.anonKey;
    // Restore the jsdom-managed globals to their originals.
    for (const [key, descriptor] of savedGlobals.entries()) {
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
    assert.deepEqual(suiteErrors, [], 'all issue-5 fixture rows, auth users, temporary env dirs, browsers, and servers are cleaned up');
  });

  test('patient Booking page shows no bookable availability before configuration', async () => {
    await patientBrowser.render('/src/pages/Booking.tsx');

    // The doctor chooser renders the synthetic doctor from the catalog.
    await waitForText(patientBrowser, 'Select a Doctor First');
    await waitForText(patientBrowser, DOCTOR_NAME);
    assert.ok(findButton(patientBrowser, DOCTOR_NAME).length >= 1);

    // Choosing him reveals no offered services: there is nothing to book.
    press(patientBrowser, DOCTOR_NAME, 'select the synthetic doctor');
    await waitForText(patientBrowser, 'No services are assigned to this doctor yet.');

    // The patient cannot even open the time step, and no times are shown.
    const contBtn = expectButton(patientBrowser, 'Continue to Date & Time', 'the step-1 continue button');
    assert.ok(contBtn.disabled, 'the patient cannot proceed without a bookable service');
    const slotButtons = findButton(
      patientBrowser,
      (b) => SLOT_BUTTON_RE.test(b.textContent),
    );
    assert.equal(slotButtons.length, 0, 'no slot buttons are visible before configuration');
  });

  test('employee signs in on the rendered panel and configures duration, buffer and eligibility', async () => {
    await staffBrowser.render('/src/pages/Staff.tsx');

    // Rendered staff login page.
    await waitForText(staffBrowser, 'Clinic Staff Sign In');
    setValue(staffBrowser, inputByType(staffBrowser, 'email'), STAFF_EMAIL);
    setValue(staffBrowser, inputByType(staffBrowser, 'password'), STAFF_PASSWORD);
    press(staffBrowser, 'Sign In', 'the rendered login submit button');
    await waitForText(staffBrowser, 'Authorized Staff Member');

    // The "Services & Durations" tab shows the synthetic service card.
    press(staffBrowser, 'Services & Durations', 'open the services tab');
    await waitForText(staffBrowser, 'Service Durations & Doctor Eligibility');
    await waitForText(staffBrowser, SERVICE_NAME);
    const card = findServiceCard(staffBrowser, SERVICE);
    assert.ok(card, 'the synthetic service card is rendered in the panel');
    assert.ok(
      card.textContent.includes('Not Bookable (Duration or Buffer Unset)'),
      'the card honestly reports the unset duration/buffer before the save',
    );

    // Explicit values (30 / 10 / 50 fixture constants — never defaults), then
    // the card's own Save button.
    const numberInputs = [...card.querySelectorAll('input[type="number"]')];
    setValue(staffBrowser, numberInputs[0], String(DURATION_MINUTES));
    setValue(staffBrowser, numberInputs[1], String(BUFFER_MINUTES));
    setValue(staffBrowser, numberInputs[2], String(BASE_PRICE_EGP));
    const saveService = [...card.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === 'Save');
    assert.ok(saveService, 'the synthetic service card has its own Save button');
    saveService.dispatchEvent(new staffBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitForText(staffBrowser, `Bookable (${BUFFER_MINUTES}m buffer)`);
    await waitForText(staffBrowser, `Saved settings for: ${SERVICE_NAME}`);

    // Assign the synthetic doctor to the synthetic service via its pill.
    const updatedCard = findServiceCard(staffBrowser, SERVICE);
    assert.ok(updatedCard, 'the service card remains visible after saving');
    const doctorPill = [...updatedCard.querySelectorAll('button')]
      .find((button) => button.textContent.includes(DOCTOR_NAME));
    assert.ok(doctorPill, 'the synthetic service card has its doctor eligibility pill');
    doctorPill.dispatchEvent(new staffBrowser.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const eligibilityDeadline = Date.now() + 5_000;
    while (!doctorPill.className.includes('bg-primary-50') && Date.now() < eligibilityDeadline) await tick(20);
    assert.ok(doctorPill.className.includes('bg-primary-50'), 'the employee panel shows the saved eligibility');
  });

  test('patient sees the eligible service but no published times yet', async () => {
    // A fresh mount re-fetches the catalog: the eligibility assignment is
    // now patient-visible.
    await patientBrowser.render('/src/pages/Booking.tsx');
    await waitForText(patientBrowser, 'Select a Doctor First');
    await waitForText(patientBrowser, DOCTOR_NAME);
    press(patientBrowser, DOCTOR_NAME, 'select the synthetic doctor');
    await waitForText(patientBrowser, SERVICE_NAME);

    // The service card is enabled and shows the configured duration.
    const serviceCard = expectButton(patientBrowser, SERVICE_NAME, 'the offered service card');
    assert.ok(!serviceCard.disabled, 'the service became bookable through configuration');
    assert.ok(serviceCard.textContent.includes(`${DURATION_MINUTES} mins`), 'the card shows 30 mins');
    press(patientBrowser, SERVICE_NAME, 'select the configured service');
    const stepOneContinue = expectButton(patientBrowser, 'Continue to Date & Time', 'step-1 continue');
    const selectionDeadline = Date.now() + 2_000;
    while (stepOneContinue.disabled && Date.now() < selectionDeadline) await tick(20);
    assert.ok(!stepOneContinue.disabled, 'selecting the service enables the next step');

    press(patientBrowser, 'Continue to Date & Time', 'artificial step-1 continue');
    await waitForText(patientBrowser, 'Select Date (Next 30 Days)', { timeout: 5_000 });
    const dateInput = inputByType(patientBrowser, 'date');
    assert.equal(dateInput.min, cairoToday(), 'date horizon starts today (Cairo)');
    assert.equal(dateInput.max, addDays(cairoToday(), 30), 'date horizon ends in 30 Cairo days');
    setValue(patientBrowser, dateInput, targetDay);
    await tick(60);

    // With no weekly hours published, the rendered slots area shows the
    // honest 'not published' state and still offers no times.
    await waitForText(
      patientBrowser,
      'The clinic has not published this doctor’s times yet',
      { timeout: 20_000 },
    );
    const slotButtons = findButton(
      patientBrowser,
      (b) => SLOT_BUTTON_RE.test(b.textContent),
    );
    assert.equal(slotButtons.length, 0, 'no bookable times before the schedule is published');

    // The step-2 continue stays disabled: the flow cannot leave step 2.
    const contBtn = expectButton(patientBrowser, 'Continue to Details', 'the step-2 continue button');
    assert.ok(contBtn.disabled, 'the patient cannot choose details without an offered time');
  });

  test('employee publishes the weekly Cairo-local window through the rendered panel', async () => {
    await staffBrowser.render('/src/pages/Staff.tsx');
    await waitForText(staffBrowser, 'Authorized Staff Member', { timeout: 15_000 });

    press(staffBrowser, 'Weekly Hours', 'open the weekly hours tab');
    await waitForText(staffBrowser, 'Add Recurring Weekly Working Window');

    // Pick the synthetic doctor, the target weekday, and the Cairo-local
    // window through the rendered selects/time inputs. The pickers fill
    // from the catalog a moment after mounting, so the target options must
    // exist before choosing (otherwise the change is lost and the tab's
    // auto-selected first doctor receives the insert instead).
    const selects = [...staffBrowser.window.document.querySelectorAll('select')];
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
    setValue(staffBrowser, selects[0], DOCTOR);
    await waitForSelectOption(selects[1], String(targetWeekday));
    setValue(staffBrowser, selects[1], String(targetWeekday));
    // The controlled selects must still hold the chosen values after
    // React re-renders: a silently reverted picker would mis-route the
    // publish below.
    await tick(120);
    assert.equal(selects[0].value, DOCTOR, 'chosen doctor is held by the rendered picker');
    assert.equal(selects[1].value, String(targetWeekday), 'chosen weekday is held by the rendered picker');
    const timeInputs = [...staffBrowser.window.document.querySelectorAll('input[type="time"]')];
    assert.ok(timeInputs.length >= 2, 'window start/end time inputs are rendered');
    setValue(staffBrowser, timeInputs[0], WINDOW_START);
    setValue(staffBrowser, timeInputs[1], WINDOW_END);
    await tick(60);
    press(staffBrowser, 'Add Window', 'publish the weekly window');

    await waitForText(staffBrowser, 'Weekly hours added successfully.');
    await waitForText(staffBrowser, WINDOW_START, { timeout: 10_000 });
    await waitForText(staffBrowser, WINDOW_END, { timeout: 10_000 });
  });

  test('patient picks doctor/service/date/slot and books with visible confirmation', async () => {
    await patientBrowser.render('/src/pages/Booking.tsx');
    await waitForText(patientBrowser, 'Select a Doctor First');
    await waitForText(patientBrowser, DOCTOR_NAME);
    press(patientBrowser, DOCTOR_NAME, 'select the synthetic doctor');
    await waitForText(patientBrowser, SERVICE_NAME);
    press(patientBrowser, SERVICE_NAME, 'select the offered service');
    const stepOneContinue = expectButton(patientBrowser, 'Continue to Date & Time', 'step-1 continue');
    const selectionDeadline = Date.now() + 2_000;
    while (stepOneContinue.disabled && Date.now() < selectionDeadline) await tick(20);
    assert.ok(!stepOneContinue.disabled, 'selecting the service enables the next step');
    press(patientBrowser, 'Continue to Date & Time', 'step-1 continue');
    await waitForText(patientBrowser, 'Select Date (Next 30 Days)', { timeout: 5_000 });

    const dateInput = inputByType(patientBrowser, 'date');
    setValue(patientBrowser, dateInput, targetDay);
    await waitForText(patientBrowser, 'Available Start Times');

    // The published weekly window renders the slot grid.
    const slotButtons = () => findButton(
      patientBrowser,
      (b) => SLOT_BUTTON_RE.test(b.textContent),
    );
    await tick(400);
    let slots = slotButtons();
    let waited = 0;
    while (slots.length === 0 && waited < 20_000) {
      await tick(60);
      waited += 60;
      slots = slotButtons();
    }
    assert.ok(slots.length > 0, 'the published schedule renders offerable start times');

    // Choose the first offered start (its label drives the competing
    // instant math and comes only from rendered page text).
    const slotLabel = slots[0].textContent.trim();
    press(patientBrowser, slotLabel, 'choose the first offered time');
    const stepTwoContinue = expectButton(patientBrowser, 'Continue to Details', 'step-2 continue');
    const slotDeadline = Date.now() + 2_000;
    while (stepTwoContinue.disabled && Date.now() < slotDeadline) await tick(20);
    assert.ok(!stepTwoContinue.disabled, 'selecting an offered slot enables the details step');
    press(patientBrowser, 'Continue to Details', 'step-2 continue');
    await waitForText(patientBrowser, 'Full Name *', { timeout: 5_000 });

    // Patient details step: fill name and phone, then confirm.
    setValue(patientBrowser, inputByType(patientBrowser, 'text'), PATIENT_NAME);
    setValue(patientBrowser, inputByType(patientBrowser, 'tel'), FIXTURE_PHONE(3));
    press(patientBrowser, 'Confirm Booking Now', 'the instant-confirmation submit');
    await waitForText(patientBrowser, 'Your Appointment is Confirmed!', { timeout: 20_000 });
    const page = textOf(patientBrowser);
    assert.ok(page.includes(PATIENT_NAME), 'the patient name is visible on the confirmation card');
    assert.ok(page.includes(DOCTOR_NAME), 'the doctor is visible on the confirmation card');
    assert.ok(page.includes(SERVICE_NAME), 'the service is visible on the confirmation card');
    assert.ok(page.includes(targetDay), 'the chosen date is visible on the confirmation card');

    const refCode = patientBrowser.window.document.querySelector('[data-testid="booking-reference"] code');
    assert.ok(refCode, 'booking ID is rendered on the confirmation card');
    bookedId = refCode.textContent.trim();
    assert.match(bookedId, /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/, 'booking reference uses the readable alphabet');

    // Decode the reserved instant from the visible 12-hour slot label.
    const m = slotLabel.match(/^(\d{1,2}):(\d{2})\s*(AM|PM|ص|م)$/);
    assert.ok(m, `slot label "${slotLabel}" is parseable`);
    let hours = Number(m[1]) % 12;
    if (m[3] === 'PM' || m[3] === 'م') hours += 12;
    reservedStart = instantForCairoWall(targetDay, hours, Number(m[2]));
    // The competing attempt below overlaps this span: 15 minutes inside
    // [start, start + 40m) is still within the reserved interval.
    reservedCompetingStart = plusMinutes(reservedStart, 15);
    assert.ok(reservedCompetingStart, 'reserved span derived from the visible slot');
  });

  test('a stale competing overlapping request conflicts (API, UI cannot race)', async () => {
    // A second patient browser would race exactly these two requests; the
    // UI cannot express that race, so it is asserted at the same public API
    // boundary the rendered page calls.
    const competitor = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    for (const attempt of [reservedStart, reservedCompetingStart]) {
      const refused = await competitor.rpc('book_appointment', {
        p_doctor: DOCTOR, p_service: SERVICE,
        p_start: attempt,
        p_full_name: 'Competing Patient', p_phone: FIXTURE_PHONE(4), p_email: null, p_notes: null,
      });
      assert.ifError(refused.error);
      assert.equal(refused.data.ok, false, `overlap at ${attempt} is rejected`);
      assert.equal(refused.data.code, 'conflict');
      assert.equal(refused.data.id, undefined, 'a conflicting request reserves nothing');
    }
  });

  test('rendered patient manages an appointment only through the secure link (issue #32)', async () => {
    assert.ok(bookedId, 'confirmed booking reference from previous step is present');

    // 1. Open the self-service page WITHOUT a link: there is nothing to type.
    //    The booking-ID lookup form is gone — the Booking ID alone commands
    //    nothing for unauthenticated visitors.
    await patientBrowser.render('/src/pages/AppointmentSelfService.tsx');
    await waitForText(patientBrowser, 'There is nothing to type here');
    assert.equal(
      patientBrowser.window.document.getElementById('appointment-reference'),
      null,
      'no booking-ID entry form is rendered',
    );

    // 2. A Booking ID deep link fails closed and discloses nothing.
    await patientBrowser.render('/src/pages/AppointmentSelfService.tsx', `/appointment/${bookedId}`);
    await waitForText(
      patientBrowser,
      'This record no longer exists or the link was already used',
      { timeout: 15_000 },
    );
    const deniedPage = textOf(patientBrowser);
    assert.ok(!deniedPage.includes(PATIENT_NAME), 'the patient name is not revealed through a Booking-ID link');
    assert.ok(!deniedPage.includes(DOCTOR_NAME), 'the doctor is not revealed through a Booking-ID link');

    // 3. The secure e-mailed token link keeps the whole original workflow.
    const linkedAppointment = await service
      .from('appointments')
      .select('id')
      .eq('booking_reference', bookedId)
      .single();
    assert.ifError(linkedAppointment.error);
    const token = tokenFor();
    const tokenInsert = await service.from('appointment_access_tokens').insert({
      token_hash: hashOf(token),
      appointment_id: linkedAppointment.data.id,
    });
    assert.ifError(tokenInsert.error);

    await patientBrowser.render('/src/pages/AppointmentSelfService.tsx', `/appointment/${token}`);
    await waitForText(patientBrowser, 'Appointment is confirmed', { timeout: 15_000 });
    const pageBefore = textOf(patientBrowser);
    assert.ok(pageBefore.includes(PATIENT_NAME), 'patient name is shown');
    assert.ok(pageBefore.includes(DOCTOR_NAME), 'doctor name is shown');
    assert.ok(pageBefore.includes(SERVICE_NAME), 'service name is shown');
    assert.ok(pageBefore.includes(bookedId), 'booking ID is shown');

    // 4. Reschedule through the page controls
    press(patientBrowser, 'Reschedule', 'open reschedule mode');
    await waitForText(patientBrowser, 'Available times', { timeout: 15_000 });

    const slotButtons = () => findButton(
      patientBrowser,
      (b) => SLOT_BUTTON_RE.test(b.textContent),
    );
    let slots = slotButtons();
    let waited = 0;
    while (slots.length === 0 && waited < 15_000) {
      await tick(60);
      waited += 60;
      slots = slotButtons();
    }
    assert.ok(slots.length > 0, 'available times are rendered for reschedule');

    const newSlotLabel = slots[0].textContent.trim();
    press(patientBrowser, newSlotLabel, 'select new slot');
    const confirmBtn = expectButton(patientBrowser, 'Confirm new time', 'reschedule submit button');
    const slotDeadline = Date.now() + 3_000;
    while (confirmBtn.disabled && Date.now() < slotDeadline) await tick(20);
    assert.ok(!confirmBtn.disabled, 'selecting a slot enables Confirm new time');
    press(patientBrowser, 'Confirm new time', 'submit reschedule');

    // 5. Verify the updated appointment remains visible
    await waitForText(patientBrowser, 'Appointment is confirmed', { timeout: 15_000 });
    await waitForText(patientBrowser, 'Reschedule', { timeout: 15_000 });
    const pageAfterReschedule = textOf(patientBrowser);
    assert.ok(pageAfterReschedule.includes(PATIENT_NAME), 'patient name still visible after reschedule');
    assert.ok(pageAfterReschedule.includes(DOCTOR_NAME), 'doctor name still visible after reschedule');
    assert.ok(pageAfterReschedule.includes(bookedId), 'booking ID still visible after reschedule');

    const persisted = await service.from('appointments').select('status, starts_at').eq('booking_reference', bookedId).single();
    assert.ifError(persisted.error);
    assert.equal(persisted.data.status, 'confirmed');
    assert.notEqual(persisted.data.starts_at, reservedStart, 'persisted start time changed from original');

    // 6. Cancel through the page and verify cancelled state
    patientBrowser.window.confirm = () => true;
    globalThis.confirm = () => true;
    press(patientBrowser, 'Cancel', 'click cancel appointment');

    // 7. Cancellation is terminal and the link is single-use: the consumed
    //    token discloses nothing afterwards (issue #32 keeps that contract).
    await waitForText(
      patientBrowser,
      'This record no longer exists or the link was already used',
      { timeout: 15_000 },
    );
    const pageAfterCancel = textOf(patientBrowser);
    assert.ok(!pageAfterCancel.includes(PATIENT_NAME), 'the consumed link no longer shows the appointment card');

    const persistedCancelled = await service.from('appointments').select('status').eq('booking_reference', bookedId).single();
    assert.ifError(persistedCancelled.error);
    assert.equal(persistedCancelled.data.status, 'cancelled');
  });

  test('anonymous clients cannot manage schedules or read patient appointments', async () => {
    const anon = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    const insHours = await anon
      .from('doctor_weekly_hours')
      .insert({ doctor_slug: DOCTOR, weekday: 0, starts_at_local: '23:00', ends_at_local: '23:30' });
    assert.ok(insHours.error, 'anonymous schedule insert is blocked');

    const updHours = await anon
      .from('doctor_weekly_hours')
      .update({ ends_at_local: '23:59' })
      .eq('doctor_slug', DOCTOR)
      .select('id');
    assert.ok(updHours.error || (updHours.data ?? []).length === 0,
      'anonymous schedule update is blocked or affects nothing');

    const delHours = await anon
      .from('doctor_weekly_hours')
      .delete()
      .eq('doctor_slug', DOCTOR)
      .select('id');
    assert.ok(delHours.error || (delHours.data ?? []).length === 0, 'anonymous schedule delete is blocked');

    const reads = await Promise.all([
      anon.from('appointments').select('*'),
      anon.from('doctor_weekly_hours').select('*'),
      anon.from('schedule_exceptions').select('*'),
      anon.from('appointment_access_tokens').select('*'),
      anon.from('staff_members').select('*'),
    ]);
    for (const res of reads) {
      assert.ok(res.error || res.data.length === 0, 'anonymous patient-data read is denied or empty');
    }

    const forbiddenRpc = await anon.rpc('staff_reschedule', {
      p_id: '00000000-0000-0000-0000-000000000000',
      p_start: `${targetDay}T12:00:00Z`,
    });
    assert.ok(forbiddenRpc.error || forbiddenRpc.data?.code === 'forbidden',
      'anonymous staff reschedule is denied');
  });

  test('signed-in non-employees cannot manage schedules or read patient appointments', async () => {
    const plainClient = createClient(STACK_URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { error: signInErr } = await plainClient.auth.signInWithPassword({
      email: PLAIN_EMAIL, password: STAFF_PASSWORD,
    });
    assert.ifError(signInErr);

    const { data: denied, error: deniedErr } = await plainClient.from('appointments').select('*');
    assert.ok(deniedErr || (Array.isArray(denied) && denied.length === 0),
      'non-employees cannot read patient appointments');

    const insHours = await plainClient
      .from('doctor_weekly_hours')
      .insert({ doctor_slug: DOCTOR, weekday: 1, starts_at_local: '23:00', ends_at_local: '23:30' });
    assert.ok(insHours.error, 'non-employee schedule insert is blocked');

    // RLS-silenced UPDATEs return no error with zero affected rows, so both
    // the returned rows and the actual effect are verified.
    const updHours = await plainClient
      .from('doctor_weekly_hours')
      .update({ ends_at_local: '23:59' })
      .eq('doctor_slug', DOCTOR)
      .select('id');
    assert.ifError(updHours.error);
    assert.equal((updHours.data ?? []).length, 0, 'non-employee updates zero schedule rows');

    const forbiddenRpc = await plainClient.rpc('staff_reschedule', {
      p_id: '00000000-0000-0000-0000-000000000000',
      p_start: `${targetDay}T12:00:00Z`,
    });
    assert.ifError(forbiddenRpc.error);
    assert.equal(forbiddenRpc.data.code, 'forbidden');

    // This client holds a signed-in session in THIS process; stop its
    // auto-refresh timers so the test process can exit after the suite.
    plainClient.auth.stopAutoRefresh();
    await plainClient.auth.signOut();
  });
});

if (!tested) {
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated LOCAL Supabase stack (`supabase start`, Docker) plus SUPABASE_TEST_URL '
      + '(e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack service key), '
      + 'SUPABASE_TEST_ANON_KEY (that stack anon/publishable key). Production and .env.local '
      + 'credentials are never used.',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set. Nothing connected anywhere.',
      );
    },
  );
} else if (!loopbackHost) {
  test(
    'SUPABASE_TEST_URL is not a loopback host -> refusing to run (failure, never a skip or pass).',
    () => {
      throw new Error(
        'Integration environment refused: the test stack URL must be an isolated loopback stack '
          + '(localhost / 127.0.0.1 / ::1). Refusing to touch a hosted or production project; '
          + 'no client was created and no data was written.',
      );
    },
  );
}
