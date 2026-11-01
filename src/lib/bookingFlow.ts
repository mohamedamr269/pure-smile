// Booking submit orchestration (issue #3): the language-agnostic core of the
// patient's final booking step. The React page wires these results onto UI
// state; this module contains no React and no network imports, so it can be
// exercised directly by Node's built-in test runner (Node 22 strip-types).
//
// Guarantees under test (tests/unit/booking-flow.test.mjs):
//   * A confirmed booking is returned IMMEDIATELY, independent of the
//     optional confirmation e-mail: the e-mail decision resolves later via a
//     separate promise (`emailFollowup`) with a bounded budget. E-mail can
//     never delay, undo, or fake a booking result.
//   * A refused booking keeps its server code and, for `conflict` /
//     `outside_hours`, is marked retryable: the page sends the patient back
//     to the time-selection step (fresh slots) to choose again.
//   * A refused booking never dispatches an e-mail.

import type { BookResult } from './onlineBooking';

export type BookingAttemptInput = {
  doctor: string;
  /** One or more active services, all offered by the doctor (issue #47). */
  services: string[];
  start: string; // ISO instant (UTC) chosen from the slot grid
  fullName: string;
  phone: string;
  email: string | null; // optional: enables the e-mailed self-service link
  notes: string | null;
};

export type EmailFollowupState = 'notified' | 'manual_contact';

/** Upper bound on how long the page lets a confirmation e-mail call run. */
export const EMAIL_FOLLOWUP_BUDGET_MS = 4000;

export type EmailSender = (appointmentId: string) => Promise<boolean> | boolean;

/**
 * Fire-and-forget confirmation e-mail dispatch. Resolves to:
 *   - 'notified'         — the provider accepted the message
 *   - 'manual_contact'   — provider refused/failed, or the call exceeded the
 *                          budget (patient keeps the confirmed booking and is
 *                          asked to contact the clinic for changes)
 * Never rejects; the booking outcome is unaffected in every branch.
 */
export function dispatchConfirmationEmail(
  send: EmailSender,
  appointmentId: string,
  budgetMs: number = EMAIL_FOLLOWUP_BUDGET_MS,
): Promise<EmailFollowupState> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const delivery = Promise.resolve()
    .then(() => send(appointmentId))
    .then(Boolean, () => false);
  // Bounded budget: a slow/hung e-mail call cannot hold the UI hostage.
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
  /**
   * True when the patient can fix the refusal by choosing another time
   * (conflict / outside_hours): the page should return to the time step and
   * reload fresh availability.
   */
  retryToTimeStep: boolean;
};

export type BookingAttemptResult = {
  outcome: BookingAttemptOutcome;
  /**
   * Resolves after (or despite) the optional e-mail delivery; null when no
   * e-mail was provided or the booking was refused. The page surfaces the
   * confirmation BEFORE awaiting this.
   */
  emailFollowup: Promise<EmailFollowupState> | null;
};

export type AttemptBookingOptions = {
  input: BookingAttemptInput;
  /** Server-authoritative booking RPC binding (injected for tests). */
  book: (input: BookingAttemptInput) => Promise<BookResult>;
  /** Confirmation e-mail sender (injected for tests). */
  send: EmailSender;
  /** Called when the refusal lets the patient retry with a new time. */
  onRetry?: () => void;
  /** E-mail budget override (tests inject a small value). */
  emailBudgetMs?: number;
};

/**
 * Run one booking attempt. Resolves as soon as the authoritative booking RPC
 * returns — never later than that. The optional e-mail continues in
 * `emailFollowup` and must not block anything.
 */
export async function attemptBooking(options: AttemptBookingOptions): Promise<BookingAttemptResult> {
  const { input, book, send, onRetry, emailBudgetMs } = options;

  const result = await book(input);

  if (!result.ok) {
    const code = result.code ?? 'unavailable';
    const retryToTimeStep = code === 'conflict' || code === 'outside_hours';
    if (retryToTimeStep) {
      onRetry?.();
    }
    return {
      outcome: { confirmed: false, code, appointmentId: null, bookingReference: null, retryToTimeStep },
      emailFollowup: null,
    };
  }

  const appointmentId = result.id ?? null;
  const bookingReference = result.booking_reference ?? null;
  const emailFollowup =
    input.email && appointmentId
      ? dispatchConfirmationEmail(send, appointmentId, emailBudgetMs)
      : null;

  return {
    outcome: { confirmed: true, code: null, appointmentId, bookingReference, retryToTimeStep: false },
    emailFollowup,
  };
}
