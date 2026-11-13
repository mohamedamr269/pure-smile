# Booking Webhook Delivery (issues #7; supersedes the confirmation e-mail delivery)

**Status: accepted (issue #7 product decision: WhatsApp first, e-mail retired)**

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

What the event carries: `event`/`type` (`appointment.created`), the readable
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
- **Self-service links unchanged (issues #32/#33).** Exactly one live
  self-service token per appointment, stored ONLY as its SHA-256 hash in
  `appointment_access_tokens`; rescheduling until the visit starts and patient
  cancellation until 3 hours before it; the link is single-use (cancelling
  removes the token rows).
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
- **Reschedule events carry the self-service link (issue #166).** Both
  patient- and staff-initiated reschedules deliver the link at **delivery
  time**, never in the queued payload: the raw token is minted or rotated
  inside the webhook handler only after a `appointment.rescheduled` event is
  successfully claimed, and is injected into the delivered JSON — it never
  appears in the queued `appointment_webhook_events` payload, any table
  column, a public API response, or logs. When the delivering request
  presents the appointment's live link token, it is reused without rotation;
  when delivery is driven by a patient session token or by staff, the old
  link-token rows are deleted and a fresh hash-only token is minted so the
  rescheduled event delivers a usable URL. If the visit is no longer
  confirmed, or the event is cancelled outright, it is delivered without any
  self-service section; if no link can be built for a confirmed visit, the
  event is held back instead of being delivered broken. A persistent
  link-building failure therefore keeps the event queued until its delivery
  attempts are exhausted (it is then never delivered at all) — deliberate: a
  schedule update the patient cannot act on is worse than none, and the
  clinic still sees the change in its staff panel. Accepted trade-off:
  rotating the token on session/staff-driven delivery invalidates older
  queued events authorized by the old credential hash; the patient recovers
  through the verification-code flow (issues #122–#126). A failed rotate is
  undone: the live hash captured before the delete is restored, so a backend
  error never leaves the patient without their working link. Status changes
  and cancellations remain delivered without self-service links.
