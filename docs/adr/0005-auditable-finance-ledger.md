# Clinic Finance Ledger

**Status: accepted**

## Context

The clinic needs simple revenue and expense reporting without a payment
gateway. Recorded amounts must reflect money staff actually collected or paid,
and must not be inferred from scheduled appointments or service prices.

## Decision

1. Store revenue and expenses in `clinic_finance_entries` as positive EGP
   amounts with a plain `entry_date` representing the Africa/Cairo business
   date. Revenue may reference an appointment; expenses cannot.
2. Allow administrators to create, view, and correct entries. Receptionists
   and anonymous callers are denied by both table grants and RLS.
3. Stamp creator/updater user ids and timestamps in a database trigger. A
   correction preserves creator and creation time, and never updates an
   appointment.
4. Do not expose ledger deletion or payment processing. This is an operator
   ledger of collected or paid amounts, not a checkout system.

## Consequences

- Finance access is isolated from patient appointment data and staff booking
  permissions.
- Corrections update the entry in place and retain who created it and who last
  changed it; no full before/after accounting journal is represented.
- Reports can group entries by their Cairo-local business date without
  converting a timestamp in the browser.

## Addendum: reviewed appointment deposits (issue #220)

An approved deposit is money the clinic has confirmed receiving, so approval
creates one positive `revenue` entry categorized as `appointment_deposit` and
linked to the appointment. The appointment-row lock, terminal payment state,
and unique partial index make retries idempotent. Rejected or expired deposits
create no revenue entry. Any refund remains a staff-managed correction or
separate finance operation; deposit review never triggers an automatic refund.

## Addendum: deposits carried through schedule disruptions (issue #222)

When a disruption interrupts an unpaid deposit appointment, the payment
deadline pauses and the original payment-cycle id becomes stale. The patient
must choose an available doctor for the same services, review the server's
current price/deposit quote, and explicitly accept it. Acceptance creates a
new payment cycle and a one-hour deadline when an amount remains due. A review
callback must include the exact cycle id it reviewed, so late replies cannot
approve the new quote.

Collected deposits remain held funds across replacement quotes. The current
quote records how much existing credit applies and any excess that requires
manual settlement; a replacement never creates a second income entry for the
same collected money. New approved payments are recorded once per payment
cycle. The ledger remains the record of funds actually received, while the
quote/reconciliation snapshots explain their allocation; no automatic refund
or transfer is performed.
