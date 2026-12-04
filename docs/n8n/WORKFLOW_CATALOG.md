# Pure Smile n8n workflow catalog

This catalog covers the three workflow JSON templates currently published in [`workflows/n8n/`](../../workflows/n8n/). They are inactive reference templates, not an inventory of workflows deployed in a live n8n instance. The repository does not establish their current production status, credentials, endpoints, or provider delivery configuration.

## Published templates

| File | Purpose | Published state |
|---|---|---|
| [`Message Normalizer_ Text, Voice & Image.json`](../../workflows/n8n/Message%20Normalizer_%20Text,%20Voice%20%26%20Image.json) | Combines incoming text and media into a normalized message; includes paths for audio transcription and image description, plus optional burst buffering. | Inactive template; 28 nodes. |
| [`Pure Smile _ Patient & Payment Team Dispatcher.json`](../../workflows/n8n/Pure%20Smile%20_%20Patient%20%26%20Payment%20Team%20Dispatcher.json) | Claims pending notification events, prepares patient or payment-review messages, and reports delivery outcomes to the project API. | Inactive template; 15 nodes. |
| [`Pure Smile _ Payment Staff Decision Listener.json`](../../workflows/n8n/Pure%20Smile%20_%20Payment%20Staff%20Decision%20Listener.json) | Validates a payment-team decision against pending review context and submits it to the project API. | Inactive template; 15 nodes. |

## Import and review

1. Import into a non-production n8n workspace and inspect every node before running it.
2. Configure credentials in n8n's credential store. Keep secrets, patient data, and production webhook URLs out of workflow JSON and Git history.
3. Replace or verify environment-specific URLs, webhook paths, Redis keys, group routing, and workflow references for the target environment.
4. Confirm API request and response contracts against [`../api/openapi.yaml`](../api/openapi.yaml).
5. Test with isolated records and outbound patient/staff messaging disabled until the full flow is approved.
6. Check authorization, retries, idempotency, and provider delivery receipts before any activation.

The templates being present here does not mean they are deployed or active. Use the n8n instance and deployment records as the source of truth for operational status.
