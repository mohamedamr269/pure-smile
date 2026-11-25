// Booking submit orchestration (issues #3, #7): the language-agnostic core of
// the patient's final booking step. The React page wires these results onto UI
// state; this module contains no React and no network imports, so it can be
// exercised directly by Node's built-in test runner (Node 22 strip-types).
//
// Guarantees under test (tests/unit/booking-flow.test.mjs):
//   * A successful reservation is returned IMMEDIATELY, independent of the
//     optional booking webhook: the decision resolves later via a separate
//     promise (`webhookFollowup`) with a bounded budget. Webhook delivery can
//     never delay, undo, or fake a booking result.
//   * A refused booking keeps its server code and, for `conflict` /
//     `outside_hours`, is marked retryable: the page sends the patient back
//     to the time-selection step (fresh slots) to choose again.
//   * A refused booking dispatches no webhook event.

import type { BookResult, PriceQuoteItem } from './onlineBooking';

export type BookingAttemptInput = {
  doctor: string;
  /** One or more active services, all offered by the doctor (issue #47). */
  services: string[];
  start: string; // ISO instant (UTC) chosen from the slot grid
  fullName: string;
  phone: string;
  email: string | null; // optional supplemental contact detail
  notes: string | null;
  /** Accepted quote total in EGP (issue #85). Server revalidates atomically. */
  acceptedTotalPriceEgp?: number | null;
  acceptedDepositEgp?: number | null;
  idempotencyKey: string;
};

export type WebhookFollowupState = 'notified' | 'manual_contact';

/** Upper bound on how long the page lets a booking webhook call run. */
export const WEBHOOK_FOLLOWUP_BUDGET_MS = 4000;

export type WebhookSender = (appointmentId: string) => Promise<boolean> | boolean;

/**
 * Fire-and-forget booking webhook dispatch (the clinic's own WhatsApp
 * workflow consumes the event). Resolves to:
 *   - 'notified'         — the webhook endpoint accepted the event
 *   - 'manual_contact'   — delivery refused/failed, or the call exceeded the
 *                          budget (patient keeps the confirmed booking and is
 *                          asked to contact the clinic for changes)
 * Never rejects; the booking outcome is unaffected in every branch.
 */
export function dispatchBookingWebhook(
  send: WebhookSender,
  appointmentId: string,
  budgetMs: number = WEBHOOK_FOLLOWUP_BUDGET_MS,
): Promise<WebhookFollowupState> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const delivery = Promise.resolve()
    .then(() => send(appointmentId))
    .then(Boolean, () => false);
  // Bounded budget: a slow/hung webhook call cannot hold the UI hostage.
  const timeout = new Promise<boolean>((resolve) => {
    timeoutId = setTimeout(() => resolve(false), budgetMs);
  });

  return Promise.race([delivery, timeout])
    .then((sent) => (sent ? 'notified' : 'manual_contact'))
    .finally(() => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
}

export type BookingAttemptOutcome = {
  /** True exactly when the server-side reservation succeeded. */
  confirmed: boolean;
  /** Server code for a refusal (null when confirmed). */
  code: string | null;
  /** Reserved appointment id (null when refused). */
  appointmentId: string | null;
  /** Readable booking reference (issue #26; null when refused or unknown). */
  bookingReference: string | null;
  /** Confirmed total price in EGP (issue #85). */
  totalPriceEgp?: number | null;
  /**
   * True when the patient can fix the refusal by choosing another time
   * (conflict / outside_hours): the page should return to the time step and
   * reload fresh availability.
   */
  retryToTimeStep: boolean;
  /**
   * True when the server refused booking because prices changed (issue #85).
   * Patient must review the updated pricing before reconfirming.
   */
  priceChanged?: boolean;
  /** Fresh server quote items on price_changed refusal. */
  freshItems?: PriceQuoteItem[];
  /** Fresh server quote total on price_changed refusal. */
  freshTotalPriceEgp?: number | null;
  freshTotalDepositEgp?: number | null;
  depositConfigured?: boolean;
  paymentMethodConfigured?: boolean;
  appointmentStatus?: 'confirmed' | 'pending';
  depositPaymentState?: string;
  depositAmountEgp?: number | null;
  depositDueAt?: string | null;
  paymentMethodName?: string | null;
  paymentMethodAccount?: string | null;
  paymentInstructionsAr?: string | null;
  paymentInstructionsEn?: string | null;
};

export type BookingAttemptResult = {
  outcome: BookingAttemptOutcome;
  /**
   * Resolves after (or despite) the optional webhook delivery; null when the
   * booking was refused. The page surfaces the confirmation BEFORE awaiting
   * this.
   */
  webhookFollowup: Promise<WebhookFollowupState> | null;
};

export type AttemptBookingOptions = {
  input: BookingAttemptInput;
  /** Server-authoritative booking RPC binding (injected for tests). */
  book: (input: BookingAttemptInput) => Promise<BookResult>;
  /** Booking webhook sender (injected for tests). */
  send: WebhookSender;
  /** Called when the refusal lets the patient retry with a new time. */
  onRetry?: () => void;
  /** Webhook budget override (tests inject a small value). */
  webhookBudgetMs?: number;
};

/**
 * Run one booking attempt. Resolves as soon as the authoritative booking RPC
 * returns — never later than that. The optional webhook event continues in
 * `webhookFollowup` and must not block anything.
 */
export async function attemptBooking(options: AttemptBookingOptions): Promise<BookingAttemptResult> {
  const { input, book, send, onRetry, webhookBudgetMs } = options;

  const result = await book(input);

  if (!result.ok) {
    const code = result.code ?? 'unavailable';
    const retryToTimeStep = code === 'conflict' || code === 'outside_hours';
    if (retryToTimeStep) {
      onRetry?.();
    }
    const priceChanged = code === 'price_changed';
    return {
      outcome: {
        confirmed: false,
        code,
        appointmentId: null,
        bookingReference: null,
        retryToTimeStep,
        priceChanged,
        freshItems: priceChanged ? result.items ?? [] : undefined,
        freshTotalPriceEgp: priceChanged ? result.total_price_egp ?? null : undefined,
        freshTotalDepositEgp: priceChanged ? result.total_deposit_egp ?? result.deposit_amount_egp ?? null : undefined,
        depositConfigured: result.deposit_configured,
        paymentMethodConfigured: result.payment_method_configured
          ?? (result.code === 'payment_method_not_configured' ? false : undefined),
      },
      webhookFollowup: null,
    };
  }

  const appointmentId = result.id ?? null;
  const bookingReference = result.booking_reference ?? null;
  const totalPriceEgp = result.total_price_egp ?? null;
  // Deposit-pending bookings are announced by the notification queue only.
  // The appointment webhook is sent after approval; calling it now would be a
  // known no-op and incorrectly show the patient a delivery-failure warning.
  const awaitsDeposit = result.status === 'pending'
    && result.deposit_payment_state === 'awaiting_payment';
  // The patient's e-mail is optional and unrelated to webhook delivery.
  const webhookFollowup = appointmentId && !awaitsDeposit
    ? dispatchBookingWebhook(send, appointmentId, webhookBudgetMs)
    : null;

  return {
    outcome: {
      confirmed: true,
      code: null,
      appointmentId,
      bookingReference,
      totalPriceEgp,
      appointmentStatus: result.status ?? 'confirmed',
      depositPaymentState: result.deposit_payment_state ?? 'not_required',
      depositAmountEgp: result.deposit_amount_egp ?? 0,
      depositDueAt: result.deposit_due_at ?? null,
      paymentMethodName: result.payment_method_name ?? null,
      paymentMethodAccount: result.payment_method_account ?? null,
      paymentInstructionsAr: result.payment_instructions_ar ?? null,
      paymentInstructionsEn: result.payment_instructions_en ?? null,
      retryToTimeStep: false,
    },
    webhookFollowup,
  };
}
