# n8n workflow templates

This directory contains sanitized, inactive n8n JSON templates for the Pure Smile automation system. They are reference artifacts for evaluation and self-hosted setup; they are not a live export and do not show the currently deployed workflow version or activation state.

## Included workflows

### Patient channels and agents
- `Pure Smile – WhatsApp Chat.json` — normalizes WhatsApp messages, filters duplicates, tracks handover state, routes patients to Milo, and formats replies.
- `Pure Smile – Website Chat Bot.json` — accepts website chat turns, invokes the patient agent, and returns its response.
- `Pure Smile – Instagram Chat.json` — handles Instagram webhook verification and inbound patient conversations.
- `Pure Smile – Messenger Chat.json` — handles Facebook Messenger events and patient conversations.
- `Pure Smile – Voice AI Agent.json` — synchronously passes voice transcripts to Milo and returns text for speech playback.
- `Pure Smile – Milo Customer Support Agent.json` — patient agent orchestration and conversation memory.
- `Pure Smile – Patient MCP Server.json` — exposes patient operations such as clinic information, availability, booking, verification, lookup, rescheduling and cancellation.

### Staff tools and shared message processing
- `Pure Smile – Admin Agent.json` — staff/admin assistant orchestration.
- `Pure Smile – Admin MCP Server.json` — role-gated tools for clinic settings, doctors, services, prices, schedules, exceptions and appointment search.
- `Message Normalizer_ Text, Voice & Image.json` — normalizes text and media, optionally buffers short bursts and prepares transcription/description output.
- `Pure Smile – Duplicate Message Filter.json` — Redis-backed inbound message idempotency check.
- `Pure Smile – Message Gate_ Duplicate & Rate Limit Check.json` — duplicate, cooldown and per-session rate-limit decision.

### Appointment delivery, deposits and feedback
- `Pure Smile – Appointment Event WhatsApp Notifications.json` — formats appointment and verification events for WhatsApp delivery.
- `Pure Smile _ Patient & Payment Team Dispatcher.json` — claims queued notification jobs, prepares patient or payment-team messages, and reports outcomes.
- `Pure Smile _ Payment Staff Decision Listener.json` — parses payment-team decisions and submits them to the restricted deposit-review API.
- `Pure Smile – Patient Feedback AI Analysis.json` — analyzes submitted feedback and sends the result to the callback API.

## Import and configure
1. Import into a non-production n8n workspace first. Every template is inactive.
2. Create your own n8n credentials; embedded credential IDs were removed.
3. Replace `YOUR_N8N_HOST`, `YOUR_WEBHOOK_ID`, `YOUR_WEBHOOK_PATH`, and other placeholders with your environment’s values.
4. Configure project URLs and secrets in n8n credentials/environment variables, never in workflow JSON.
5. Confirm API request/response contracts against [`../../docs/api/openapi.yaml`](../../docs/api/openapi.yaml), then test with isolated records and outbound messaging disabled.
6. Review provider receipts, retries, idempotency and handover behavior before activation.

Some numeric group/account routing values were retained by project-owner request. Review them before reusing these templates in another environment. Do not add patient records, real phone numbers, email addresses, API keys, bearer tokens, webhook URLs or credential IDs to commits.

The detailed workflow catalog is in [`../../docs/n8n/WORKFLOW_CATALOG.md`](../../docs/n8n/WORKFLOW_CATALOG.md).
