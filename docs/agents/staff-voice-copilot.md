# Staff voice copilot setup

The staff panel uses a private ElevenLabs Conversational AI agent through the
official `@elevenlabs/client` SDK. The browser asks the `staff-agent-api` Edge
Function for a short-lived WebRTC conversation token. That function verifies
the Supabase access token, reads the signed-in user's own active
`staff_members` row, and only then requests a token from ElevenLabs. It sends
the server-derived staff UUID to ElevenLabs as `participant_name` for audit
correlation. The browser never receives the ElevenLabs API key, a service-role
key, or `ADMIN_API_AUDIENCE`.

## Edge Function secrets

Set these secrets in the linked Supabase project (and the local Edge Runtime
when testing):

```text
ELEVENLABS_API_KEY=<server-side ElevenLabs API key>
ELEVENLABS_STAFF_AGENT_ID=<private staff copilot agent_... id>
```

The function also uses the project's existing `SUPABASE_URL` and
`SUPABASE_ANON_KEY` Edge Runtime variables. Do not add the ElevenLabs key or
agent ID to `VITE_*` variables, frontend config, prompts, or source control.

## Required ElevenLabs client tool

Add a **Client** tool to the private agent. The tool name and parameter name
are case-sensitive:

| Setting | Value |
| --- | --- |
| Name | `search_patient_records` |
| Description | Search clinic patient records for scheduling and contact details. Ask for a name, phone, email, or Patient ID. Use only the returned matches and ask staff to select the right record when multiple matches appear. Never invent or merge records. |
| Parameter | `query` |
| Type | String, required |
| Description | At least 2 characters; a patient name, phone number, email, or Patient ID. |
| Wait for response | Enabled |

Add a second **Client** tool to prepare contact-profile drafts. The assistant
must never send a create/update request itself; saving happens only when staff
press the in-page confirmation button:

| Setting | Value |
| --- | --- |
| Name | `prepare_patient_record_draft` |
| Description | Prepare an editable patient profile draft only. Use action `create` for a new profile or `update` for the patient explicitly selected in the panel. Ask for missing name and phone; email is optional. Never claim the draft is saved. If matching contacts appear, stop and ask staff to select an existing record or correct the details. Do not create or merge duplicates. |
| Parameters | `action` (required string: `create` or `update`), `patient_id` (required for update; copy from the explicitly selected search result), `full_name` (string), `phone` (string), `email` (string or null) |
| Wait for response | Enabled |

The browser sends searches to the authenticated `staff-patient-api`; the
database rechecks `is_staff()` on each call. Only `id`, `patient_code`,
`full_name`, `phone`, and `email` reach the copilot. Contact-match checks use
the read-only `contact-matches` route and compare normalized phone and email.
Both tools prepare or read data only. The confirmation button sends the actual
create/update request through `staff-patient-api`, where the database checks
the staff role, target record, current contact duplicates, and validation
again. Duplicate matches block saving; the app never auto-merges records.
Successful profile writes append an actor-attributed `patient_profile_audit`
row containing the action and changed field names, without copying contact
values into the audit log.

## Waitlist tools (issue #184)

Reception staff can also ask the copilot to work the waitlist. Add these
**Client** tools; the names and parameters are case-sensitive:

| Setting | Value |
| --- | --- |
| Name | `search_waitlist_entries` |
| Description | Search the staff waitlist for scheduling/contact fields. Use query for a patient name, phone, or Patient ID; optionally filter by status, doctor, or service. Use the returned entries only, and ask staff to select an entry before proposing any change. |
| Parameters | `query` (string), `status` (string: `waiting`/`offered`/`booked`/`withdrawn`/`expired`), `doctor` (string), `service` (string) — all optional |
| Wait for response | Enabled |

| Setting | Value |
| --- | --- |
| Name | `prepare_waitlist_draft` |
| Description | Prepare an editable waitlist draft only — never send a write yourself. For `create`, the staff member must first select a patient from `search_patient_records` results, then supply doctor and services; preferred dates/time and notes are optional. For `update`, the staff member must select a waitlist entry from `search_waitlist_entries`; the only permitted changes are offering a real available slot (from the doctor's published schedule) or withdrawing the request. Never claim the draft is saved. |
| Parameters | `action` (required string: `create` or `update`), `patient_id` (required for create; copy from the selected search result), `request_id` (required for update; copy from the selected waitlist entry), `doctor` (string), `services` (string array), `preferred_date_start`/`preferred_date_end` (YYYY-MM-DD strings), `preferred_time_of_day` (`any`/`morning`/`afternoon`/`evening`), `notes` (string, <=1000 chars), `status` (`offered` or `withdrawn`), `offered_slot` (ISO timestamp, required when offering) |
| Wait for response | Enabled |

Waitlist reads and writes go through the existing `staff_list_waitlist_requests`,
`staff_create_waitlist_request`, and `staff_update_waitlist_status` RPCs, which
gate every call on `is_staff()` and stamp actor attribution (`created_by`,
`offered_by`, contact-log `staff_id`). The in-panel confirmation button sends
the actual create or status change; discarding a draft leaves stored data
unchanged. Offers must match a currently available slot for the doctor's
published schedule and the entry's stated preferences, or the server refuses
the write.

## Feedback and reception summary tools (issue #184)

| Setting | Value |
| --- | --- |
| Name | `summarize_feedback_dashboard` |
| Description | Summarize aggregate patient-feedback metrics for a date window. Use for questions like "how is feedback this week?" or "any negative feedback awaiting a reply?". Read-only; never invents numbers. Direct staff to the feedback tab for the recent-negative list with patient details. |
| Parameters | `date_from`, `date_to` (YYYY-MM-DD strings, optional), `service`, `doctor` (optional slugs) |
| Wait for response | Enabled |

| Setting | Value |
| --- | --- |
| Name | `summarize_reception_dashboard` |
| Description | Summarize the receptionist operational dashboard for a date window: attendance, scheduling, doctor workload, and new/returning patient activity. Read-only aggregates; finance and administrator analytics are not available through the copilot. |
| Parameters | `date_from`, `date_to` (YYYY-MM-DD strings, optional), `service`, `doctor`, `status` (`pending`/`confirmed`/`cancelled`/`completed`; optional) |
| Wait for response | Enabled |

Both tools call the existing `feedback_dashboard` and
`reception_operational_dashboard` aggregate RPCs, which gate every call on
`is_staff()`. Their answers intentionally contain only the aggregate shapes
those dashboards already show to receptionists — no revenue, ledger, or
administrator-only KPI fields are included in the tool payload.

## Agent behavior and context

The session starts with the server-verified `staff_role` and the allowlisted
`active_staff_tab` dynamic variables. On tab changes the panel sends a short
context update naming the active tab. Treat both values as conversational
context, never as authorization: every data tool is independently checked by
the staff API and database. Do not ask the agent to expose patient clinical
records or perform writes. Profile and waitlist writes require explicit
in-page staff confirmation; the agent tools only prepare editable drafts and
cannot commit them.

The panel is shared across receptionist and administrator tabs. When secrets
are missing, the agent is unavailable, the signed-in session ends, or a tool
call is denied, the assistant reports the issue and leaves the existing staff
page workflows available.
