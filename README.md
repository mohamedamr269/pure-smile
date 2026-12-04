# Pure Smile

![Milo, the Pure Smile virtual assistant](assets/branding/milo-mascot.jpg)

**A bilingual dental-clinic platform for patient booking, clinic operations, and AI-assisted service.**

Pure Smile brings the patient website, appointment and staff APIs, Supabase data layer, and clinic-owned n8n messaging automations into one project. It supports Arabic and English, Cairo-local scheduling, secure appointment self-service, deposit review, doctor schedule management, and staff reporting.

> This repository documents and develops the application. Vercel, Supabase, n8n, WhatsApp/Evolution, Redis and ElevenLabs are separately configured services. A file in the repository does not prove that its corresponding hosted service or workflow is active.

## Product at a glance

| Area | Capabilities |
|---|---|
| Patient website | Clinic information, services, doctors, availability, booking, self-service, feedback and chat/voice |
| Appointments | Atomic slot booking, multiple services, price snapshots, secure lookup, reschedule and cancellation |
| Deposits | Per-service deposit rules, payment instructions, human review, expiry/reminders and auditable income |
| Clinic operations | Reception roster, patient contact records, waitlist and staff appointment tools |
| Administration | Doctors, catalog, pricing, clinic settings, schedules, exceptions and impact review |
| Reporting | Reception dashboard, feedback analytics, admin KPIs and finance/appointment analytics |
| AI and messaging | Milo patient agent, staff copilot, channel workflows and WhatsApp delivery through n8n |

## Documentation

- [Complete project and feature overview](docs/PROJECT_OVERVIEW.md)
- [Arabic project plan](docs/PROJECT_PLAN_AR.md)
- [DEPI documentation and remaining deliverables (Arabic)](docs/DEPI-PROJECT-DOCUMENTATION-AR.md)
- [System diagrams (Use Case, ERD, DFD, UML, architecture, deployment)](docs/diagrams/README.md)
- [User manual (Arabic)](docs/USER-MANUAL-AR.md)
- [Project success KPIs](docs/PROJECT-KPIS.md)
- [Coding standards](docs/CODING-STANDARDS.md)
- [Bug and quality log](docs/BUG-AND-QUALITY-LOG.md)
- [Database schema and data dictionary](docs/database/SCHEMA.md)
- [n8n workflow catalog and handling guide](docs/n8n/WORKFLOW_CATALOG.md)
- [Sanitized n8n workflow templates](workflows/n8n/README.md)
- [OpenAPI contract](docs/api/openapi.yaml)
- [API curl examples](docs/api/curl-examples.md)
- [Product context and business rules](CONTEXT.md)
- [Glossary](GLOSSARY.md)
- [Architecture decisions](docs/adr/)
- [Milo acceptance scenarios](docs/testing/milo-agent-acceptance-plan.md)

## Project submission

The DEPI project materials are collected in [`docs/DEPI-Submission/`](docs/DEPI-Submission/README.md).

[![Pure Smile project infographic](docs/DEPI-Submission/assets/pure-smile-infographic.webp)](docs/DEPI-Submission/Pure-Smile-Infographic.pdf)

- [Infographic PDF](docs/DEPI-Submission/Pure-Smile-Infographic.pdf)
- [Project proposal (Word)](docs/DEPI-Submission/Pure-Smile-Project-Proposal.docx)
- [Graduation presentation (PDF)](docs/DEPI-Submission/Pure-Smile-Graduation-Project.pdf)
- [Pure Smile Complete Submission (combined PDF)](docs/DEPI-Submission/Complete-Package/Pure-Smile-Complete-Submission.pdf)
  - [Complete submission package (combined PDF and separate files)](docs/DEPI-Submission/Complete-Package/README.md)
- [Watch the project overview video](https://notebooklm.link.google/S6SpjpThOTkY) (NotebookLM)
## Main user journeys

### Patient booking

1. Browse doctors and services from the active catalog.
2. Choose a doctor, one or more services that doctor offers, and an available slot.
3. Review the current price and any deposit before confirming the request.
4. The backend revalidates availability and price atomically, records the appointment and returns a booking reference.
5. Use the secure appointment link or phone-verification recovery for protected appointment actions.

The booking reference is for identification; it is never a self-service credential. A configured deposit can leave the appointment pending until a human reviews payment. No card payment gateway is part of this project.

### Staff and administration

Receptionists work from the staff panel to search appointments and patient contact records, update appointment workflows, manage the waitlist and review feedback. Administrators also maintain clinic settings, doctors, services, doctor eligibility, pricing, deposits, weekly hours, dated exceptions, analytics and finance records. Role checks happen on the server; administrator changes are audited.

### Patient communications

Website chat/voice and messaging channels route through the clinic's automation layer. n8n coordinates channel-specific input, Milo, tool calls, human handover, payment review and message delivery. Appointment and notification state remains server-authoritative; n8n credentials and provider credentials are configured outside the frontend.

## Architecture

```mermaid
flowchart LR
  P[Patients and staff] --> WEB[React + TypeScript website]
  WEB --> V[Vercel website and API gateway]
  V --> E[Supabase Edge Functions]
  E --> DB[(Supabase Postgres, RLS and RPCs)]
  E -->|signed voice session| EL[ElevenLabs]
  E -->|server-to-server events / notification claims| N[n8n workflows]
  N --> WA[WhatsApp provider]
  N --> AI[AI models and MCP tools]
  N <--> R[(Redis conversation and deduplication state)]
```

### Technology

- **Frontend:** React 18, TypeScript, Vite, React Router, Tailwind CSS and Supabase JS.
- **API and persistence:** Vercel API gateway, Supabase Edge Functions, PostgreSQL, RLS and narrowly scoped RPCs.
- **Automation:** n8n workflow exports are kept in `Pure Smile N8N Workflows/` as operational artifacts; see their catalog before importing.
- **AI and channels:** ElevenLabs conversational voice, n8n MCP tool servers, WhatsApp/Evolution API, Instagram, Messenger and website chat. Redis supports workflow-level session and duplicate handling where configured.

## Local development

### Requirements

- Node.js 22 or a compatible current LTS release
- npm
- Supabase CLI and Docker for local database/function work

```bash
npm install
npm run dev
```

Create an untracked `.env.local` for browser-side configuration:

```dotenv
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<publishable-or-anon-key>
```

Only public client credentials belong in `VITE_*` variables. Never put service-role keys, admin audience credentials, webhook secrets, delivery tokens or provider API keys in the browser bundle.

## Quality checks

```bash
npm run typecheck
npm run lint
npm run api:lint
npm run test:api-contract
npm run test:unit
npm run test:integration
npm run build
```

Integration tests require an isolated local or test Supabase project. Do not point test setup at the clinic production database. See [test guidance](tests/acceptance/README.md) and [Milo acceptance plan](docs/testing/milo-agent-acceptance-plan.md).

## Supabase and deployment

Database migrations are in `supabase/migrations/`; Edge Function code is in `supabase/functions/`. The frontend and API gateway are deployed through Vercel. Database migrations, Edge Function deployment, Vercel deployment, secrets, n8n activation and ElevenLabs configuration are separate release steps.

Review the target and migration state before applying changes:

```bash
npx supabase migration list --project-ref <project-ref>
npx supabase db push --dry-run --project-ref <project-ref>
```

Deploy only from the reviewed commit and to the intended project. Function-specific notes are alongside each function; exact HTTP behavior is defined in the [OpenAPI contract](docs/api/openapi.yaml).

## Workflow exports and safe sharing

The n8n JSON exports can contain operational identifiers such as webhook paths, group IDs and workflow metadata even when credential values are stored separately. Treat them as sensitive configuration. Before committing or sharing exports, inspect and replace live identifiers with placeholders, confirm no secrets or patient data are included, and document the values that must be reconfigured after import. Do not publish an unreviewed production export.

The [workflow catalog](docs/n8n/WORKFLOW_CATALOG.md) describes the exported workflows and distinguishes repository snapshots from live n8n status.

## Repository layout

```text
src/                         Website and staff-panel source
docs/api/                    OpenAPI contract and request examples
docs/adr/                    Architecture decision records
docs/agents/                 Agent and contributor guidance
docs/n8n/                    Automation setup and workflow catalog
docs/testing/                Acceptance plans and test guidance
supabase/functions/          Edge Function source and operator notes
supabase/migrations/         Database schema and RPC history
tests/                       Unit, integration and acceptance checks
Pure Smile N8N Workflows/    n8n workflow export artifacts
```

## Project links

- Website: [pure-smile-clinic-egypt.vercel.app](https://pure-smile-clinic-egypt.vercel.app)
- API base: [pure-smile-clinic-egypt.vercel.app/api](https://pure-smile-clinic-egypt.vercel.app/api)
## Project overview video

[![Watch the Pure Smile project overview video](docs/DEPI-Submission/assets/project-video-preview.jpg)](https://notebooklm.link.google/S6SpjpThOTkY)

[▶ Watch the project overview video on NotebookLM](https://notebooklm.link.google/S6SpjpThOTkY)





