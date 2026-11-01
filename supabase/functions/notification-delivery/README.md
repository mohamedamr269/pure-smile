# Notification delivery function

The server-side boundary between the delivery worker (n8n, issue #35) and the
appointment notification tracking seam (issue #34). The worker polls this
function to claim due WhatsApp reminders/feedback requests and to report each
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
visit is never handed out as a reminder and a feedback request is never
handed out before the visit is completed; ineligible rows are reported back
as failed so their lease is released.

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

Apply `supabase/migrations/20261101000000_appointment_notification_provider_message_id.sql`
first so the provider-id stamp exists. The claim/report RPCs themselves are
the merged issue #34 migration and are unchanged.

The function never sends WhatsApp messages, never builds SQL from message or
provider content, and treats everything n8n sends as validated data.
