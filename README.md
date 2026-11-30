# Pure Smile

**A bilingual dental-clinic platform for patient booking, clinic operations, and AI-assisted communication.**

Pure Smile connects the patient-facing clinic website with appointment booking, a receptionist workspace, administrator tools, secure APIs, and n8n automations. Patients can discover services and doctors, request appointments, manage eligible bookings, and contact the clinic through configured channels. Staff keep control of sensitive changes, payment decisions, and clinic data.

> This repository contains application code and project documentation. Vercel, Supabase, n8n, WhatsApp providers, Redis, and ElevenLabs are configured separately. Source files and workflow exports do not prove that a hosted integration is active.

## Features

### Patient website and booking

- Arabic and English clinic pages for clinic information, services, doctors, FAQs, contact details, and other published content.
- Service and doctor discovery with doctor-specific service eligibility and pricing.
- Appointment availability calculated from working hours, dated exceptions, existing bookings, service duration, and buffers.
- Single- and multi-service booking, with server-side revalidation of availability and price when a booking is submitted.
- Saved price snapshots so later catalog changes do not rewrite the price attached to an existing booking.
- Booking reference plus patient-facing confirmation or deposit instructions, depending on the service configuration.
- Patient feedback submission and appointment self-service through a private link.

### Secure appointment self-service

- A booking reference is not an authentication credential.
- Patients can recover access with a one-time verification code sent to the contact number on the booking.
- Successful verification creates a short-lived session scoped to that appointment.
- Lookup, rescheduling, and cancellation are checked again by the backend against the current appointment state and policy.
- Generic verification responses avoid confirming whether a booking reference exists.

### Deposits and payment review

- Administrators configure a deposit percentage per service and clinic-wide payment instructions.
- The booking flow calculates the applicable deposit from the saved service prices and presents instructions and a deadline.
- Deposit-required bookings remain pending until an authorized person reviews the payment.
- Staff or an authorized payment workflow can approve or reject a deposit. Approval confirms the appointment and records income once; rejection or expiry cancels the unpaid booking and releases the slot.
- Reminders, expiry, duplicate-decision protection, audit history, and deposit handling during doctor schedule disruptions are supported by the application workflows.
- The platform does not process card payments or automatically verify bank transfers. Refunds and deposit differences are handled by staff.

### Reception and patient operations

- Appointment roster with date, doctor, status, and search filters.
- Patient and appointment search using supported booking, patient, contact, and email details.
- Appointment details, staff appointment actions, patient contact records, operational notes, and duplicate-contact safeguards.
- Waitlist intake and follow-up; a waitlist offer does not reserve a slot.
- Deposit review, feedback views, and reception dashboard summaries.
- Staff copilot tools for role-scoped discovery and editable drafts. Saving a draft requires in-page staff confirmation.

### Administrator operations

- Clinic profile and patient-facing payment instructions.
- Doctor and service catalog management, including service duration, buffers, deposit percentage, doctor-service eligibility, and doctor-specific price overrides.
- Weekly working hours and date-specific schedule exceptions.
- Exception impact preview before confirmation. The preview considers the complete visit duration, including service time and buffers, and is revalidated if relevant data changes before confirmation.
- Affected appointments enter a distinct rescheduling workflow rather than being silently moved or cancelled.
- Administrator-only operational analytics, KPIs, and finance summaries.
- Admin copilot support for read-only summaries and draft changes; server authorization and human confirmation remain required for writes.

### Feedback, analytics, and finance

- Feedback forms and protected submission handling.
- Configured feedback analysis can classify sentiment, satisfaction, issue categories, severity, and a concise summary for staff reporting.
- Reception and administrator dashboards provide filtered operational summaries, appointment/service/doctor views, and supported exports.
- Booked appointment value and recorded finance-ledger amounts are separate measures.
- Approved deposit income is recorded once; analytics tools report server-provided figures and do not invent totals.

### Milo and communication automation

- Milo is the patient-facing conversational assistant for clinic questions and supported appointment tasks through configured chat and voice paths.
- The staff voice copilot supports receptionist and administrator workflows with role-scoped tools and human confirmation for writes.
- n8n workflows can coordinate website chat, WhatsApp, Instagram, Messenger, voice turns, patient and admin MCP tools, human handover, reminders, feedback analysis, payment review, and provider delivery.
- Webhook events and queued notifications have different responsibilities; each event should use its assigned delivery path to avoid duplicate messages.
- Redis may support conversation context, handover, rate limiting, or deduplication. Supabase remains authoritative for clinic and appointment state.

## Architecture

```mermaid
flowchart LR
  PAT[Patients and clinic staff] --> WEB[React + TypeScript website]
  WEB --> V[Vercel hosting and API gateway]
  V --> EDGE[Supabase Edge Functions]
  EDGE --> DB[(Supabase Postgres, RLS and transactional RPCs)]
  EDGE --> VOICE[Short-lived voice session broker]
  VOICE --> EL[ElevenLabs]
  EDGE --> N8N[n8n event and notification workflows]
  N8N --> CHANNELS[Configured messaging providers]
  N8N --> AI[AI agents and MCP tools]
  N8N <--> REDIS[(Redis workflow context and deduplication)]
```

### Technology

- **Frontend:** React, TypeScript, Vite, React Router, Tailwind CSS.
- **API and database:** Vercel API gateway, Supabase Edge Functions, PostgreSQL, Row Level Security, transactional RPC functions, migrations, and audit records.
- **Automation:** n8n workflows for message routing, assistant tools, event handling, scheduled notifications, payment review, and feedback analysis.
- **AI and channels:** ElevenLabs conversational voice and configured AI models and messaging providers.
- **Workflow state:** Redis for selected short-lived conversation and deduplication tasks; it is not the source of truth for appointments or payments.

## API surface

Versioned routes are served through the project API gateway and Supabase Edge Functions. The OpenAPI document is the authoritative source for exact request and response schemas.

| API area | Responsibility |
|---|---|
| Public clinic and catalog | Published clinic information, doctors, services, FAQs, and doctor/service discovery |
| Availability and booking | Current available slots and validated appointment creation |
| Patient self-service | Secure appointment lookup, cancellation, rescheduling, and one-time verification |
| Staff patient and appointment APIs | Reception search, patient records, appointment roster, and allowed staff actions |
| Administrator clinic API | Clinic settings, doctors, services, eligibility, pricing, hours, and exceptions |
| Schedule-exception APIs | Preview and confirm affected appointments; reconcile unresolved disruptions |
| Deposit review API | Accept a restricted, attributed review decision for the active payment cycle |
| Appointment event webhook | Deliver configured appointment lifecycle and verification events to automation |
| Notification-delivery API | Let an authenticated worker claim eligible notifications and report provider outcomes |
| Feedback and analytics APIs | Accept feedback, receive protected analysis results, and serve role-appropriate summaries |

- [OpenAPI contract](docs/api/openapi.yaml)
- [Runnable API request examples](docs/api/curl-examples.md)

## Security and data boundaries

- Public APIs expose published clinic information, not private staff or patient records.
- Staff and administrator APIs check the signed-in identity and role on the server.
- Patient self-service uses a private link credential or a verified short-lived session, not the booking reference alone.
- Payment review uses a restricted integration credential and reviewer validation.
- Provider keys, service-role credentials, webhook secrets, admin-audience values, and n8n tokens belong in hosting secrets, never in source files or browser-exposed environment variables.
- Important writes revalidate authorization and current state on the server; AI prompts and workflow memory are not security boundaries.
- Patient records are operational contact records, not clinical charts. The application is not an electronic medical record for diagnoses or treatment notes.

## Local development

### Requirements

- Node.js 22 or compatible current LTS
- npm
- Supabase CLI and Docker for local database or Edge Function work

```sh
npm install
npm run dev
```

Create an untracked `.env.local` containing only browser-safe configuration:

```dotenv
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<publishable-or-anon-key>
```

Never put service-role keys, provider credentials, workflow secrets, or admin integration credentials in a `VITE_*` variable.

## Quality checks

```sh
npm run typecheck
npm run lint
npm run api:lint
npm run test:api-contract
npm run test:unit
npm run test:integration
npm run build
```

Integration tests need an isolated local or test Supabase environment. Do not point test setup at the clinic production database.

## Database and deployment

- Database migrations are in `supabase/migrations/`.
- Supabase Edge Function source is in `supabase/functions/`.
- The website and API gateway are deployed separately through Vercel.
- n8n activation, provider credentials, ElevenLabs agents, Supabase secrets, migrations, Edge Function deployment, and Vercel deployment are separate release steps.

Review the target project and migration state before applying a change. Deploy only from the reviewed commit and verify the resulting hosted flow.

## Repository structure

```text
src/                    Website, booking, and staff/admin UI
docs/api/               OpenAPI contract and API request examples
docs/adr/               Architecture decisions
docs/agents/            Agent and contributor guidance
docs/testing/           Acceptance scenarios and test guidance
supabase/functions/     Edge Function source
supabase/migrations/    Database schema and RPC history
tests/                  Unit, integration, and acceptance tests
```

## Project links

- [Website](https://pure-smile-clinic-egypt.vercel.app)
- [API base](https://pure-smile-clinic-egypt.vercel.app/api)
