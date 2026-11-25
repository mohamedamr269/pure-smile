// Unit tests for the booking submit orchestration seam (issues #3, #7).
//
// `src/lib/bookingFlow.ts` is the language-agnostic core of the patient's
// final booking step: it runs the authoritative booking RPC, returns the
// confirmed result IMMEDIATELY (independent of the optional booking webhook),
// dispatches the webhook fire-and-forget with a bounded budget, and marks a
// conflict as retryable so the patient can choose another time.
//
// These tests run on Node 22 with fake functions — no network, no Supabase
// project, no n8n endpoint, no React (the page maps the returned states onto
// UI).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { attemptBooking, dispatchBookingWebhook, WEBHOOK_FOLLOWUP_BUDGET_MS } = await import(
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

describe('attemptBooking: success is surfaced before the optional webhook settles', () => {
  test('confirmed immediately even when the webhook dispatch is still pending', async () => {
    const send = deferred(); // deliberately never-gratuitous slow sender
    const { outcome, webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-1'),
      send: () => send.promise,
      webhookBudgetMs: WEBHOOK_FOLLOWUP_BUDGET_MS,
    });

    assert.equal(outcome.confirmed, true, 'booking success surfaced without waiting for delivery');
    assert.equal(outcome.appointmentId, 'appt-1');
    assert.equal(outcome.retryToTimeStep, false);

    // The webhook promise is still unresolved at this point — proof the
    // on-page confirmation does not depend on delivery. Let it succeed now.
    send.resolve(true);
    assert.equal(await webhookFollowup, 'notified');
  });

  test('failing webhook never undoes the confirmation -> manual contact', async () => {
    const send = deferred();
    const { outcome, webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-2'),
      send: () => send.promise,
    });
    assert.equal(outcome.confirmed, true);
    send.reject(new Error('webhook down'));
    assert.equal(await webhookFollowup, 'manual_contact', 'a failed dispatch keeps the booking, manual contact follows');
  });

  test('slow webhook beyond the budget degrades to manual contact', async () => {
    const started = Date.now();
    const { outcome, webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-3'),
      send: () => new Promise(() => {}), // hangs forever
      webhookBudgetMs: 15,
    });
    assert.equal(outcome.confirmed, true);
    assert.equal(await webhookFollowup, 'manual_contact');
    assert.ok(Date.now() - started < 5000, 'budget respected, patient is not held hostage by a slow sender');
  });

  test('boolean false from the dispatcher also means manual contact', async () => {
    const { webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: okBook('appt-4'),
      send: () => false,
    });
    assert.equal(await webhookFollowup, 'manual_contact');
  });

  test('every confirmed booking is dispatched (e-mail optional, WhatsApp is phone-based)', async () => {
    let dispatches = 0;
    const { webhookFollowup } = await attemptBooking({
      input: { ...INPUT, email: null },
      book: okBook('appt-6'),
      send: () => { dispatches += 1; return true; },
    });
    assert.equal(await webhookFollowup, 'notified');
    assert.equal(dispatches, 1, 'an email-less booking still posts its booking event');
  });

  test('deposit-pending booking leaves delivery to the payment queue and skips the creation webhook', async () => {
    let dispatches = 0;
    const { outcome, webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: async () => ({
        ok: true, code: null, id: 'appt-deposit', booking_reference: 'QVFTDJWJ',
        status: 'pending', deposit_payment_state: 'awaiting_payment', deposit_amount_egp: 175,
      }),
      send: () => { dispatches += 1; return true; },
    });

    assert.equal(outcome.confirmed, true, 'the pending reservation still succeeds');
    assert.equal(outcome.appointmentStatus, 'pending');
    assert.equal(outcome.depositPaymentState, 'awaiting_payment');
    assert.equal(webhookFollowup, null, 'no creation webhook is dispatched before deposit approval');
    assert.equal(dispatches, 0);
  });
});

describe('attemptBooking: conflicts stay retryable; refusal dispatches nothing', () => {
  test('conflict sends the patient back to choose another time (retryable)', async () => {
    let retries = 0;
    let webhookCalls = 0;
    const { outcome, webhookFollowup } = await attemptBooking({
      input: INPUT,
      book: refuseBook('conflict'),
      send: () => { webhookCalls += 1; return true; },
      onRetry: () => { retries += 1; },
    });
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.code, 'conflict');
    assert.equal(outcome.retryToTimeStep, true, 'a conflict message lets the patient choose again');
    assert.equal(retries, 1, 'the page moved to the time-selection step and reloads slots');
    assert.equal(webhookCalls, 0, 'no booking event is dispatched for a refused booking');
    assert.equal(webhookFollowup, null);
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
    for (const code of ['too_soon', 'out_of_range', 'no_duration', 'not_published', 'closed', 'unavailable', 'price_not_set']) {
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
      assert.equal(outcome.priceChanged, false);
      assert.equal(retries, 0);
    }
  });

  test('price_changed refusal surfaces fresh quote details for patient reconfirmation (issue #85)', async () => {
    let retries = 0;
    const freshItems = [
      { service: 'teeth-cleaning', position: 0, duration_minutes: 30, buffer_minutes: 10, price_egp: 350 },
    ];
    const { outcome, webhookFollowup } = await attemptBooking({
      input: { ...INPUT, acceptedTotalPriceEgp: 300 },
      book: async () => ({
        ok: false,
        code: 'price_changed',
        id: null,
        total_price_egp: 350,
        total_deposit_egp: 90,
        deposit_configured: true,
        payment_method_configured: true,
        items: freshItems,
      }),
      send: () => true,
      onRetry: () => { retries += 1; },
    });
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.code, 'price_changed');
    assert.equal(outcome.retryToTimeStep, false, 'does not send back to time slot step');
    assert.equal(outcome.priceChanged, true);
    assert.equal(outcome.freshTotalPriceEgp, 350);
    assert.equal(outcome.freshTotalDepositEgp, 90);
    assert.equal(outcome.depositConfigured, true);
    assert.equal(outcome.paymentMethodConfigured, true);
    assert.deepEqual(outcome.freshItems, freshItems);
    assert.equal(retries, 0);
    assert.equal(webhookFollowup, null);
  });
});

describe('dispatchBookingWebhook', () => {
  test('clears the budget timer after webhook delivery settles', async () => {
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
      assert.equal(await dispatchBookingWebhook(async () => true, 'x', 60_000), 'notified');
      assert.equal(timers.length, 1);
      assert.deepEqual(cleared, timers, 'a successful dispatch leaves no pending timeout behind');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test('notified on true, manual_contact on false/throw, budget never blocks the caller', async () => {
    assert.equal(await dispatchBookingWebhook(async () => true, 'x'), 'notified');
    assert.equal(await dispatchBookingWebhook(async () => false, 'x'), 'manual_contact');
    assert.equal(
      await dispatchBookingWebhook(async () => { throw new Error('no config'); }, 'x'),
      'manual_contact',
    );
    assert.equal(
      await dispatchBookingWebhook(() => new Promise(() => {}), 'x', 10),
      'manual_contact',
    );
  });

  test('default budget is 4 seconds (page never waits longer than that)', () => {
    assert.equal(WEBHOOK_FOLLOWUP_BUDGET_MS, 4000);
  });
});
