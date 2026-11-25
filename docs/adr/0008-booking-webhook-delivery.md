# Booking Webhook Delivery (issues #7; supersedes the confirmation e-mail delivery)

**Status: accepted (issue #7; reschedule-link addendum in issue #166)**

After a new patient or receptionist booking succeeds, the confirmed visit is
delivered best-effort as a `POST` of a minimal booking event to a
**clinic-owned webhook endpoint** (`APPOINTMENT_WEBHOOK_URL`, a dedicated
Supabase Edge Function secret). The clinic builds its own WhatsApp
workflow behind that endpoint (for example an n8n webhook node); this
repository does not create, configure, import, or activate any n8n workflow.

Replaced: the former optional confirmation **e-mail** (Resend provider) is
retired for this flow. The e-mail is gone as a delivery channel, not as data:
the optional patient e-mail stays a contact field on the patient record and
is included in the webhook event **only when the patient supplied one**. The
WhatsApp workflow keys off the phone number, which every booking has.

The creation event carries `event`/`type` (`appointment.created`), the readable
booking reference, patient name and phone (plus e-mail when present), the
doctor and the itemized service list with bilingual display names, the
Cairo-local date and time (plus the absolute `starts_at` instant and
`Africa/Cairo`), and the secure self-service URL with the raw one-use token.

Unchanged guarantees, reverified by tests:

- **Booking first.** Delivery is fire-and-forget with a bounded budget (the
  browser's 4 s followup budget; the webhook POST itself capped at 8 s). A
  missing configuration or failed delivery can never delay, undo, or fake a
  confirmed booking; the patient keeps the on-page confirmation and is
  directed to contact the clinic.
- **Self-service links (issues #32/#33/#166).** The initial booking link and
  each successful reschedule notification have unguessable tokens whose
  SHA-256 hashes are stored in `appointment_access_tokens`. Previously
  delivered links remain usable until cancellation removes all token rows.
  Rescheduling is allowed until the visit starts; patient cancellation is
  allowed until 3 hours before it.
- **Token is released only to the webhook event.** The endpoint is server-side
  and optionally authenticated with an operator-configured header
  (`APPOINTMENT_WEBHOOK_AUTH_HEADER` / `..._AUTH_VALUE`, supplied later by the
  clinic owner through `supabase secrets set` — never committed, never in
  client code, never in logs or API responses). No public API can ever return
  the raw token.
- **Stable delivery identity.** The event carries a stable `event_id`, also
  sent in the `Idempotency-Key` header. The token row suppresses known
  successful replays and concurrent duplicate requests. The receiving
  workflow should deduplicate by this header because a network timeout can
  leave the sender unsure whether the endpoint accepted an event.
- **Safe logging and failure codes.** Delivery failures surface only
  business-safe reason codes (`webhook_not_configured`, `webhook_failed`,
  `token_failed`, …); the endpoint URL, its auth header, the service-role
  key, and raw provider error text never appear in logs, responses, or events.
- **Lifecycle events.** A new no-deposit booking triggers
  `appointment.created`; deposit-pending bookings wait for payment
  instructions, then emit `appointment.confirmed` after approval. A successful patient or staff reschedule emits
  `appointment.rescheduled` with the new secure self-service URL and the same
  Cairo-local cutoff policy; cancellation emits `appointment.cancelled`
  without a self-service URL.
- **Retry-safe token confidentiality (issue #166).** The reschedule URL token
  is never stored in plaintext in the outbox. Its authenticated ciphertext is
  stored separately from the event payload until delivery succeeds, so retry
  sends the same URL. Only the authenticated clinic webhook receives the raw
  link.

## Deposit notification routing addendum

Deposit-pending bookings do not emit `appointment.created`. The notification
queue owns the payment instructions, secure self-service URL, reminders,
review requests, rejection, and expiry messages. Once a deposit is approved,
the queue's `deposit_approved` row acts only as an internal dispatch signal;
the appointment webhook outbox sends one durable `appointment.confirmed`
event per payment cycle, including the secure self-service URL. Rejection and
expiry do not also emit the generic `appointment.cancelled` webhook. The
receiving workflow deduplicates using the stable event ID / `Idempotency-Key`.
