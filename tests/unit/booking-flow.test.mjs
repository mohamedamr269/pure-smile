// Unit tests for the booking submit orchestration seam (issue #3).
//
// `src/lib/bookingFlow.ts` is the language-agnostic core of the patient's
// final booking step: it runs the authoritative booking RPC, returns the
// confirmed result IMMEDIATELY (independent of the optional confirmation
// e-mail), dispatches the e-mail fire-and-forget with a bounded budget, and
// marks a conflict as retryable so the patient can choose another time.
//
// These tests run on Node 22 with fake functions — no network, no Supabase
// project, no e-mail, no React (the page maps the returned states onto UI).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { attemptBooking, dispatchConfirmationEmail, EMAIL_FOLLOWUP_BUDGET_MS } = await import(
  '../../src/lib/bookingFlow.ts'
);

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const okBook = (id) => async () => ({ ok: true, code: null, id });
const refuseBook = (code) => async () => ({ ok: false, code, id: null });

const INPUT = {
  doctor: 'dr-mariam-ahmed',
  services: ['teeth-cleaning'],
  start: '2026-10-30T09:00:00Z',
  fullName: 'Test Patient',
  phone: '+201000000000',
  email: 'patient@clinic-test.local',
  notes: null,
};

describe('attemptBooking: success is surfaced before the optional e-mail settles', () => {
  test('confirmed immediately even when the e-mail dispatch is still pending', async () => {
    const send = deferred(); // deliberately never-gratuitous slow sender
    const { outcome, emailFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-1'),
      send: () => send.promise,
      emailBudgetMs: EMAIL_FOLLOWUP_BUDGET_MS,
    });

    assert.equal(outcome.confirmed, true, 'booking success surfaced without waiting for e-mail');
    assert.equal(outcome.appointmentId, 'appt-1');
    assert.equal(outcome.retryToTimeStep, false);

    // The e-mail promise is still unresolved at this point — proof the
    // on-page confirmation does not depend on delivery. Let it succeed now.
    send.resolve(true);
    assert.equal(await emailFollowup, 'notified');
  });

  test('failing e-mail never undoes the confirmation -> manual contact', async () => {
    const send = deferred();
    const { outcome, emailFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-2'),
      send: () => send.promise,
    });
    assert.equal(outcome.confirmed, true);
    send.reject(new Error('provider down'));
    assert.equal(await emailFollowup, 'manual_contact', 'a failed send keeps the booking, manual contact follows');
  });

  test('slow e-mail beyond the budget degrades to manual contact', async () => {
    const started = Date.now();
    const { outcome, emailFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-3'),
      send: () => new Promise(() => {}), // hangs forever
      emailBudgetMs: 15,
    });
    assert.equal(outcome.confirmed, true);
    assert.equal(await emailFollowup, 'manual_contact');
    assert.ok(Date.now() - started < 5000, 'budget respected, patient is not held hostage by a slow sender');
  });

  test('boolean false from the dispatcher also means manual contact', async () => {
    const { emailFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-4'),
      send: () => false,
    });
    assert.equal(await emailFollowup, 'manual_contact');
  });
});

describe('attemptBooking: conflicts stay retryable; refusal dispatches nothing', () => {
  test('conflict sends the patient back to choose another time (retryable)', async () => {
    let retries = 0;
    let emailCalls = 0;
    const { outcome, emailFollowup } = await attemptBooking({
      input: INPUT,
      book: refuseBook('conflict'),
      send: () => { emailCalls += 1; return true; },
      onRetry: () => { retries += 1; },
    });
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.code, 'conflict');
    assert.equal(outcome.retryToTimeStep, true, 'a conflict message lets the patient choose again');
    assert.equal(retries, 1, 'the page moved to the time-selection step and reloads slots');
    assert.equal(emailCalls, 0, 'no confirmation e-mail is dispatched for a refused booking');
    assert.equal(emailFollowup, null);
  });

  test('outside_hours is retryable like a conflict', async () => {
    const { outcome } = await attemptBooking({
      input: INPUT,
      book: refuseBook('outside_hours'),
      send: () => true,
      onRetry: () => {},
    });
    assert.equal(outcome.retryToTimeStep, true);
  });

  test('other refusal codes are returned verbatim and are NOT retryable', async () => {
    for (const code of ['too_soon', 'out_of_range', 'no_duration', 'not_published', 'closed', 'unavailable']) {
      let retries = 0;
      const { outcome } = await attemptBooking({
        input: INPUT,
        book: refuseBook(code),
        send: () => true,
        onRetry: () => { retries += 1; },
      });
      assert.equal(outcome.confirmed, false);
      assert.equal(outcome.code, code);
      assert.equal(outcome.retryToTimeStep, false, `${code} keeps the patient on the current step`);
      assert.equal(retries, 0);
    }
  });

  test('email-absent booking: confirmed with no followup promise and no dispatch', async () => {
    let emailCalls = 0;
    const { outcome, emailFollowup } = await attemptBooking({
      input: { ...INPUT, email: null },
      book: okBook('appt-5'),
      send: () => { emailCalls += 1; return true; },
    });
    assert.equal(outcome.confirmed, true);
    assert.equal(emailFollowup, null, 'no e-mail followup for an email-less booking');
    assert.equal(emailCalls, 0, 'nothing dispatched when no e-mail was provided');
  });
});

describe('dispatchConfirmationEmail', () => {
  test('clears the budget timer after email delivery settles', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const timers = [];
    const cleared = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
      const timer = originalSetTimeout(callback, delay, ...args);
      timers.push(timer);
      return timer;
    };
    globalThis.clearTimeout = (timer) => {
      cleared.push(timer);
      return originalClearTimeout(timer);
    };

    try {
      assert.equal(await dispatchConfirmationEmail(async () => true, 'x', 60_000), 'notified');
      assert.equal(timers.length, 1);
      assert.deepEqual(cleared, timers, 'a successful send leaves no pending timeout behind');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test('notified on true, manual_contact on false/throw, budget never blocks the caller', async () => {
    assert.equal(await dispatchConfirmationEmail(async () => true, 'x'), 'notified');
    assert.equal(await dispatchConfirmationEmail(async () => false, 'x'), 'manual_contact');
    assert.equal(
      await dispatchConfirmationEmail(async () => { throw new Error('no config'); }, 'x'),
      'manual_contact',
    );
    assert.equal(
      await dispatchConfirmationEmail(() => new Promise(() => {}), 'x', 10),
      'manual_contact',
    );
  });

  test('default budget is 4 seconds (page never waits longer than that)', () => {
    assert.equal(EMAIL_FOLLOWUP_BUDGET_MS, 4000);
  });
});
