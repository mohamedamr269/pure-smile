# WhatsApp delivery through n8n (issue #35)

The clinic delivers exactly one WhatsApp reminder and one WhatsApp feedback
request per appointment. n8n is the delivery worker; Supabase owns the
eligibility truth. This document is the operator-facing installation guide.

Everything marked **operator-supplied** below is an external input the agent
must never invent, set, or commit: n8n instances, generated tokens, and
WhatsApp provider credentials.

## Architecture

```
n8n (schedule + send)            Supabase (authority)
┌───────────────────────┐        ┌────────────────────────────────────┐
│ Schedule trigger      │        │ appointment_notifications rows     │
│   │ POST claim        │  only  │ claim_appointment_notifications    │
│   ▼                   │  ────► │   (service-role RPC — NOT n8n)     │
│ HTTP: WhatsApp send   │  token │                                    │
│   │ provider response │        │ notification-delivery Edge Function│
│   ▼                   │        │  (holds service credentials        │
│ HTTP: report outcome  │  ────► │   internally; exposes claim/report)│
└───────────────────────┘  token └────────────────────────────────────┘
```

- n8n holds **one** secret: the delivery worker token (`N8N_DELIVERY_TOKEN`).
  It holds **no** Supabase key and has **no** table access.
- Eligibility is enforced server-side inside the claim RPC and re-checked at
  the boundary: cancelled appointments are never sent reminders, and feedback
  requests are never sent before the visit is completed.
- Provider credentials live only in n8n's credential store. Supabase never
  sees them and the boundary never sends a message.

## Step 1 — Database migration (operator)

Deploy issue #34's migrations (already merged) and, before activating the
workflow, the issue #35 migration:

- `supabase/migrations/20261031110000_appointment_notification_tracking.sql`
- `supabase/migrations/20261101000000_appointment_notification_provider_message_id.sql`
  (additive: nullable `provider_message_id` + a service-role stamp RPC)

Never apply the claimed/report RPCs to anything other than the project that
hosts the clinic data; there is no product data in n8n.

## Step 2 — Deploy the boundary Edge Function (operator)

```sh
supabase functions deploy notification-delivery
openssl rand -hex 32            # generate the worker token
supabase secrets set N8N_DELIVERY_TOKEN=<generated-token>
```

### Gateway JWT validation must be disabled for this function only

Supabase's edge gateway validates Supabase JWTs on function requests by
default. The n8n worker presents `Authorization: Bearer <N8N_DELIVERY_TOKEN>`
— a shared secret, not a JWT — so with the default in place the gateway
rejects the request before the handler's own authentication can run. In the
project's `supabase/config.toml` add exactly this per-function section:

```toml
[functions.notification-delivery]
verify_jwt = false
```

This disables **only the gateway's JWT check for this one function** — it does
not make the endpoint public and it must not be applied to any other function.
The handler itself remains the authentication layer: it compares the bearer
against `N8N_DELIVERY_TOKEN` in constant time and answers `401 unauthorized`
for a missing or wrong token. Without this setting the deployment fails every
worker request with a gateway JWT error before the token check is ever
reached.

Use the stable production gateway URL from n8n:
`https://pure-smile-clinic-egypt.vercel.app/api/v1/notification-delivery`.
Vercel forwards the POST body and `Authorization` header to the Supabase Edge
Function. The upstream Supabase URL remains an internal destination; keep the
generated token for Step 4 as the value n8n authenticates with.
Details of the two operations: `supabase/functions/notification-delivery/README.md`.

## Step 3 — n8n instance (operator-supplied)

Any self-hosted or cloud n8n instance, version ≥ 1.0, runs this workflow. The
instance is operator-provisioned; this repository ships only the importable
definition:

- `supabase/n8n/appointment-whatsapp-delivery.workflow.json`

The definition imports **inactive** (`"active": false`) and contains **no
secrets** — only credential references the operator binds in Step 4.

It also imports with production success and error execution-data saving turned
off and execution-progress saving disabled. WhatsApp request/response items
contain patient contact data and provider errors; retaining those payloads in
n8n's execution history is unnecessary because the database keeps the
delivery status and safe reason code. Verify these three settings remain
disabled after import. Completed runs will not retain inspectable node data.
Use test patients for manual runs; do not run this workflow manually with
real-patient appointments.

## Step 4 — Credentials and approved templates inside n8n (operator-supplied)

### 4a. Approved WhatsApp templates (prerequisite for scheduled sends)

Scheduling medicine reminders and feedback requests means contacting
patients outside a 24-hour service window: WhatsApp Business Cloud requires
**pre-approved message templates** for those sends. Create and get approval
for both templates in the Meta WhatsApp Business Manager — these are
operator-supplied inputs; the workflow never invents template names, IDs, or
credentials:

1. A reminder template (e.g. with a `{{1}}` body placeholder for the visit
   time).
2. A feedback-request template (body placeholders optional).

Note their **names exactly as approved** and their **language codes**
(e.g. `ar`, `en`). Edit the fail-fast placeholders at the top of the
**Compose WhatsApp message** node as part of Step 5:

- `PASTE-REMINDER-TEMPLATE-NAME` / `PASTE-REMINDER-LANGUAGE-CODE`
- `PASTE-FEEDBACK-TEMPLATE-NAME` / `PASTE-FEEDBACK-LANGUAGE-CODE`

The node also builds each template's ordered body parameters (`whatsapp_body_params`):
by default the reminder template's parameter is the Cairo-local visit time;
edit both lists to match YOUR approved templates' `{{1}}, {{2}}, …`
placeholders. While any `PASTE-` placeholder remains, the run throws before
any provider call — the workflow can never send until templates are
configured.

### 4b. Credentials

Create two **Header Auth** credentials in the n8n UI (Credentials → New).
Values are never committed to the repository.

1. `Notification delivery token`
   - Header name: `Authorization`
   - Header value: `Bearer <N8N_DELIVERY_TOKEN from Step 2>`
2. `WhatsApp Cloud API token`
   - Header name: `Authorization`
   - Header value: `Bearer <WhatsApp permanent system-user access token>`

Provider credentials are WhatsApp Business Cloud operator-supplied inputs
(access token + phone number ID, provisioned in the Meta developer portal).
n8n's own credential store is the only place they exist.

## Step 5 — Import and configure the workflow

1. n8n UI → Workflows → Import from File → select
   `supabase/n8n/appointment-whatsapp-delivery.workflow.json`.
2. In node **Claim due notifications**, replace the URL with the deployed
   function URL (Step 2) and bind the `Notification delivery token`
   credential.
3. In node **Send WhatsApp message**, replace
   `PASTE-WHATSAPP-PHONE-NUMBER-ID` in the URL with the WhatsApp business
   phone number ID, and bind the `WhatsApp Cloud API token` credential.
4. In node **Report outcome**, replace the URL with the same function URL and
   bind the `Notification delivery token` credential.
5. In node **Compose WhatsApp message**, fill the four template
   placeholders and align `whatsapp_body_params` with the approved
   templates (Step 4a). The run fails fast until this is done.

Optional knobs (defaults are safe):

- Schedule cadence (`Every 2 minutes` node) — the claim RPC's 10-minute
  lease tolerates slower polling; 2 minutes keeps the patient-facing
  reminder timely.
- Claim `limit` (claim node body) — the RPC caps the value at 50.

## Step 6 — Activate

Toggle the workflow **Active** only after Steps 1–5 are done and a test send
against a test recipient succeeded. While inactive, nothing is claimed and
nothing is sent.

### Safe verification without real patients

Never point the workflow at real patients during setup:

1. Smoke-test the boundary alone with `curl` and the worker token —
   a claim run for an empty schedule answers `{"ok":true,"items":[]}`
   and sends nothing.
2. Activate the workflow with a test phone number booked in the schedule
   (self-service or staff-created appointment with the test contact), observe
   one live execution, then verify in the staff roster that the
   appointment's tracking rows show one `sent` reminder with a
   `provider_message_id` and a `sent_at` timestamp. Confirm the configured
   workflow settings keep execution payloads from being retained; do not use
   n8n execution history for delivery verification.
3. To stop deliveries entirely, deactivate the workflow in n8n's UI; in-flight
   unreported claims are auto-recovered by the RPC's 10-minute lease and
   nothing retries to a real patient beyond the attempt budget.

### Deposit review callbacks and schedule replacements (#222)

For `deposit_review_request`, pass the event's `deposit_payment_cycle_id`
unchanged to the `deposit-payment-review` callback along with the booking
reference, decision, and authenticated payment-staff identity. The callback
requires this UUID and rejects callbacks from an earlier payment cycle with
`409 stale_payment_cycle`; do not look up or substitute a newer cycle when
processing an old WhatsApp reply. This prevents a delayed approval from
confirming a replacement quote the staff member did not review.

When a schedule disruption pauses an unpaid deposit, the patient chooses a
replacement doctor for the same services through the secure self-service URL.
The server rechecks availability and current prices, then requires acceptance
of the replacement total and deposit before changing the appointment. The
accepted quote gets a new payment-cycle id and a fresh one-hour deadline.
Previously approved deposits remain clinic-held credit: the database applies
them to the new deposit and requests only any shortfall. Any excess remains a
manual settlement; no automatic refund or appointment move occurs.

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| `401 unauthorized` from the boundary | n8n credential value ≠ `N8N_DELIVERY_TOKEN`, or the function was redeployed with a new token. |
| `401 invalid JWT` / `payload is not valid` **from the gateway** | The `[functions.notification-delivery]` `verify_jwt = false` setting is missing from the project's `supabase/config.toml` — the gateway is rejecting the non-JWT worker token before the handler runs (Step 2). |
| `502 upstream_unavailable` | The Supabase seam failed; the workflow retries on the next tick. |
| Rows stay `sending` > 10 min | The report step is failing; check n8n executions for the report node. |
| `400 invalid_reason` | The send node mapped a provider failure to a non-allowlisted code. |
| `WhatsApp template not configured` thrown | A `PASTE-` template/language placeholder is still unfilled in the Compose node (Step 4a/5) — the run sends nothing by design. |
| Provider answers `template … does not match any` | The template name/language code in the Compose node does not match the approved template exactly. |
| No claim output | Nothing is due (normal), or the workflow is not yet scheduled. |

## Boundary contract recap

- Two operations only: `claim`, `report`. Bearer-token authenticated.
- The claim response carries only the send-required fields (notification id,
  appointment id, type, phone, patient name, visit start); no e-mail, no
  tracking bookkeeping, no clinical data.
- Failure diagnostics are always business-safe reason codes; raw provider
  errors, patient contacts, and message bodies are never stored as
  diagnostics.
- Provider message ids are recorded when the provider returns them.
- Retry/attempt limits and the lease-recovery rules live in the database RPCs
  (issue #34) — the workflow cannot widen them.

### Schedule-disruption events (#211)

The same `claim` operation can also return `appointment.schedule_disruption`
or `appointment.disruption_cleared` items. Use `delivery_id` as the stable
idempotency key before sending: claims are at-least-once and retries keep the
same id. A disruption event includes the booking reference, patient name and
phone, doctor, Cairo-local visit time, a generic patient-facing message, and a
secure self-service URL. The correction event says the original appointment
remains valid and has no self-service URL. Use `patient_message` as patient-facing
copy; never include internal exception details. Report success or
a business-safe failure with the same `notification_id` using the existing
`report` operation. The workflow itself is unchanged by the API implementation;
the operator must map these event names to message templates and deduplicate by
`delivery_id` in n8n before enabling these notices.
