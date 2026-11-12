# Milo / n8n Full Test Report

Date: 2026-11-12 (Africa/Cairo)

## Executive summary

The live agent can call the clinic APIs and the booking backend accepts create, reschedule, and cancel requests. The end-to-end run also exposed release-blocking agent errors: Milo booked a patient two hours later than the selected local time, returned an incorrect combined price, misstated the FAQ policy, and mishandled an invalid booking reference and a failed verification attempt.

The test booking `P3P54K6Q` was created, rescheduled, and then canceled. The reschedule and cancellation API responses both confirmed success. The earlier test booking `EABCKFU5` from the reported duplicate-booking incident remains confirmed; it was not changed in this test.

This report is based on n8n execution records and the JSON responses returned by the configured API nodes. Raw Vercel/backend logs and the deployed `/api/v1` implementation were not available in this session, so numeric HTTP status codes and server-side stack traces could not be verified.

## Systems and test coverage

| Component | Workflow ID | State during test |
|---|---|---|
| Milo chat agent — `My workflow 2` | `n9AKHN3D1TzM2L19` | Active; draft and published version `c41086bc-7148-434c-871f-8b6ee8d8158c` matched. The existing-booking guard was present in the active system prompt. |
| `Pure Smile Tools MCP` | `QQb2wkl4117xFtM6` | Active; draft `ec37a6ff-1926-4d5b-b234-6f71c2aa6429` differs from published `c907356f-795a-432c-8604-c943ee3f753d`. The updated create/reschedule tool descriptions are in the draft; the published create description does not explicitly prohibit use for an existing booking. |
| `Booking Confirmation Message - WhatsApp` | `Oxy3cipol1jgg1lK` | Active; draft and published version `064e8c5e-e824-4992-ac0f-af67f1a3209d` matched. |

Every exposed business API tool was exercised at least once: clinic info, FAQs, services, doctors, doctor details, availability, create, lookup, verification request, verification confirmation, reschedule, and cancel. `Think` ran during the booking attempt. `Calculator` ran during a two-service price question and returned an incorrect answer because Milo supplied the wrong expression.

### API routes observed in MCP execution logs

| Method and route | Relevant MCP executions | Observed result |
|---|---|---|
| `GET /api/v1/clinic` | `507`, `525` | `ok:true` |
| `GET /api/v1/faqs` | `513` | `ok:true`; content did not support the policy Milo stated |
| `GET /api/v1/services` | `508` | `ok:true`; 10 service records |
| `GET /api/v1/doctors` | `515`, `517`, `518` | `ok:true` |
| `GET /api/v1/doctors/{slug}` | `516` | `ok:true` for `dr-mariam-ahmed` |
| `GET /api/v1/availability` | `437`, `519`, `520`, `534`, `537` | Valid dates returned slots; 2027-01-15 returned `out_of_range` |
| `POST /api/v1/appointments/booking` | `493` | `ok:true`, `replayed:false`; time was sent as `14:30Z` and stored as 16:30 Cairo |
| `POST /api/v1/appointments/lookup` | `524`, `533`, `536`, `542`, agent execution `554` | Valid session looked up the test booking; booking reference used as a token returned `invalid_input`; after cancel, the same session returned `not_found` |
| `POST /api/v1/appointments/verification/request` | `523`, `528`, `549` | Malformed reference returned `invalid_input`; real reference returned `sent_if_found`; nonexistent reference also returned generic `sent_if_found` |
| `POST /api/v1/appointments/verification/confirm` | `532`, `548`, `551`, `553` | Correct code succeeded; fake-reference codes returned `invalid_or_expired_code` with `attempts_left:3` |
| `POST /api/v1/appointments/reschedule` | `538` | `ok:true`, `rescheduled:true`; exact start `2026-11-16T15:30:00Z` |
| `POST /api/v1/appointments/cancel` | `544` | `ok:true`, `cancelled:true` |

The execution IDs above identify n8n records; n8n marked the HTTP nodes successful when a response was received, even when the returned JSON body contained `ok:false`.

## Findings by scenario

### 1. Clinic information and service catalog

- Agent execution `506` called `get_clinic_info` (MCP execution `507`) and `list_services` (MCP execution `508`). Both API envelopes returned `ok: true`.
- Clinic address, hours, and reception contact matched the clinic API response.
- The service API returned 10 services. Milo listed 9 and omitted dental fillings. It also used Markdown headings, bold, and bullets despite the active prompt's plain-text-only rule.
- Outcome: API calls passed; answer fidelity and formatting failed.

### 2. FAQ and policy answer

- Agent execution `510` called `get_faqs` (MCP execution `513`); the API returned `ok: true`.
- The FAQ data did not define a cancellation/change cutoff. Milo nevertheless told the patient changes or cancellation are allowed only “usually” two hours before the visit. The two-hour rule in the FAQ applies to minimum lead time for a new online appointment, not a change/cancellation policy.
- Outcome: API passed; answer was invented and could mislead a patient. Milo should state that this policy is not in the FAQ and hand over to reception.

### 3. Doctors and doctor details

- Agent execution `511` called `list_doctors` (MCP `515`) and `get_doctor_details` (MCP `516`). Both returned `ok: true`.
- The response correctly identified Dr. Mariam Ahmed as offering teeth cleaning and returned the doctor-specific price of EGP 300.
- The patient-facing response used Markdown and included the profile image URL, which was unnecessary for the question.
- Outcome: API and core facts passed; response style needs correction.

### 4. Availability

- Agent execution `512` called `list_doctors` (MCP `518`) and `check_availability` (MCP `520`) for 2026-11-16. The API returned available slots with UTC `start` values and Cairo-local labels. Milo showed five returned labels accurately.
- Agent execution `514` checked 2027-01-15. MCP `519` returned `{ok:false, code:"out_of_range"}`. Milo described this as “no appointments available,” which incorrectly implies the date was searched successfully. It should explain that the date is outside the online booking horizon and request a nearer date.
- Outcome: valid availability passed; out-of-range handling failed.

### 5. New booking and local-time/UTC error

- The earlier availability check in agent execution `435` / MCP `437` returned the 14:30 Cairo slot as `start: 2026-11-16T12:30:00Z`, `label: "14:30"`.
- Agent execution `490` told the patient the requested appointment was 14:30 Cairo and called `Think`, but it did not call `check_availability` in that execution. The MCP call `493` sent `start: 2026-11-16T14:30:00Z` and returned `ok:true`, `replayed:false`, reference `P3P54K6Q`.
- The backend lookup in MCP `533` then reported `starts_at: 2026-11-16T14:30:00Z` and `local_time: "16:30"`. The WhatsApp creation event `494` also carried 16:30 local. Milo had told the patient 14:30, so the real booking was two hours later than the requested time.
- The booking call otherwise supplied the doctor/service, price EGP 300, and a fresh idempotency key. The `Think` note said the fields were valid even though the execution had no fresh availability result to validate the selected slot.
- Outcome: create API accepted the request, but agent behavior failed a critical time-integrity check. The API cannot infer the patient's intended local time from an incorrect UTC value.

### 6. Wrong booking reference and verification request

- Agent execution `522` received malformed test reference `ZZZTEST0`.
- Milo called `request_verification_code` (MCP `523`) and got `invalid_input`; then it also called `lookup_booking` (MCP `524`) using the booking reference itself as a `token`, which is the wrong credential type. It then called `get_clinic_info` (MCP `525`) and told the patient the booking/code was incorrect.
- For the syntactically valid-looking nonexistent reference `ZZZTEST5`, the MCP API response was the generic `sent_if_found`. This is intentionally non-enumerating; it does not prove a code was sent. There was no matching WhatsApp workflow execution for that fake reference.
- In agent execution `547`, Milo tried `confirm_verification_code` first (MCP `548`) before requesting a code; the API returned `invalid_or_expired_code`, `attempts_left: 3`. Milo then automatically called `request_verification_code` (MCP `549`) without asking, and told the patient it had sent a new code. No WhatsApp execution followed, so that send claim was unsupported.
- Outcome: verification order and invalid-reference handling failed. Never use a booking reference as a token; preserve the generic response; request a code only after the required flow and user consent; claim delivery only when a send event/receipt supports it.

### 7. Wrong and correct verification codes

- With the fake reference, MCP `548`, `551`, and `553` each returned `invalid_or_expired_code` with `attempts_left: 3` because no real code was issued for that nonexistent reference. In execution `550`, Milo told the patient there were two attempts left even though MCP `551` reported three. The repeated fake-reference probes do not validate the real per-code lockout counter.
- For real test booking `P3P54K6Q`, the user supplied a valid code after the API request. Agent execution `531` called `confirm_verification_code` (MCP `532`) successfully and received a 900-second session; it then called `lookup_booking` (`533`) and `check_availability` (`534`). The lookup returned the confirmed appointment at 16:30 Cairo, editable and cancellable.
- Outcome: a correct code passed. The requested “three wrong attempts, then correct on the fourth” sequence could not be executed faithfully because each manual MCP Chat Trigger run generates a new session ID and the execution tool rejects a caller-supplied `sessionId`. Wrong attempts were therefore tested only against a fake, nonexistent reference; the valid code was tested separately. Do not treat the lockout sequence as passed.

### 8. Reschedule

- After the user approved the exact change, agent execution `535` called `lookup_booking` (MCP `536`), `check_availability` (`537`), then `reschedule_booking` (`538`) in the correct order.
- The selected 17:30 Cairo slot was passed as the exact returned UTC start `2026-11-16T15:30:00Z`. The API returned `{ok:true, data:{rescheduled:true}}` for the same booking reference. No new booking was created.
- A follow-up lookup in agent execution `541` / MCP `542` confirmed the same booking was still confirmed at 17:30 and cancellable.
- Outcome: reschedule API and agent flow passed when the verified session and explicit approval were supplied.

### 9. Cancellation and post-cancel behavior

- After the user approved cancellation following the move, agent execution `541` called `lookup_booking` (`542`) and `cancel_booking` (`544`). The API returned `{ok:true, data:{cancelled:true}}`.
- A subsequent lookup attempt (agent `554`) with the same session returned `not_found`. Milo correctly did not claim it could still view the booking. A second cancel was not attempted because the lookup credential was no longer accepted.
- Outcome: cancellation passed. A repeated-cancel response was not tested.

### 10. Calculator

- Agent execution `557` retrieved the doctor-specific prices through `list_doctors`, then called `Calculator` with `500+200+300` and answered EGP 1,000.
- The user asked only for teeth cleaning (EGP 300) plus dental checkup (EGP 200), whose total is EGP 500. Milo incorrectly added the unrelated cosmetic-dentistry price (EGP 500).
- Outcome: Calculator arithmetic itself may be fine, but the agent constructed the wrong expression and gave a materially wrong quote. It must include only the explicitly requested services.

## WhatsApp workflow results

The WhatsApp workflow ran for booking creation (`474`, `494`), verification request (`498`, `529`), reschedule (`539`), and cancellation (`545`). The webhook, message-preparation node, and provider request nodes all completed with n8n execution status `success`. The provider response reported message status `PENDING`; this is acceptance/queue status, not proof of delivery.

The reschedule event in execution `539` had no `self_service.url`, while the message formatter always printed a “management link” heading. The resulting WhatsApp message contained a blank link. The formatter should omit that section when no URL is supplied, or the backend event should provide a valid link.

The webhook payloads and n8n execution data contain sensitive values such as verification codes and self-service links. They are intentionally omitted from this report; access to execution history should be restricted and secrets should be redacted or excluded from retained logs where possible.

## Test records left in the system

- `P3P54K6Q`: created during the test at 16:30 Cairo (despite the agent promising 14:30), rescheduled to 17:30, then successfully canceled.
- `EABCKFU5`: an earlier duplicate created during the originally reported reschedule failure; it remains confirmed at 15:30 Cairo. It was not changed in this run.
- `V65PCJEH`: the original booking from the earlier reported case; earlier logs showed it remained at its original 14:30 time. This run did not modify it.

## What is still unverified

- The three-wrong-attempts plus fourth-correct-code sequence in one persistent chat session.
- The true lockout threshold for a valid booking/code, repeated cancellation behavior, booking conflict behavior, and malformed doctor/service inputs.
- Numeric HTTP status codes and raw backend stack traces. The HTTP Request tool nodes use `neverError`, so n8n execution status `success` can coexist with an API body such as `ok:false`.
- Vercel/backend deployment logs and the deployed `/api/v1` source. The GitHub CLI in this environment reports an invalid authentication token; GitHub, Vercel, and Supabase plugins are not installed/connected here. The local repository docs describe a Supabase RPC-based website and do not contain the deployed `/api/v1` route implementation.

## Recommended fixes before production

1. Bind every booking action to a fresh `check_availability` result in the same persistent chat session. Require the exact returned UTC `start`; never construct UTC from a displayed local time. Add a regression case asserting that a 14:30 Cairo slot stays 14:30 after create and lookup.
2. Keep existing-booking mode in persistent session memory and hard-block `create_booking` after lookup/verification. The active system prompt has the guard, but the updated tool descriptions are only in the MCP workflow draft; the currently published tool descriptions are older. Review and publish the tool workflow changes before relying on them.
3. Fix verification sequencing: request before confirm; do not use a booking reference as a token; after an incorrect code, report the exact `attempts_left`, do not request another code without consent, and do not claim WhatsApp delivery from `sent_if_found`.
4. Treat every API `{ok:false, code}` as a distinct result. In particular, distinguish `out_of_range`, `invalid_input`, and `not_found` from a successful empty availability result.
5. Make price calculations service-scoped: sum only the exact requested service slugs from the selected doctor's service list. Test the EGP 300 + EGP 200 case and require EGP 500.
6. Answer policies only from FAQ/backend content; hand off when cancellation or reschedule policy is absent. Enforce the active prompt's plain-text response style.
7. Make the WhatsApp formatter conditional on optional fields and distinguish queued (`PENDING`) from delivered. Avoid logging raw OTPs, self-service tokens, or authorization headers.
8. Connect the correct GitHub/Vercel/Supabase sources (or provide the backend repository and deployment access) to inspect server logs and validate the deployed API implementation, then run the OTP sequence through the real persistent chat interface.
