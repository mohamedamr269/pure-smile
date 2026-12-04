# n8n workflow templates

This directory contains the three inactive n8n JSON templates currently published for Pure Smile. They are reference artifacts; they do not prove that a workflow is deployed or active in any n8n instance.

## Included templates

- [`Message Normalizer_ Text, Voice & Image.json`](Message%20Normalizer_%20Text,%20Voice%20%26%20Image.json) — combines incoming text and media, with optional burst buffering, audio transcription, and image description.
- [`Pure Smile _ Patient & Payment Team Dispatcher.json`](Pure%20Smile%20_%20Patient%20%26%20Payment%20Team%20Dispatcher.json) — prepares queued patient notifications or payment-review alerts and reports delivery outcomes.
- [`Pure Smile _ Payment Staff Decision Listener.json`](Pure%20Smile%20_%20Payment%20Staff%20Decision%20Listener.json) — validates payment-team decisions against pending review context and submits the result to the project API.

## Before importing

1. Import into a non-production n8n workspace and inspect every node.
2. Configure credentials through n8n's credential store. Do not commit secrets, patient data, or production webhook URLs.
3. Verify environment-specific URLs, webhook paths, Redis keys, routing values, and workflow references.
4. Check API contracts in [`../../docs/api/openapi.yaml`](../../docs/api/openapi.yaml).
5. Test with isolated records and outbound messaging disabled, then verify authorization, retries, idempotency, and delivery receipts before activation.

See the [workflow catalog](../../docs/n8n/WORKFLOW_CATALOG.md) for a summary. Confirm actual deployment and activation status in the target n8n instance.
