# Supabase Edge Function: appointment-webhook

Delivers confirmed booking lifecycle events as HTTP POST requests to a
clinic-configured webhook endpoint. A no-deposit booking is sent after creation;
reschedules and cancellations are queued by a database trigger and sent after
the successful patient or staff operation.
The endpoint owner is the clinic — it is expected to feed the clinic's own
WhatsApp workflow builder (e.g. an n8n webhook node). **No workflow is created
or configured by this repository**: the clinic builds and owns it.

This is a deployment-only integration: the raw self-service token is never
exposed through the website's public API. Initial, reschedule, and deposit
link tokens are stored as SHA-256 hashes; reschedule and deposit-confirmation tokens are
additionally encrypted inside the private webhook outbox until delivery
completes, then delivered only inside the authenticated clinic webhook payload.

## Event payload

```json
{
  "event_id": "appointment.created:7KQ2XH3M",
  "event": "appointment.created",
  "type": "appointment.created",
  "booking_reference": "7KQ2XH3M",
  "status": "confirmed",
  "patient": {
    "name": "Sara Mostafa",
    "phone": "+201001234567",
    "email": "patient@example.com"
  },
  "doctor": { "slug": "dr-mariam-ahmed", "name_en": "Dr. Mariam Ahmed", "name_ar": "د. مريم أحمد" },
  "services": [
    { "slug": "teeth-cleaning", "name_en": "Teeth Cleaning", "name_ar": "تنظيف الأسنان" }
  ],
  "schedule": {
    "starts_at": "2026-11-05T10:00:00Z",
    "local_date": "2026-11-05",
    "local_time": "12:00 PM",
    "timezone": "Africa/Cairo"
  },
  "self_service": {
    "url": "https://your-site/appointment/<secure-token>",
    "reschedule_until": "visit start (Africa/Cairo)",
    "cancel_until": "3 hours before visit start (Africa/Cairo)"
  },
  "occurred_at": "2026-11-05T08:02:11.000Z"
}
```

Notes:

- `patient.email` is present **only when the patient supplied an e-mail**;
  the WhatsApp workflow should key off `patient.phone`.
- `self_service.url` carries a secure bearer token. The endpoint is a trusted
  channel (it is server-side and authenticated); the token itself never
  appears in any public API response, plaintext database column, or log. Only
  its SHA-256 hash is stored in `appointment_access_tokens`.

## Required configuration (fail-safe)

The function is a no-op (`{ sent: false, reason: 'webhook_not_configured' }`)
when not configured, so a missing webhook never undoes a booking change:

- `APPOINTMENT_WEBHOOK_URL` — the clinic's POST endpoint (HTTPS strongly
  recommended; `http:` is accepted only for local testing).
- `PUBLIC_APP_URL` — public website origin used to build the self-service
  link (`{PUBLIC_APP_URL}/appointment/{token}`).
- `APPOINTMENT_WEBHOOK_AUTH_HEADER` / `APPOINTMENT_WEBHOOK_AUTH_VALUE` —
  optional authenticating header sent with every delivery (for example
  `x-webhook-secret: <clinic-owned value>` or
  `Authorization: Bearer <clinic-owned value>`). Both must be set together.
  Never commit or ship these values in client code; the clinic supplies them
  later through Supabase secrets.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically by
the platform and must never be set manually in code.

## Delivery behavior

- **Stable event identity.** Each booking event includes an `event_id` and the
  same value is sent in the `Idempotency-Key` header. The function uses the
  unique self-service token row to suppress known successful replays and
  concurrent duplicate requests. The receiving workflow should also
  deduplicate by `Idempotency-Key`, since an HTTP timeout can leave the sender
  unsure whether the receiver accepted the event.
- **Bounded timeout.** The outbound POST is capped (`WEBHOOK_TIMEOUT_MS`,
  8 seconds); a slow endpoint cannot wedge booking submission.
- **Failure is isolated.** Any delivery failure (endpoint error, timeout,
  network error) answers `{ sent: false, reason: 'webhook_failed' }`. The
  booking itself is already confirmed and is never affected; reason codes are
  business-safe only and never include the endpoint URL or credentials.
- **Abuse guard.** Only appointments created within the last 10 minutes can
  trigger delivery, so the function cannot be replayed endlessly against
  arbitrary appointment ids.

## Lifecycle event types

The webhook keeps the existing creation contract and adds a deposit-confirmation
event:

- `appointment.created` — a newly created no-deposit booking (`status:
  "confirmed"`) with its secure `self_service.url`.
- Deposit-pending bookings do not call the creation webhook. The
  `notification-delivery` queue sends the payment instructions and secure
  self-service URL. Once staff approves the deposit, the same durable webhook
  outbox sends one `appointment.confirmed` event per payment cycle with the
  secure self-service URL. The queue's `deposit_approved` row is only an
  internal wake-up/retry signal and is never returned as a patient message.
- `appointment.rescheduled` — emitted when a patient or staff member changes
  the appointment start. Includes `previous_schedule`, the new `schedule`,
  and `self_service` with a fresh valid URL plus the existing cutoff policy
  fields. Previously delivered links remain valid; cancellation removes all
  link-token rows.
- `appointment.cancelled` — emitted when a patient or staff member cancels the
  appointment. Includes the appointment's last schedule and `status: cancelled`.
  Deposit rejection and expiry are reported through their queue messages and
  do not also emit this generic cancellation event.

Every event includes `event_id`, `event`, and `type`. The receiving workflow
should branch on `event` (or `type`) and deduplicate by `Idempotency-Key` /
`event_id`. Change events contain the patient phone, optional email, doctor,
services and schedule snapshot. Reschedule and deposit-confirmation events add
the raw secure URL to the outbound authenticated webhook payload. The outbox stores its token
encrypted in a separate column so a retry can reproduce the same URL; it does
not store the token in plaintext in the event payload. Cancellation events
contain no self-service URL.

Change snapshots are written transactionally to
`public.appointment_webhook_events` by the migration
`20261106120000_appointment_change_webhook_events.sql`. Delivery is triggered
by the patient/staff API after the database operation succeeds. The function
requires either the patient secure token or the same authenticated staff user
that performed the change; a booking reference or appointment ID alone cannot
authorize a delivery. Events use compare-and-set claiming and retain their
delivery status/attempt count. The receiver should deduplicate because a
network timeout can happen after it accepts a message.

Reschedule-link encryption uses a purpose-specific key derived from the
platform service-role key. If rotating that key, allow pending webhook events
to drain first; already delivered links are unaffected.

## Browser access (CORS / preflight)

The function answers `OPTIONS` preflight requests directly and returns
permissive CORS headers plus `Access-Control-Allow-Origin: *` on every
response, so `supabase.functions.invoke('appointment-webhook', ...)` works
from the browser as part of the booking flow.

## Setup (operator, after implementation)

```bash
supabase functions deploy appointment-webhook --no-verify-jwt=false

# The clinic owner supplies the endpoint and its auth material; they are
# never stored in this repository or its chat history.
supabase secrets set \
  APPOINTMENT_WEBHOOK_URL='https://n8n.your-domain/webhook/appointment-created' \
  APPOINTMENT_WEBHOOK_AUTH_HEADER='x-webhook-secret' \
  APPOINTMENT_WEBHOOK_AUTH_VALUE='<clinic-owned secret>' \
  PUBLIC_APP_URL='https://your-site'
```

After applying the new migration and deploying both
`appointment-webhook` and `notification-delivery`, test a no-deposit booking,
a deposit-pending booking, deposit approval, reschedule, and cancellation with
a controlled test appointment. The n8n workflow should branch on `event`,
deduplicate by `event_id` / `Idempotency-Key`, and send the matching approved
WhatsApp template. The deposit approval webhook is `appointment.confirmed`;
the queue's `appointment.deposit_approved` is internal and must not be sent to
the patient.
