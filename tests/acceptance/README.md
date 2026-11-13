# Milo Agent staging acceptance harness (spec #137, ticket #140)

Drives conversations through the **staging** copy of the Milo Agent Chat
Trigger and records sanitized, correlated evidence per case.

## Run

```bash
export STAGING_CHAT_WEBHOOK_URL="https://<instance>.app.n8n.cloud/webhook/<staging-chat-webhook-id>"
node tests/acceptance/run.mjs            # full registry
node tests/acceptance/run.mjs --only faq-known-grounding,reply-language-english
```

Optional correlation (Agent execution ID + tool order + MCP/API trace):

```bash
export N8N_API_URL="https://<instance>.app.n8n.cloud"
export N8N_API_KEY="<n8n api key>"
export STAGING_AGENT_WORKFLOW_ID="<staging agent workflow id>"
```

Delivery/OTP cases require operator secrets (`TEST_RECIPIENT_PHONE`,
staging WhatsApp webhook URL + secret). Without them those cases are reported
**BLOCKED** — skipped is never reported as pass.

## What every case records

- `caseId`, Cairo timestamp, environment, `sessionId`, exact Agent reply
- chat turn log (status, latency)
- correlated Agent execution IDs and a redacted execution trace (tool order,
  HTTP status / machine codes, sub-node errors) when the n8n API is configured
- pass/fail reason with expected vs. actual

## Privacy

Raw OTPs, tokens, authorization headers, and full patient phone numbers are
redacted from all captured logs and evidence (`harness.mjs#redactDeep`).
Evidence lives in `tests/acceptance/evidence/<runId>/`, which is gitignored —
never commit evidence, secrets, or phone numbers.

## Isolation / reproducibility

Runs are isolated by `runId`; every independent case gets its own
`sessionId` (`<caseId>-<runId>`), so running the suite twice never corrupts
prior evidence. Grounding assertions compare against the run's live catalog
snapshot, never hard-coded clinic facts.
