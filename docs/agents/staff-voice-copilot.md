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
| Description | Summarize the receptionist operational dashboard for a date window: attendance, scheduling, doctor workload, and new/returning patient activity. Read-only aggregates; finance and administrator analytics are administrator-only and live in the issue #187 summary tools, not this one. |
| Parameters | `date_from`, `date_to` (YYYY-MM-DD strings, optional), `service`, `doctor`, `status` (`pending`/`confirmed`/`cancelled`/`completed`; optional) |
| Wait for response | Enabled |

Both tools call the existing `feedback_dashboard` and
`reception_operational_dashboard` aggregate RPCs, which gate every call on
`is_staff()`. Their answers intentionally contain only the aggregate shapes
those dashboards already show to receptionists — no revenue, ledger, or
administrator-only KPI fields are included in the tool payload.

## Staff appointment tools (issue #183)

Add these **Client** tools to the private staff agent. Set **Wait for response**
to enabled for each. They return staff-scoped records or prepare a draft; none
of them commits an appointment write.

| Name | Description | Parameters |
| --- | --- | --- |
| `search_staff_appointments` | Search the authenticated staff roster by partial Booking ID, Patient ID, patient name, phone, or e-mail. Use only returned rows and ask staff to select the exact booking before changing it. | `query` (required string, 2–100 characters) |
| `search_appointment_slots` | Return current appointment slots and effective quote for one selected patient, doctor, service selection, and Cairo date. For a reschedule, pass the `appointment_id` selected in the panel; the UI uses that appointment's doctor and services and excludes it from availability. Offer only returned `label` values and pass the exact matching `start` to the draft tool. | `date` (required `YYYY-MM-DD`), `doctor` (required doctor slug for create), `services` (required array of service slugs for create), `appointment_id` (optional selected booking UUID, for reschedule only) |
| `prepare_appointment_draft` | Prepare a reviewable draft only. Create requires the patient record and an exact `start` returned by the latest slot search; reschedule requires the selected `appointment_id` and a fresh slot; cancel requires a selected booking; status accepts only `confirmed` or `completed`. Never say the booking was saved. Staff must confirm or discard the draft in the page. | `action` (`create`, `reschedule`, `cancel`, or `status`), plus `patient_id`, `appointment_id`, `doctor`, `services`, `start`, or `status` as required by the selected action |

`search_staff_appointments` calls the authenticated `staff-appointment-api`
roster. `search_appointment_slots` uses the active catalog, the staff-only
`staff_available_slots` RPC, and the server quote endpoint; the UI rejects
unknown doctors/services and rechecks the exact selected slot when preparing a
draft. The draft shows the patient or Booking ID, doctor, service list, old and
new Cairo-local time, status change, and saved/quoted EGP amount before any
write. Selecting a patient or appointment in the panel is required; spoken
identifiers alone do not select a target.

On confirmation, create calls the existing staff appointment API with the
reviewed quote and a draft-scoped `Idempotency-Key`. A database RPC rechecks
staff authorization, patient, doctor, catalog quote and availability inside
the write transaction; same-key retries replay one successful visit, and a
changed quote answers `409 price_changed` without booking until staff confirms
the new amount. Reschedule, cancellation and permitted status changes use the
existing staff mutation RPCs, which revalidate the current appointment state
and business rules. Conflict results leave the draft unsaved and ask staff to
refresh availability or review the current target.

## Administrator catalog tools (issue #185)

Add these **Client** tools to the private staff agent. Set **Wait for
response** to enabled for each. They prepare drafts only; the administrator
confirms every write in the page.

| Name | Description | Parameters |
| --- | --- | --- |
| `search_admin_doctors` | Read the administrator doctor catalog. Use `query` for a slug, name, or specialty; a blank query lists the first 20. Ask the administrator to select a doctor before proposing an update. | `query` (optional string, <=100 chars) |
| `prepare_doctor_draft` | Prepare an editable doctor draft only. `create` requires `slug` (lowercase letters, numbers, dashes), `name_ar`, `name_en`, `specialty_ar`, and `specialty_en`; `update` requires the doctor selected in the panel plus at least one changed field. Years of experience is 0–80 or null; image URLs must be http(s). Never claim the draft is saved. | `action` (`create` or `update`), `slug` (required; identity), `name_ar`, `name_en`, `specialty_ar`, `specialty_en`, `bio_ar`, `bio_en`, `years_experience` (integer or null), `image_url` (http(s) or null), `is_active` (boolean) |
| `search_admin_services` | Read the administrator service catalog. The answer distinguishes `duration_minutes`/`buffer_minutes`/`price_egp` unset (null) from configured zero (e.g. a free price or no buffer). | `query` (optional string, <=100 chars) |
| `prepare_service_draft` | Prepare an editable service draft only. `create` requires `slug`, `name_ar`, and `name_en`. Duration must be 1–1440 minutes or unset; buffer 0–1440; price is a non-negative number, null (unpriced), or zero (free). Never claim the draft is saved. | `action`, `slug`, `name_ar`, `name_en`, `description_ar`, `description_en`, `duration_minutes`, `buffer_minutes`, `price_egp`, `pain_level` (`painless`/`mild`/`moderate`/null), `is_active` |
| `search_doctor_service_eligibility` | Read what services one doctor may offer, with the effective price per pair: `override` (per-doctor price), `inherited` (the service price), or `unset`. | `doctor_slug` (required slug), `query` (optional string) |
| `prepare_doctor_service_draft` | Prepare an eligibility draft only. `create` adds a doctor/service pair, optionally with an EGP override price; `update` changes the selected pair's override price, where null clears the override so the pair inherits the service price again. Zero is a configured free override, never "unset". Never claim the draft is saved. | `action` (`create` or `update`), `doctor_slug` (required), `service_slug` (required), `price_egp` (non-negative number, null, or omitted on create) |

Reads and writes go through the existing `admin_list_doctors`,
`admin_list_services`, `admin_list_doctor_services`, `admin_create_doctor`,
`admin_update_doctor`, `admin_create_service`, `admin_update_service`,
`admin_add_doctor_service`, and `admin_update_doctor_service` RPCs. Every one
of them is a SECURITY DEFINER function that rechecks
`is_clinic_administrator()` on the call and appends a
`clinic_admin_audit` row stamped with the caller's identity, so receptionist
and patient tokens are denied regardless of what the assistant requests and
attribution never depends on the browser.

## Administrator schedule tools (issue #186)

Add these **Client** tools to the private staff agent. Set **Wait for
response** to enabled for each. They prepare drafts only; the administrator
confirms every write in the page.

| Name | Description | Parameters |
| --- | --- | --- |
| `search_admin_weekly_hours` | Read one doctor's recurring weekly windows (weekday 0 = Sunday through 6 = Saturday, Cairo-local `HH:MM`). Ask the administrator to review the returned windows before proposing a change. | `doctor_slug` (required slug) |
| `prepare_weekly_hours_draft` | Prepare an editable weekly-hours draft only. `create` adds a recurring window: `weekday` 0–6, strict `HH:MM` times, `ends_at_local` after `starts_at_local`; overlaps are refused server-side (adjacency is allowed). `delete` removes one stored window and requires the searched doctor's snapshot: pass `weekly_hours_id`, or `weekday` + both times to match it. Never claim the draft is saved. | `action` (`create` or `delete`), `doctor_slug` (required on create), `weekday`, `starts_at_local`, `ends_at_local`, `weekly_hours_id` |
| `search_admin_schedule_exceptions` | Read one doctor's dated schedule exceptions (newest first, bounded list), each either a full-day `closed` entry (no window) or `hours` with an adjusted Cairo-local window and bilingual reasons. | `doctor_slug` (required slug) |
| `prepare_schedule_exception_draft` | Prepare an exception draft only. `set` upserts one Cairo-local `YYYY-MM-DD` date: `kind` `closed` (express closures AND leave this way — there is no separate leave kind; take an optional `reason_ar`/`reason_en` up to 500 characters and no time window) or `hours` (requires a valid window where `ends` is after `starts`). For set, the page first shows affected bookings (full visit interval including all service buffers), then requires a separate explicit administrator confirmation; stale previews must be reviewed and confirmed again. `delete` targets one doctor + date exactly and is not idempotent. Never claim the draft is saved before confirmation. | `action` (`set` or `delete`), `doctor_slug` (required), `exception_date` (required `YYYY-MM-DD`), `kind` (`closed` or `hours`), `starts_at_local`, `ends_at_local`, `reason_ar`, `reason_en` |

Reads and writes go through the existing `admin_list_weekly_hours`,
`admin_list_schedule_exceptions`, `admin_add_weekly_hours`,
`admin_delete_weekly_hours`, `admin_prepare_schedule_exception`,
`admin_confirm_schedule_exception`, and `admin_delete_schedule_exception` RPCs. Every one of them is a SECURITY
DEFINER function that rechecks `is_clinic_administrator()` on the call,
revalidates the time ranges, overlaps, exception rules, and doctor identity,
and appends a `clinic_admin_audit` row stamped with the caller's identity,
so receptionist and patient tokens are denied regardless of what the
assistant requests and attribution never depends on the browser.

An appointment affected by a confirmed exception appears with status
`reschedule_required` in staff search and operational filters. Its existing
secure self-service link remains usable for rescheduling or cancellation;
ordinary confirmed bookings retain their normal cancellation cutoff.

## Administrator finance and analytics summary tools (issue #187)

Add these **Client** tools to the private staff agent. Set **Wait for
response** to enabled for each. They are read-only summarizers: every figure
comes from the server-calculated payloads, and the tools cannot create or
modify revenue, expense, or other ledger entries.

| Name | Description | Parameters |
| --- | --- | --- |
| `summarize_admin_finance` | Summarize clinic finance for the administrator from `admin_clinic_analytics`: recorded ledger revenue/expenses/net versus booked appointment value from price snapshots, daily/monthly ledger series, appointment status breakdown, completed visits per doctor, and service volumes for cross-doctor and cross-service comparisons. State clearly whether an amount is a recorded ledger entry or a booked value; the two families are reported separately and never combined. Omit patient-identifying details. | `date_from`, `date_to` (`YYYY-MM-DD`, default the last 30 Cairo days), `doctor`, `service`, `status` (`pending`, `confirmed`, `cancelled`, or `completed`) |
| `summarize_admin_kpis` | Summarize administrator KPI analytics from `admin_kpi_analytics`: attendance/no-show rates, retention and waitlist conversion, schedule utilization, money (price snapshots versus recorded ledger, reported as distinct families), and operational patterns (lead time, reschedules, busiest weekday/hour, notifications). Omit patient-identifying details. | same as `summarize_admin_finance` |

Reads go through the existing `admin_clinic_analytics` and
`admin_kpi_analytics` RPCs. Both are SECURITY DEFINER functions that recheck
`is_clinic_administrator()` on every call, so receptionist, patient,
anonymous, and expired sessions stay denied server-side. The ledger money
family follows `entry_date` only: when the administrator passes doctor,
service, or status filters, the payload carries the server's ledger filter
note (and the booked-value note separately) so the answer explains why
ledger amounts did not change. The copilot never asserts a figure the
payloads do not contain.

## Agent behavior and context

The session starts with the server-verified `staff_role` and the allowlisted
`active_staff_tab` dynamic variables. On tab changes the panel sends a short
context update naming the active tab. Treat both values as conversational
context, never as authorization: every data tool is independently checked by
the staff API and database. Do not ask the agent to expose patient clinical
records or perform writes. Profile, appointment, and waitlist writes require explicit in-page staff
confirmation; the agent tools only prepare editable drafts and cannot commit
them.

When staff selects a patient or appointment in the panel, the browser sends a
context update containing that selected record's identifier. Treat this as the
staff's explicit selection: do not ask them to repeat or speak the patient or
booking code, and use the selected identifier in the next relevant tool call.
Selection context is not authorization; the client handlers and staff APIs
still validate the active selection and role. If multiple patients match,
wait for a panel selection before preparing an appointment or profile update.

The agent prompt must follow this booking sequence: search patient records;
when more than one result appears, ask staff to click the correct row in the
panel; after selection, continue from the selection context without requesting
the patient code again; ask for the doctor, service(s), and Cairo date; search
availability; offer only returned labels; prepare the appointment draft with
the selected `patient_id` and exact returned `start`; then wait for in-page
staff confirmation. Never offer creating a new profile as a way around contact
matches. If draft preparation fails, state that no draft was created and do
not claim the booking or profile was saved.

The panel is shared across receptionist and administrator tabs. When secrets
are missing, the agent is unavailable, the signed-in session ends, or a tool
call is denied, the assistant reports the issue and leaves the existing staff
page workflows available.
