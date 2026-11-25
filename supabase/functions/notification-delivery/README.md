# Notification delivery function

The server-side boundary between the delivery worker (n8n, issue #35) and the
appointment notification tracking seam (issues #34, #211 and #221). The worker
polls this function to claim due appointment reminders, feedback requests,
schedule-disruption notices, and deposit lifecycle events, then reports each
send's outcome.

n8n never holds a Supabase service-role key and never touches the tracking
table directly. This function holds the server credentials internally and
exposes exactly two operations.

## Supabase secrets

- `N8N_DELIVERY_TOKEN` — the shared worker token. n8n presents it as
  `Authorization: Bearer <token>`. Generate it with e.g.
  `openssl rand -hex 32`. It is the ONLY credential n8n needs. It is not a
  Supabase key and grants nothing beyond these two operations.

(`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform.)

## Operations

Both are `POST` with `Authorization: Bearer <N8N_DELIVERY_TOKEN>` and a JSON
body. Any other method, token, content type, or body shape is refused.

### `POST { "op": "claim", "limit": 20 }`

Claims due notification rows through the atomic
`claim_appointment_notifications` RPC (row-locked, lease-guarded; retries and
attempt limits live in the database, not here). Before answering, the claimed
batch is re-checked against the current appointment status, so a cancelled
visit is never handed out as a reminder, a feedback request is never handed
out before the visit is completed, and a disruption event is returned only
while its appointment is still in the matching disruption cycle; ineligible
rows are reported back so their lease is released.

Response:

```json
{
  "ok": true,
  "items": [
    {
      "id": "notification UUID",
      "appointment_id": "appointment UUID",
      "type": "reminder | feedback_request",
      "appointment_phone": "+2012...",
      "patient_name": "…",
      "visit_start": "ISO instant"
    }
  ]
}
```

Only these fields are returned — no e-mail address, no tracking metadata, no
clinical data. An empty `items` array means nothing is due.

Deposit bookings use the same queue and `report` operation. They do not send an
`appointment.created` webhook while awaiting payment. The queue returns minimal
event objects with a stable `notification_id` / `delivery_id`:

- `appointment.deposit_payment_instructions` — booking reference, patient
  name/phone, deposit amount/deadline, and payment terms snapshotted at booking.
- `appointment.deposit_payment_reminder` — the same approved payment details,
  due 30 minutes after booking. It is suppressed after review, cancellation,
  expiry, or while disruption resolution is active.
- `appointment.deposit_review_requested` — booking reference, patient name and
  phone, doctor with Arabic and English names, amount, and deadline. The
  patient's phone is for payment staff review; the workflow still sends this
  event to its configured payment-review group recipient.
- `appointment.deposit_rejected` and `appointment.deposit_expired` — minimal
  patient outcome events. Delivery failures do not change payment state.
- Approval is not returned as a patient queue message. The `deposit_approved`
  row wakes the internal dispatcher, which asks `appointment-webhook` to send
  one durable `appointment.confirmed` webhook with the secure self-service URL
  for that payment cycle. The dispatcher reports the result through the same
  queue operation so retries retain one delivery identity.

Supabase Cron runs the database-owned expiry routine every minute using the
database clock. Review and expiry serialize on the appointment row; the first
valid database transition wins, and expiry wins at/after the deadline. The
notification poll can also run expiry before claiming, so an expired event can
be delivered in that same poll. Retries use the same queue UUID as
`delivery_id`; the clinic-owned n8n consumer must deduplicate it.

Schedule disruption rows have a separate minimal event shape so the existing
reminder/feedback contract remains unchanged:

```json
{
  "notification_id": "stable queue UUID",
  "delivery_id": "same stable UUID; use it as the n8n deduplication key",
  "event": "appointment.schedule_disruption",
  "booking_reference": "8-character reference",
  "patient": { "name": "…", "phone": "+2012…" },
  "doctor": { "slug": "dr-example", "name_ar": "…", "name_en": "…" },
  "visit_time_local": "2026-11-22 04:30 PM",
  "patient_message": "نعتذر، طبيبك غير متاح في موعدك الحالي. استخدم الرابط الآمن لاختيار موعد بديل.",
  "self_service_url": "https://pure-smile-clinic-egypt.vercel.app/appointment/<token>"
}
```

The correction event uses `event: "appointment.disruption_cleared"`, the same
minimal booking/patient/doctor/time fields, a generic message that the original
appointment remains valid, and no self-service URL. Both event types use a
stable `delivery_id` across retries (at-least-once); the n8n sender must
deduplicate by this id before sending. Other internal exception details,
database ids, disruption-cycle ids, token hashes, and encrypted token material
never leave this function. The self-service token is generated and encrypted
inside the server boundary, and its ciphertext is discarded after terminal
delivery.

One notice is queued per appointment/disruption cycle. Overlapping exceptions
do not create duplicates. Restoring an appointment before any send attempt
cancels it; restoration after a notice has had any claim attempt creates one
correction because delivery may have succeeded before its report failed.
Patient reschedule/cancellation resolves the cycle without a correction.
Reminder and feedback rows remain governed by their existing status gates.

### `POST { "op": "report", "notification_id": "…", "ok": true, "reason": null, "message_id": null }`

Reports one claimed row's outcome through `report_appointment_notification`
(success stamps `sent_at`; failure de-schedules the stepped retry until the
attempt budget is exhausted). `reason` (failures only) must be one of the
RPC's business-safe codes — `no_phone_on_file`, `recipient_unreachable`,
`provider_unavailable`, `provider_rejected`, `send_timeout`, `rate_limited`,
`delivery_configuration_missing`, `send_failed` (and `no_email_on_file` for
the e-mail path). Raw provider error text is never accepted and never stored.
`message_id` (successes only, when the provider returned one) is optional,
bounded to 128 chars of `[A-Za-z0-9+/=._:-]` (base64 wamid text), and stamped
onto the `sent` row through `record_appointment_notification_provider_id`.

Response echoes the RPC's notification result, with
`message_id_recorded: true|false` whenever a provider id was submitted.

## Failure semantics

- `503 backend_not_configured` — secrets missing; nothing is forwarded.
- `401 unauthorized` — wrong or missing worker token.
- `400 …` — validation (`invalid_op`, `invalid_limit`,
  `invalid_notification_id`, `invalid_ok`, `invalid_reason`,
  `invalid_message_id`, `invalid_json`).
- `502 upstream_unavailable` — the database seam failed; the workflow simply
  tries again on the next tick. Errors are never echoed (no key, no SQL).

## Deployment (operator)

```sh
supabase functions deploy notification-delivery
supabase secrets set N8N_DELIVERY_TOKEN=<generated-token>
```

The worker's bearer is a shared secret, not a Supabase JWT, so the gateway's
default JWT validation would reject every request before the handler runs. In
`supabase/config.toml`, set the per-function switch — **only** for this
function; all other functions keep the gateway JWT check:

```toml
[functions.notification-delivery]
verify_jwt = false
```

That switch disables only the gateway-side JWT validation. It does not make
this endpoint public: the handler authenticates every request itself with a
constant-time comparison of the bearer against `N8N_DELIVERY_TOKEN` and
answers `401 unauthorized` otherwise. If that handler check is ever removed
or loosened, restore `verify_jwt = true` — the gateway check is deliberately
off, not a replacement for authentication.

Apply `supabase/migrations/20261101000000_appointment_notification_provider_message_id.sql`,
`supabase/migrations/20261122220000_deposit_reminders_and_expiry.sql`, and
`supabase/migrations/20261123090000_carry_deposit_appointments_through_disruptions.sql`
so the provider-id stamp, deposit event types, and payment-cycle identity
exist. The claim/report RPCs are database-owned; this repository does not
create or modify an n8n workflow.

The function never sends WhatsApp messages, never builds SQL from message or
provider content, and treats everything n8n sends as validated data. n8n owns
message formatting and provider delivery; this change adds only the queue
event contract and does not alter workflow logic.

### Deposit payment-cycle identity (#222)

Every deposit queue item carries `deposit_payment_cycle_id`. In particular,
the `deposit_review_request` cycle id must be passed unchanged to the
`deposit-payment-review` callback. The callback rejects an older cycle with
`409 stale_payment_cycle`, so n8n must not replace the id with a newer value
when handling a delayed WhatsApp response. Claims from a paused or replaced
cycle are not eligible for delivery; only the current cycle's deposit events
can be sent.
