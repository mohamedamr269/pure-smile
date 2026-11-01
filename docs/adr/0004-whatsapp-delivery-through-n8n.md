# Deliver Appointment WhatsApp Notifications through n8n

**Status: accepted**

The clinic owes each appointment exactly one WhatsApp reminder (2 hours
before the visit) and one WhatsApp feedback request (after completion),
tracked structurally in `appointment_notifications` (ADR for issue #34
decisions live in `CONTEXT.md`; this ADR records the delivery architecture).
The delivery worker is n8n, chosen by the clinic so message content,
schedule cadence, and provider accounts are operationally editable without a
code deployment.

## The privilege boundary (decided)

1. **n8n holds no Supabase service-role key and no table access.** The
   tracking rows and the atomic claim/report worker RPCs are
   service-role-only; n8n cannot call them directly without receiving
   server-wide credentials, which is unacceptable.
2. **n8n talks to exactly one Edge Function** (`notification-delivery`), the
   narrow authenticated server boundary. It authenticates the worker with
   one dedicated shared token (`N8N_DELIVERY_TOKEN`) and exposes exactly two
   operations — `claim` and `report` — which it forwards to the
   service-role RPCs. Supabase's platform-managed service credentials never
   leave the function.
3. **The boundary returns only send-required fields** (notification id,
   appointment id, message type, recipient phone, patient name, visit
   start). E-mail, tracking bookkeeping, and clinical data are stripped
   before the answer is serialized.
4. **Eligibility is re-checked at the boundary.** The claim RPC already
   gates deliverability (reminder ⇔ active visit; feedback ⇔ completed
   visit); the boundary re-reads the claimed batch's current appointment
   statuses and drops any row that lost eligibility between the atomic
   claim and the answer, reporting the drop back so the lease is released.
   A cancelled appointment is therefore never handed out as a reminder and
   a feedback request is never handed out before completion.
5. **Diagnostics stay business-safe.** Failure reports accept only the
   reason codes the `report_appointment_notification` RPC persists; raw
   provider error text, patient contacts, and message bodies are never
   accepted at the boundary and never stored as diagnostics.
6. **Provider message ids are recorded where available.** A nullable
   `provider_message_id` column (bounded shape, `sent` rows only) plus a
   service-role stamping RPC store the id n8n captured from a successful
   WhatsApp send. The stamp is supplementary and non-atomic by design: the
   report's `sent_at` stays the authoritative delivery evidence, and a
   failed stamp must never turn a delivered message into a retry.
7. **Provider credentials and approved templates live only on the operator
   side.** The WhatsApp Business Cloud access token / phone number ID are
   n8n credential-store inputs the operator supplies; no repository file,
   secret, or database row carries them. Scheduled sends use **pre-approved
   WhatsApp templates**: the reminder and feedback template names and
   language codes are operator-supplied placeholders in the workflow that
   fail fast until configured — the flow never invents template names, IDs,
   or credentials.
8. **The database owns retry semantics.** Attempt counting, the stepped
   retry backoff, the attempt budget, and the 10-minute crashed-worker
   lease all live in the issue #34 RPCs; the workflow cannot widen them.
   n8n retries only network-level calls (boundary calls), never a
   non-idempotent provider send.

## Consequences

- The importable workflow (`supabase/n8n/appointment-whatsapp-delivery.workflow.json`)
  ships inactive with placeholder configuration and no secrets; activation,
  credential binding, and the n8n instance itself are operator-supplied.
- Scheduled sends are template-only WhatsApp messages; while the operator's
  approved template names/language codes are not configured, the workflow
  fails fast before any provider call and never sends.
- The workflow's failure mapping reduces provider errors to one of the
  allowlisted reason codes before anything leaves n8n.
- A patient contact's phone number and the visit time are the only personal
  data crossing the boundary; n8n's own execution history retention is an
  operator decision.
- Testing never sends messages: the boundary is unit-tested with injected
  fakes on Node 22, the workflow definition is validated structurally, and
  the database seam is covered by the isolated local Supabase stack.
