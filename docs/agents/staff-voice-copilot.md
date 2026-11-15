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

The browser handler sends that search to the existing authenticated
`staff-patient-api`. The database rechecks `is_staff()` on every call. Only
`id`, `patient_code`, `full_name`, `phone`, and `email` are returned to the
copilot. The browser also renders these matches in the staff panel. The tool
cannot create or change records.

## Agent behavior and context

The session starts with the server-verified `staff_role` and the allowlisted
`active_staff_tab` dynamic variables. On tab changes the panel sends a short
context update naming the active tab. Treat both values as conversational
context, never as authorization: every data tool is independently checked by
the staff API and database. Do not ask the agent to expose patient clinical
records or perform writes. Writes require a later, separately authorized,
human-confirmed workflow.

The panel is shared across receptionist and administrator tabs. When secrets
are missing, the agent is unavailable, the signed-in session ends, or a tool
call is denied, the assistant reports the issue and leaves the existing staff
page workflows available.
