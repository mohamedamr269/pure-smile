# Supabase Edge Function: appointment-webhook

Delivers confirmed booking lifecycle events as HTTP POST requests to a
clinic-configured webhook endpoint. A new booking is sent after creation;
reschedules and cancellations are queued by a database trigger and sent after
the successful patient or staff operation.
The endpoint owner is the clinic — it is expected to feed the clinic's own
WhatsApp workflow builder (e.g. an n8n webhook node). **No workflow is created
or configured by this repository**: the clinic builds and owns it.

This is a deployment-only integration: the raw self-service token is never
exposed through the website's public API; it is generated here, stored as a
SHA-256 hash, and delivered only inside the webhook payload.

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
    "url": "https://your-site/appointment/<one-use-token>",
    "reschedule_until": "visit start (Africa/Cairo)",
    "cancel_until": "3 hours before visit start (Africa/Cairo)"
  },
  "occurred_at": "2026-11-05T08:02:11.000Z"
}
```

Notes:

- `patient.email` is present **only when the patient supplied an e-mail**;
  the WhatsApp workflow should key off `patient.phone`.
- `self_service.url` carries the single-use token. The endpoint is a trusted
  channel (it is server-side and authenticated); the token itself never
  appears in any API response, database column, or log. Only its SHA-256 hash
  is persisted.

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

The webhook keeps the existing creation contract and adds two event types:

- `appointment.created` — a newly confirmed booking. `status` is `confirmed`;
  includes the one-time secure `self_service.url` as before.
- `appointment.rescheduled` — emitted when a patient or staff member changes
  the appointment start. Includes `previous_schedule` and the new `schedule`,
  plus a `self_service` section (same shape as the creation event) delivered
  at delivery time: if the delivering request presents the appointment's live
  link token it is reused; a session- or staff-driven delivery rotates the
  token (old rows deleted, a fresh hash-only row minted) so the event always
  carries a URL the patient can actually use. The raw token is never written
  into the queued payload — see the security section below.
- `appointment.cancelled` — emitted when a patient or staff member cancels the
  appointment. Includes the appointment's last schedule and `status: cancelled`;
  no `self_service` section.

Every event includes `event_id`, `event`, and `type`. The receiving workflow
should branch on `event` (or `type`) and deduplicate by `Idempotency-Key` /
`event_id`. Change events contain the patient phone, optional email, doctor,
services and schedule snapshot, but never the patient self-service token.

Change snapshots are written transactionally to
`public.appointment_webhook_events` by the migration
`20261106120000_appointment_change_webhook_events.sql`. Delivery is triggered
by the patient/staff API after the database operation succeeds. The function
requires either the patient secure token or the same authenticated staff user
that performed the change; a booking reference or appointment ID alone cannot
authorize a delivery. Events use compare-and-set claiming and retain their
delivery status/attempt count. The receiver should deduplicate because a
network timeout can happen after it accepts a message.

### Reschedule self-service links (issue #166)

The queued `appointment.rescheduled` payload never contains the
self-service credential — not even as a hash. The link is built and injected
only inside `deliverChangeEvents`, at delivery time:

- The delivering request must present the appointment's live link token or a
  live session token (or be the same authenticated staff user); a booking
  reference alone still cannot authorize delivery.
- A link-token-driven delivery reuses the token in hand without rotating it.
- A session- or staff-driven delivery rotates the credential first: the
  appointment's link-token rows are deleted and one fresh hash-only row is
  minted, so the delivered event carries a URL that still works after the
  change. The newly minted token lives only in the delivered JSON; if the
  rescheduled event cannot be delivered at all, the fresh token row is
  dropped so no dead link is left behind.
- A visit that is no longer confirmed is delivered without any
  `self_service` section, and no token is rotated.
- A confirmed visit whose link cannot be built (for example a token minting
  conflict) is held back rather than delivered without a working link. A
  persistent failure keeps the event queued until its delivery attempts are
  exhausted (it is then never delivered at all) — deliberate: a schedule
  update the patient cannot act on is worse than none.
- A failed rotate is undone: the live token hash captured before the delete
  is restored, so a backend error never leaves the patient without their
  working link.
- `self_service.reschedule_until` / `cancel_until` mirror the creation
  event: rescheduling until visit start, cancelling until 3 hours before
  visit start (Africa/Cairo).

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

Verify once with a controlled test booking (never a real patient), then rely
on the on-page confirmation as the source of truth. After applying the new
migration and deploying this function, test one booking, one reschedule, and
one cancellation with a controlled test appointment. The n8n workflow should
branch on `event` and send the matching approved WhatsApp template.
