# Pure Smile

Pure Smile is a bilingual dental-clinic website and appointment system.
Patients can browse services, see real availability, book immediately, and
manage an appointment through a secure patient credential. Reception staff
manage patient records and appointments; administrators also manage clinic,
doctor, service, and schedule settings.

- Website: <https://pure-smile-clinic-egypt.vercel.app>
- Production API: <https://pure-smile-clinic-egypt.vercel.app/api>
- API contract: [`docs/api/openapi.yaml`](docs/api/openapi.yaml)
- Runnable requests: [`docs/api/curl-examples.md`](docs/api/curl-examples.md)
- Domain decisions: [`CONTEXT.md`](CONTEXT.md) and [`docs/adr/`](docs/adr/)

## API overview

Every public API request uses the Vercel API gateway. It forwards the `/api/v1`
route group to the matching Supabase Edge Function while preserving the method,
path, query, body, and headers.

| Area | Routes | Access |
| --- | --- | --- |
| Public discovery | `GET /v1/clinic`, `/v1/services`, `/v1/doctors`, `/v1/doctors/{slug}`, `/v1/faqs`, `/v1/availability` | Supabase anon key |
| Patient booking | `POST /v1/appointments/booking` | Supabase anon key; server validates availability and price |
| Patient self-service | `POST /v1/appointments/lookup`, `/cancel`, `/reschedule` | Secure link token or short-lived verification session; Booking ID alone is not authorization |
| Patient recovery | `POST /v1/appointments/verification/request`, `/confirm` | Supabase anon key; code is delivered through the clinic webhook |
| Reception patient records | `GET/POST /v1/staff/patients`, `GET/PATCH /v1/staff/patients/{patientId}` | Active staff Supabase access token |
| Reception appointments | `GET/POST /v1/staff/appointments`, `POST /v1/staff/appointments/{appointmentId}/reschedule`, `/cancel`, `PATCH /v1/staff/appointments/{appointmentId}/status` | Active staff Supabase access token |
| Administrator | `GET/PATCH /v1/admin/clinic-settings`; doctor and service `GET/POST/PATCH`; doctor-service `GET/POST/PATCH/DELETE`; weekly-hours and date-exception `GET/POST/PUT/DELETE` | Admin access token plus the server-side `x-admin-audience` credential |
| n8n notification worker | `POST /v1/notification-delivery` with `op: claim` or `op: report` | `N8N_DELIVERY_TOKEN` bearer only |

Read the OpenAPI contract for exact request schemas, status codes, response
examples, and all operations. The curl guide includes gateway-ready commands
and a server-side agent authentication guide.

## Patient booking and secure session lifecycle

Booking is confirmed only after the server atomically rechecks the chosen
doctor, services, schedule, price quote, and overlapping appointments. A
confirmed booking receives a readable Booking ID, but that ID never grants
access to private appointment data or changes.

The confirmation webhook carries a one-use patient link. If the patient loses
it, they can request a code sent to the phone on the booking. Confirming that
code returns a session token scoped to that appointment. The token remains
valid for 15 minutes after the most recent successful lookup or reschedule;
failed attempts do not extend it. Cancellation ends the session immediately.
The patient can reschedule until the visit starts and cancel more than three
hours before the visit.

## Supabase Edge Functions

| Function | Responsibility |
| --- | --- |
| `public-clinic-api` | Public clinic, doctor, service, FAQ, availability, booking, and secure patient self-service routes |
| `staff-agent-api` | Authenticates active staff and brokers private ElevenLabs copilot session tokens |
| `staff-patient-api` | Receptionist and administrator patient search and profile operations |
| `staff-appointment-api` | Staff appointment roster and create/update/cancel/status operations |
| `admin-clinic-api` | Admin-only clinic settings, doctors, services, doctor-service pricing, weekly hours, and exceptions |
| `appointment-webhook` | Sends booking lifecycle and phone-verification events to the clinic-owned webhook |
| `chat-webhook` | Forwards text, image, and voice messages to the clinic's chat webhook; returns text/JSON replies or binary audio, image, and video for the site widget |
| `notification-delivery` | Authenticated `claim` and `report` boundary for the clinic's n8n reminder/feedback worker; it does not send WhatsApp messages itself |

Function-specific operator notes live under `supabase/functions/<name>/` where
available; the OpenAPI and curl documents are the authoritative HTTP contract.
Secrets belong in Supabase Function Secrets, never in frontend code or Git.

## Chat webhook replies

The website calls `chat-webhook` with a JSON request. Text or JSON provider
replies continue to appear as chat text. When the provider responds with an
`audio/*`, `image/*`, or `video/*` content type, the Edge Function validates the
MIME type and returns the binary bytes with that same `Content-Type`. The widget
uses the response header to render an audio player, image, or video player. In
n8n, configure each `Respond to Webhook` node to return binary data with the
correct MIME type. Media replies are capped at 10 MB; SVG replies are rejected,
and the browser revokes temporary object URLs when the widget is unmounted. No
media is played automatically, so browsers can apply their normal playback
policies.

The provider endpoint and optional authentication header are configured only
as Supabase secrets: `CHAT_WEBHOOK_URL`, `CHAT_WEBHOOK_HEADER_NAME`, and
`CHAT_WEBHOOK_HEADER_VALUE`. The clinic owns the webhook response format and
any automation behind it.

## Notifications and webhooks

`appointment-webhook` sends `appointment.created`, `appointment.rescheduled`,
`appointment.cancelled`, and `verification.requested` events to the endpoint
configured with `APPOINTMENT_WEBHOOK_URL`. The clinic supplies and owns that
endpoint and its messaging workflow.

For scheduled reminder and feedback delivery, n8n polls
`notification-delivery` with `N8N_DELIVERY_TOKEN`. Supabase controls
eligibility and retries; n8n sends the message through the clinic's provider
and reports the result. See
[`docs/n8n/whatsapp-delivery-setup.md`](docs/n8n/whatsapp-delivery-setup.md).

## Local development

Requirements: Node.js 22+, npm, and (for Supabase integration work) Docker and
the Supabase CLI.

```sh
npm install
npm run dev
```

Set these Vite environment variables in an untracked `.env.local` to connect
the browser to Supabase:

```dotenv
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<publishable-or-legacy-anon-key>
```

The anon/publishable key is intended for public clients. Never put a Supabase
secret/service-role key, `ADMIN_API_AUDIENCE`, webhook credential, or
`N8N_DELIVERY_TOKEN` in a `VITE_*` variable.

Useful checks:

```sh
npm run typecheck
npm run lint
npm run api:lint
npm run test:api-contract
npm run test:unit
npm run test:integration
npm run build
```

Integration tests require an isolated Supabase test project or local stack;
never point test setup at the clinic's production database.

## Database and deployment

Migrations live in `supabase/migrations/`. Review the pending migration list
and target project before applying changes:

```sh
npx supabase migration list --project-ref <project-ref>
npx supabase db push --dry-run --project-ref <project-ref>
npx supabase db push --project-ref <project-ref>
```

Deploy one changed function at a time from the intended commit:

```sh
npx supabase functions deploy <function-name> --project-ref <project-ref>
```

The Vercel project deploys the web client and `/api/v1` rewrite configuration.
After merging an API gateway change, deploy the site before testing its
canonical URL. After a database migration, verify the hosted migration ledger
and the affected flow.
