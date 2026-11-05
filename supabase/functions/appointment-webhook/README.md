# Supabase Edge Function: appointment-webhook

Delivers a confirmed booking as an HTTP POST ("booking event") to a
clinic-configured webhook endpoint after a patient or receptionist creates it.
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
when not configured, so a missing webhook never undoes a confirmed booking:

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

## Browser access (CORS / preflight)

The function answers `OPTIONS` preflight requests directly and returns
permissive CORS headers plus `Access-Control-Allow-Origin: *` on every
response, so `supabase.functions.invoke('appointment-webhook', ...)` works
from the browser as part of the booking flow.

## Staff appointment changes are manual notification only

Staff reschedules and cancellations made in the staff panel do **not** fire
this webhook. If the clinic changes a booking there, the employee contacts
the patient directly. A newly created receptionist booking does trigger the
same webhook event.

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
on the on-page confirmation as the source of truth.
