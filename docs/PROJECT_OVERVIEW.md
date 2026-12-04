# Pure Smile
## Complete Project Overview & Presentation Brief

**Document purpose:** A single, self-contained introduction to Pure Smile for presentations, project reviews, business discussions, and readers who cannot access the source code, GitHub, workflow exports, or other project documents.

**Reviewed:** 28 November 2026  
**Product:** Bilingual dental-clinic website, appointment-management platform, staff operations workspace, and AI-enabled communication system  
**Primary market:** Egypt  
**Primary languages:** Arabic and English  
**Currency and time:** Egyptian pounds (EGP); clinic appointment times use Africa/Cairo local time

> This overview explains the project's product design and documented capabilities in plain language. Actual availability of an integration depends on the credentials, configuration, and activation in the relevant hosting, database, messaging, and AI accounts. No secret values or patient records are included here.

---

## 1. Executive summary

Pure Smile brings the patient's path to dental care and the clinic team's daily operations into one connected digital platform. Patients can learn about the clinic, compare services and doctors, check available appointments, book visits, manage eligible changes securely, communicate with the clinic, and provide feedback. Reception staff manage appointments and patient contact records. Administrators manage the clinic catalog, prices, deposits, schedules, exceptions, finance, and analytics.

The website is connected to a backend that validates important actions against the clinic's current data. AI assistants help with conversation and routine information gathering, while people retain control over important decisions such as confirming a deposit or saving an administrative change. Automation workflows connect the website and backend to WhatsApp and other configured communication channels.

### The value in one sentence

**A patient-friendly digital front desk connected to an auditable clinic operations system, with AI and automation helping staff respond consistently while the clinic retains decision authority.**

---

## 2. The service the project provides

Pure Smile addresses the connected needs of three groups:

### Patients

- Need clear information about the clinic, services, doctors, hours, and policies.
- Need to find an appointment based on real availability rather than a static calendar.
- Need to understand the doctor-specific service price and any required deposit before confirming a choice.
- Need a secure way to review, reschedule, or cancel an existing appointment.
- Need assistance through familiar digital channels and a way to contact a person when automation is not enough.

### Reception staff

- Need one working view of appointments and patient contact records.
- Need fast search by booking reference, patient code, name, phone, or email.
- Need to create and update appointments, follow up with patients, review waitlist requests, and handle payment decisions.
- Need reliable summaries without exposing unrestricted patient data to an AI system.

### Clinic administrators

- Need to manage the service and doctor catalog, pricing, payment instructions, and schedules.
- Need to understand which appointments a doctor absence would affect before saving it.
- Need clinic reporting and finance information that distinguishes booked value from money actually recorded.
- Need administrative changes to be authorized, reviewable, and traceable.

---

## 3. Product at a glance

| Area | What it provides |
|---|---|
| Public clinic website | Bilingual pages for clinic information, services, doctors, gallery, testimonials, blog, about, contact, booking, feedback, and appointment self-service. |
| Online booking | Doctor and service selection, real availability, price review, patient contact details, booking reference, and deposit instructions when applicable. |
| Appointment self-service | Secure appointment lookup, rescheduling, and eligible cancellation through a private link or phone-verification recovery. |
| Reception workspace | Appointment roster, search and filters, appointment actions, patient records, waitlist, reception summaries, feedback views, and deposit review. |
| Administrator workspace | Clinic settings, doctors, services, doctor-service eligibility and prices, deposit configuration, schedules, exception previews, analytics, and finance. |
| Patient assistant Milo | Conversational clinic information and supported booking and appointment-management help through configured AI and communication workflows. |
| Staff voice copilot | In-panel assistant for reception and administrator tasks, with role-based tools and staff confirmation for writes. |
| Automation portfolio | n8n workflows for conversations, channels, provider delivery, payment-team decisions, feedback analysis, duplicate handling, and message normalization. |
| Backend and data | Supabase authentication, Postgres, Row Level Security, transactional database functions, API boundaries, audit records, and notification state. |

---

## 4. Patient experience

### 4.1 Discover the clinic

Visitors can browse clinic details, contact information, working hours, FAQs and policies, services, doctors, specialties, gallery content, testimonials, and articles. Public content is designed for Arabic and English and adapts to mobile and desktop layouts.

### 4.2 Find the right service and doctor

Patients can review service descriptions and the doctors who offer each service. Service eligibility belongs to the doctor/service relationship: a service is not automatically bookable with every doctor. Prices may vary by doctor when an administrator configures a doctor-specific price override.

### 4.3 Book an appointment

1. Select a doctor and one or more services that the doctor offers.
2. Request available times for the selected services and date range.
3. Choose from returned appointment slots and provide the required contact information.
4. Review the current price and any applicable deposit before submitting.
5. Receive a booking reference and the configured confirmation or payment communication.

The backend checks the schedule, existing reservations, service duration, buffers, service eligibility, and accepted prices again when the booking is saved. This prevents a stale screen or an AI suggestion from reserving a slot or price that is no longer valid. A booking reference is useful for communication and staff search; by itself, it does not reveal or control the appointment.

For multiple services, the appointment reserves one continuous visit interval equal to the total configured durations and buffers. The booking stores price snapshots so future catalog changes do not rewrite the price associated with an earlier booking.

### 4.4 Securely manage an appointment

Patients receive a private appointment-management link. It allows eligible lookup and changes without making the short booking reference a password. If a patient loses the link, phone verification can provide a secure recovery path:

- A six-digit code is requested for the phone number registered on the booking.
- The code expires and can be used only once.
- A successful code check returns a short-lived session for that appointment.
- The session is used privately to look up, reschedule, or cancel the booking.
- The system does not confirm whether a booking reference exists just because a verification request was made.

Ordinary online cancellation follows a clinic cutoff of three hours before the appointment. Rescheduling is allowed until the appointment starts, subject to availability. Unpaid deposit bookings have a separate cancellation rule before a payment is approved.

### 4.5 Patient communication and feedback

Patients may communicate through the website chat and voice experience and through configured WhatsApp, Instagram, or Messenger automations. After a visit, patients can submit a rating and structured feedback. Feedback may be analyzed into sentiment, satisfaction, themes, severity, and a short summary for staff reporting.

---

## 5. Reception and administrator experience

### 5.1 Reception workspace

- Appointment roster with date and status filters and immediate search.
- Search using booking reference, patient code, name, phone in supported formats, or email.
- Appointment detail and booking-time service/price history.
- Staff appointment creation, update, cancellation, rescheduling, and allowed status actions.
- Patient contact profile search and updates, duplicate-contact checks, and operational notes/contact history.
- Waitlist intake and follow-up. A waitlist offer does not reserve a slot; the normal booking rules still apply.
- Reception dashboard summaries and staff-authorized feedback information.
- Deposit-review queue and human approval/rejection controls.
- Role-scoped staff voice copilot.

Patient records are operational contact records with optional basic demographics. They are not clinical charts and are not designed to store diagnoses or treatment notes.

### 5.2 Administrator workspace

- Clinic profile, contact information, public working details, and patient-facing payment method/instructions.
- Doctor profile creation and maintenance.
- Service catalog creation and maintenance, including duration, buffer, price, and deposit percentage.
- Doctor-service eligibility links and doctor-specific price overrides.
- Recurring weekly availability and date-specific schedule exceptions.
- Exception impact preview followed by explicit confirmation.
- Reconciliation when a schedule exception is edited or removed.
- Administrator-only finance ledger and analytics summaries.
- Administrator copilot for catalog and schedule drafts plus read-only analytics questions.

Administrative changes are checked on the server and associated with the staff member who confirmed them. A form value or an AI-generated request is not treated as authorization.

---

## 6. Clinic service catalog snapshot

The following is a snapshot of the connected clinic catalog read on **27 November 2026**. All eleven rows were active in that read. Prices and deposit rates are clinic-configurable data and may change; doctor-specific prices and eligibility are authoritative for an actual booking.

| الخدمة | Service | Slug | Snapshot price | Snapshot deposit |
|---|---|---|---:|---:|
| أسنان الأطفال | Pediatric Dentistry | `pediatric-dentistry` | EGP 800 | 25% |
| أسنان تيست | Teeth Test | `teeth-test` | EGP 100 | 25% |
| استشارة تقويم الأسنان | Orthodontic Consultation | `orthodontics` | EGP 800 | 25% |
| تبييض الأسنان | Teeth Whitening | `teeth-whitening` | EGP 8,000 | 25% |
| تجميل الأسنان | Cosmetic Dentistry | `cosmetic-dentistry` | EGP 5,000 | 25% |
| تنظيف الأسنان | Teeth Cleaning | `teeth-cleaning` | EGP 1,500 | 25% |
| حشو الأسنان | Dental Fillings | `dental-fillings` | EGP 2,000 | 25% |
| زراعة الأسنان | Dental Implants | `dental-implants` | EGP 12,000 | 25% |
| علاج الجذور وحشو العصب | Root Canal Treatment | `root-canal` | EGP 3,500 | 25% |
| علاج اللثة | Gum Treatment | `gum-treatment` | EGP 2,500 | 25% |
| فحص الأسنان | Dental Checkup | `dental-checkup` | EGP 800 | 25% |

Every row in this snapshot had a 25-minute duration and a 5-minute buffer. The catalog snapshot is illustrative and time-bound; it must not be presented as a live quote. A booking quote is based on the selected doctor's current service price.

---

## 7. Deposits and payment review

The platform supports a clinic-configured deposit process without processing card payments or automatically verifying a bank transfer.

### How it works

1. An administrator sets a deposit percentage for each service and configures one clinic payment method with destination details and Arabic/English instructions.
2. The booking flow calculates a deposit from the saved price for each selected service, rounds each service amount to two decimal places, then totals the amounts.
3. The patient receives the required payment amount, instructions, and deadline. A booking awaiting review is `pending`; it is not represented as confirmed.
4. The payment team checks the payment evidence outside the platform and records an `approved` or `rejected` decision using the staff panel or restricted payment workflow.
5. Approval confirms the appointment and records deposit income once. Rejection or expiry cancels an unpaid appointment and releases the slot.

### Important distinctions

- Deposit percentage is service-level, from 0% to 100%, with up to two decimal places.
- An explicit 0% is a service exemption; an unconfigured percentage is a different state.
- A deposit decision is made by an authorized human, not inferred from a message or payment link click.
- Decisions are checked against the current payment cycle and database time. A duplicate of the same decision is safe; an opposing decision cannot overwrite the first.
- Unpaid pending appointments may be cancelled by the patient before payment approval. Unpaid bookings expire automatically at their deadline.
- Refunds are not automatic. Staff handle refunds manually.
- If a deposit-approved booking is disrupted by a doctor schedule exception, the deposit can be carried as credit for a replacement appointment. Differences and unused balances are handled by staff.

---

## 8. Doctor schedules and disrupted appointments

Administrators maintain recurring weekly hours and date-specific exceptions such as leave, a closure, or shortened/adjusted hours.

Before saving an exception, the administrator sees the appointments it affects. The overlap check considers the complete visit interval, including every service duration and buffer. The backend recalculates the preview at confirmation time and asks for renewed review if the appointment set or relevant details changed after preview.

Affected unresolved bookings enter the distinct `reschedule_required` state. They are not silently cancelled or moved. A secure patient link allows the patient to select a replacement appointment, including another eligible doctor for the same services where available. The replacement price and deposit are shown and require patient approval if they changed. If a patient does not act, staff follow up; there is no automatic move or cancellation solely because the patient did not respond.

If an exception is edited or removed, an unresolved appointment returns to confirmed only after all active overlapping exceptions are gone. An appointment that has already been rescheduled or cancelled is not overwritten by reconciliation.

The notification process identifies only affected appointments. Each disruption cycle has a stable identity for deduplication. An unsent notice can be cancelled if the disruption clears; if a notice was already sent, the patient can receive a correction stating that the original appointment remains valid.

---

## 9. Feedback, analytics, and finance

### Feedback

- Patient feedback includes a rating and structured questions, with follow-up consent where requested.
- Submission handling uses abuse controls and retry-safe identifiers.
- Analysis can classify sentiment, satisfaction, issue categories, severity, and a concise summary.
- Staff dashboards show aggregate results, filtered service/doctor trends, and a limited follow-up view.
- Role checks protect staff feedback and analytics; public visitors cannot browse raw patient feedback.

### Operational analytics

- Reception summaries focus on the appointment workload and operations needed for the current view.
- Administrator analytics include date-filtered KPIs, appointment volume/status, doctor performance, and requested service volume.
- Exports such as PDF/XLSX follow supported filters.

### Financial reporting

The platform distinguishes two monetary concepts:

1. **Booked appointment value:** the price snapshot recorded when visits were booked.
2. **Recorded finance ledger:** revenue, expenses, and net amounts actually recorded in the clinic ledger.

These figures are not interchangeable. The analytics responses label their source and applicable filters. Approved deposit income is recorded once. The copilot reads computed figures; it does not create finance entries or invent totals.

---

## 10. AI assistants and connected tools

### 10.1 Milo — patient assistant

Milo is the patient-facing conversational assistant. Across the configured agent and channel workflows, it can:

- Answer general clinic questions from approved clinic information and FAQs.
- Explain services and identify doctors who offer them.
- Check current availability and communicate returned time choices.
- Gather information and prepare a new appointment after showing price/deposit details and receiving explicit patient approval.
- Look up, reschedule, or cancel an existing appointment only after secure-link or verification-based authorization.
- Hand the conversation to clinic staff when the request is unsupported, credentials fail, or a human decision is required.

Milo's tools call the clinic API. The assistant does not own prices, availability, booking state, patient authorization, or message-delivery truth. It must preserve booking codes exactly and only claim an action succeeded when the tool confirms it.

### 10.2 Patient MCP tool server

The Patient MCP Server provides the assistant with named tools. The tool names and descriptions below are included so this document can be understood without access to the MCP workflow:

| Tool | What it does |
|---|---|
| `get_clinic_info` | Retrieves published clinic identity, location, hours, and contact/payment display information for general questions and human handoff. |
| `list_services` | Lists published services and their localized descriptions and configured details. A doctor-specific booking price must be obtained from that doctor's catalog data. |
| `list_doctors` | Lists active doctors and their specialties and eligible services, including the current doctor-specific price information. |
| `get_doctor_details` | Retrieves the profile and service list for one known doctor. |
| `check_availability` | Returns real available slots for one doctor, one or more services, and a bounded date range. Only returned slots can be offered. |
| `create_booking` | Creates a new booking after collecting contact details, confirming the displayed quote, and receiving explicit patient approval. The result can be confirmed or pending payment review. |
| `lookup_booking` | Reads an existing booking only with its secure link token or verification session. Returns current details and permitted actions. |
| `reschedule_booking` | Moves the existing appointment to a selected current slot after secure lookup and explicit patient approval. It preserves the booking rather than creating a replacement. |
| `cancel_booking` | Cancels an eligible existing appointment after lookup and explicit approval; deposit refund is never promised automatically. |
| `request_verification_code` | Requests recovery OTP delivery to the phone registered on a booking; the intentionally generic result does not confirm existence or message delivery. |
| `confirm_verification_code` | Verifies a single six-digit code and returns a private, booking-scoped session credential on success. |
| `get_faqs` | Retrieves published bilingual answers to common clinic and policy questions. |

### 10.3 Administrator MCP tool server

The Admin MCP Server contains the patient operations above plus administrative operations. The admin tools are:

| Tool family | Tools and purpose |
|---|---|
| Clinic settings | `admin_get_clinic_settings` reads allowed clinic settings; `admin_update_clinic_settings` updates allowed fields such as public clinic/payment instructions. |
| Doctors | `admin_list_doctors`, `admin_create_doctor`, `admin_update_doctor` manage doctor profiles. |
| Services | `admin_list_services`, `admin_create_service`, `admin_update_service` manage the service catalog, including supported pricing/deposit fields. |
| Doctor/service links and prices | `admin_get_doctor_services`, `admin_link_doctor_service`, `admin_unlink_doctor_service`, `admin_set_doctor_service_price` manage eligibility and doctor-specific price overrides. |
| Weekly availability | `admin_get_weekly_hours`, `admin_add_weekly_hours`, `admin_delete_weekly_hours_window` manage recurring doctor hours. |
| Date exceptions | `admin_get_schedule_exceptions`, `admin_set_schedule_exception`, `admin_confirm_schedule_exception`, `admin_delete_schedule_exception` list, preview, confirm, and remove schedule exceptions. |
| Staff appointment search | `List Staff Appointments` searches appointments in the admin workflow. |

The API rechecks administrator authorization even if an assistant asks for an operation. Tool descriptions, conversation memory, and workflow state do not grant permissions.

### 10.4 Staff voice copilot

The separate staff voice copilot appears in the staff panel and uses an ElevenLabs Conversational AI client. A server endpoint verifies the signed-in user's active clinic role before obtaining a short-lived voice session. Receptionist and administrator roles receive different capabilities.

- **Reception tools:** patient search; editable contact-profile drafts; waitlist search and drafts; appointment lookup; feedback and reception summaries.
- **Administrator tools:** doctor/service catalog search and drafts; service eligibility and price drafts; weekly-hours and date-exception drafts; read-only finance and KPI summaries.
- **Write rule:** the copilot prepares a visible in-page draft. The staff member reviews and confirms it. The server validates it again and attributes the write to the staff account.
- **Read rule:** analytics are summaries of server-computed figures. The copilot is not an alternate finance-write interface.

Staff copilot credentials and agent configuration are distinct from patient-facing Milo credentials/configuration.

---

## 11. Automation workflows — complete portfolio overview

The following descriptions explain the project's documented n8n workflow portfolio in a self-contained way. A workflow export documents its nodes and intended behavior; whether a particular copy is active and correctly configured is determined by the n8n environment where it is installed.

### Patient conversations and channel adapters

| Workflow | Description |
|---|---|
| **Pure Smile – WhatsApp Chat** | Accepts incoming WhatsApp conversations, normalizes message details, filters duplicates, checks whether a human has taken over, routes patient conversations to Milo, routes payment-group decisions to the payment listener, and prepares configured text/voice replies or staff handoff. |
| **Pure Smile – Website Chat Bot** | Receives website chat messages, normalizes text and supported media context, calls the configured patient-assistant path, and returns a text or supported audio response to the website. |
| **Pure Smile – Instagram Chat** | Handles Instagram webhook verification and inbound messages, drops echoes/duplicates, respects human handover, invokes the patient-assistant path, and handles configured replies. |
| **Pure Smile – Messenger Chat** | Handles Facebook Messenger webhook verification, incoming messages and conversation/profile context, duplicate filtering, patient-assistant replies, and human handover. |
| **Pure Smile – Voice AI Agent** | Accepts final text turns from a voice platform, normalizes/deduplicates them, asks Milo for a response, and returns that response to the voice platform for speech playback. Voice transport itself is managed by the voice provider. |
| **Pure Smile – Milo Customer Support Agent** | Patient-facing AI agent with conversational context and Patient MCP tools for clinic information, doctor/service discovery, booking, verification, lookup, rescheduling, and cancellation. |
| **Pure Smile – Admin Agent** | Staff/admin-facing AI agent that connects to admin tools for clinic operations, subject to administrator authorization and the human-confirmation practices of the interface. |

### Shared message processing and MCP

| Workflow | Description |
|---|---|
| **Message Normalizer: Text, Voice & Image** | Shared preprocessing for message bursts and different input types. It can buffer/order short bursts, deduplicate, transcribe audio, describe images, and output normalized text with channel/contact metadata. |
| **Pure Smile – Duplicate Message Filter** | Reusable Redis-backed check that records inbound message identifiers for a retention window and drops duplicates. |
| **Pure Smile – Message Gate: Duplicate & Rate Limit Check** | Reusable decision flow for duplicate checks, cooldown periods, and per-session rate limits before a caller processes a message. |
| **Pure Smile – Patient MCP Server** | Exposes the patient tool set described in Section 10.2. It calls the clinic's documented APIs; it is not a direct database interface. |
| **Pure Smile – Admin MCP Server** | Exposes patient tools plus the administrator operation set described in Section 10.3. The backend remains responsible for authorization and validation. |

### Notifications, deposits, and feedback

| Workflow | Description |
|---|---|
| **Pure Smile – Appointment Event WhatsApp Notifications** | Receives appointment lifecycle and verification events, normalizes Egyptian phone numbers, formats localized appointment details, and prepares/sends the configured WhatsApp message for supported event types. Event ownership and provider-delivery proof are determined by the configured workflow and backend contract. |
| **Pure Smile – Patient & Payment Team Dispatcher** | Scheduled notification worker. It asks the backend for eligible queued notifications, prepares patient or payment-team messages, sends them through the configured provider, and reports the outcome to the backend. Backend state controls eligibility and retries. |
| **Pure Smile – Payment Staff Decision Listener** | Reads an approve/reject response from an authorized payment workflow context, identifies the booking/payment cycle and reviewer, calls the restricted payment-review API, and handles duplicate or stale decisions according to server results. |
| **Pure Smile – Patient Feedback AI Analysis** | Passes submitted feedback to a configured model for structured sentiment/topic/severity analysis, validates the result, submits it through the protected analysis callback, and can alert staff for urgent feedback. |

### Communication and automation principles

- The clinic database, not workflow memory, owns appointment/payment state.
- The backend decides whether a notice is eligible, and stores delivery/retry identity.
- n8n performs orchestration and provider communication, then reports outcomes where supported.
- Redis may support conversation memory, deduplication, rate limits, or workflow context, but cannot approve a clinic payment or override a booking state.
- A webhook accepting a request does not necessarily mean WhatsApp delivered the message; delivery must be established by the provider result and corresponding report/receipt.
- Workflow exports may include operational identifiers. This overview intentionally describes behavior without reproducing those identifiers or credentials.

---

## 12. API and backend services — descriptions for presentation readers

The website, assistants, and workflows use versioned clinic API routes backed by Supabase Edge Functions and Postgres database operations. The endpoint names below communicate each API's role; full request schemas and secret values are intentionally not part of this presentation brief.

| API/service | What it is responsible for |
|---|---|
| **Clinic and catalog API** | Publishes the clinic's allowed public information, service list, active doctors, doctor details, and FAQs. It does not expose private staff or patient records. |
| **Availability API** | Calculates available times using doctor hours, exceptions, appointment conflicts, requested services, duration, buffers, and date-range rules. Availability is a current quote, not a reservation. |
| **Appointment booking API** | Accepts a selected doctor, services, time, patient details, and accepted price/deposit amounts; enforces current eligibility, quote, availability, conflict, idempotency, and booking-state rules before writing. |
| **Appointment lookup API** | Returns a patient's appointment only after a valid secure token or verification session is supplied. A booking reference alone is insufficient. |
| **Appointment reschedule API** | Changes an existing appointment into a newly available slot while preserving the booking and its relevant history; checks the credential and current availability again. |
| **Appointment cancellation API** | Cancels an eligible appointment after secure authorization and applies the appropriate cancellation/deposit rules. |
| **Verification request API** | Requests a single-use code to the phone on file, while returning a privacy-preserving generic response. It is rate-limited and does not confirm provider delivery. |
| **Verification confirmation API** | Validates the one-time code and returns a short-lived credential scoped to that booking. |
| **Staff patient API** | Searches patient contact records, checks exact contact matches, reads a staff-authorized profile, and creates/updates allowed profile fields with server validation and audit attribution. |
| **Staff appointment API** | Provides the reception roster, appointment search and supported staff actions such as create, reschedule, cancellation, and allowed status changes. |
| **Administrator clinic API** | Reads and updates allowlisted clinic settings and manages doctors, services, doctor-service eligibility, price overrides, weekly hours, and schedule exceptions. Writes are administrator-only and audited. |
| **Schedule exception preview/confirmation API** | Calculates affected visits before an exception is saved, rechecks the preview when confirmed, protects against concurrent appointment changes, and triggers/reconciles `reschedule_required` state. |
| **Deposit payment review API** | Accepts a trusted staff/payment-workflow decision for an active deposit cycle. It validates reviewer authority and cycle state, applies the winning transition, audits it, and records approved income once. |
| **Appointment event webhook** | Sends backend-originated appointment/verification lifecycle payloads to the configured automation endpoint for communication workflows. It is an event integration, not a replacement for the database. |
| **Notification delivery API** | Lets an authorized n8n worker claim eligible queued notifications and report whether the provider send succeeded or failed. It carries minimal message data and stable delivery identity. |
| **Feedback submission API** | Accepts protected/idempotent public feedback submissions and stores them for staff use and analysis. |
| **Feedback analysis callback** | Receives a validated, server-to-server analysis result and records it against the corresponding feedback submission. |
| **Feedback/analytics read APIs** | Provide role-appropriate aggregate feedback, reception summaries, administrator KPIs, finance analytics, and export data while limiting patient-identifying detail. |
| **Website chat API boundary** | Receives website chat turns and hands them to the configured conversational workflow/agent, returning the supported response. |
| **Patient voice-session API** | Validates an allowed website origin and obtains a short-lived ElevenLabs session URL without exposing the provider API key to the browser. |
| **Staff agent session API** | Authenticates the signed-in employee and active staff role before issuing a private staff copilot session token. |

### API security in plain language

- Public routes reveal only clinic information intended for patients.
- Staff and administrator operations require an authenticated account and a server-side role check.
- Patient self-service uses a secret link token or a verified short-lived session, never a public booking code by itself.
- Payment review uses a separate restricted integration boundary and validated reviewer identity.
- n8n does not receive a general-purpose database administrator key.
- AI prompts describe safe behavior, but backend checks enforce actual permission and state.

---

## 13. Architecture in plain language

### Main building blocks

| Building block | Role |
|---|---|
| **Pure Smile website** | Patient pages, booking and self-service screens, reception/admin panels, chat and voice experiences. Built with React, TypeScript, and Vite. |
| **Vercel** | Hosts the web experience and provides stable web/API gateway routing where configured. |
| **Supabase Auth** | Signs in staff and provides identity/session information used by protected staff APIs. |
| **Supabase Edge Functions** | HTTP entry points for public, staff, admin, webhook, feedback, chat/voice, and n8n workflows. They validate and route operations to the database. |
| **Supabase Postgres** | Authoritative source for clinic records, schedules, appointments, payment cycles, notification state, finance, audit rows, access policies, and transactional operations. |
| **n8n** | Connects APIs, AI tools, message channels, and provider operations. Runs workflow logic and reports provider outcomes. |
| **WhatsApp Business and other configured providers** | Carry patient or staff messages according to the relevant workflow setup. |
| **ElevenLabs** | Hosts conversational voice sessions for patient or staff agents. Short-lived session material is issued by a server endpoint. |
| **AI/model and media services** | Support configured language-model, speech, transcription, or image-understanding steps in workflows. |
| **Redis** | Supports selected workflow memory, handover, message deduplication/rate limits, and temporary workflow context; it is not the authoritative appointment database. |

### Two communication patterns

1. **Direct event webhook:** A backend event such as a booking lifecycle event is sent to its configured workflow when that event occurs. The workflow formats and routes the communication.
2. **Notification queue:** A scheduled n8n worker asks the backend for eligible notifications, sends them, then reports the result. The backend owns eligibility, retry status, and deduplication identity.

These patterns serve different purposes. Each event should have one clearly assigned sending path to avoid duplicate messages. Verification, reminders, feedback, deposits, appointment changes, and schedule disruption may use different paths according to the configured event contract.

---

## 14. Privacy, trust, and human control

Pure Smile is designed with the following boundaries:

- **Patient privacy:** appointment codes are not credentials, self-service tokens remain private, and public endpoints do not expose private patient records.
- **Least privilege:** receptionist, administrator, patient, and automation contexts have different allowed operations.
- **Server authority:** the server revalidates role, price, availability, appointment state, and payment cycle at write time.
- **Human review:** deposit approval is performed by authorized staff; copilot-created catalog/schedule/profile changes require in-page staff review and confirmation.
- **Auditable decisions:** important administrative updates and financial records carry server-side attribution and audit history.
- **Minimal data:** workflows receive the data required to complete their purpose rather than unrestricted clinic data.
- **Honest automation:** a request accepted by an API, a generated AI reply, or a webhook HTTP response is not represented as proof of completed provider delivery unless a provider result confirms it.
- **No automated refund:** staff handle refunds and deposit differences manually.

---

## 15. Languages, time, and service communication

- The patient and staff experience supports Arabic and English.
- Clinic time is Africa/Cairo. Appointment data may be exchanged in UTC internally and rendered in Cairo-local time for people.
- Egyptian phone numbers are normalized for the selected messaging route.
- Patient-facing messages may include appointment date/time, doctor, service, booking reference, secure management link, payment instructions, or a general disruption reason as appropriate to the event.
- Booking/payment secrets and verification codes are not included in general project documentation or staff-facing AI summaries.

---

## 16. Project capability map for presentations

This table can be used directly as a slide outline.

| Presentation section | Key message |
|---|---|
| Product vision | One connected digital front desk and clinic operations platform. |
| Patient website | Bilingual discovery, service/doctor details, real-time availability, booking, secure self-service, chat, voice, and feedback. |
| Reception | Appointment operations, patient contact records, waitlist, deposit review, feedback and operational summaries. |
| Administration | Catalog, eligibility, price, deposits, clinic payment instructions, schedules, exceptions, analytics, and finance. |
| AI assistants | Milo assists patients; a separate role-aware voice copilot supports staff. Both rely on tools and backend decisions. |
| Automation | n8n routes conversations, standardizes messages, handles notification delivery, payment decisions, and feedback analysis. |
| Trust and safety | Private patient self-service, role checks, explicit human decisions, auditability, and one-time/short-lived credentials. |
| Operational resilience | Atomic booking/payment operations, idempotency, retry-aware notification delivery, and stale-preview protection. |
| Business outcome | Less manual coordination, clearer patient communication, better operational visibility, and clinic control over consequential decisions. |

---

## 17. Terms used in this overview

| Term | Plain-language meaning |
|---|---|
| Booking reference | Short human-readable appointment code; useful for communication but not proof of identity. |
| Secure appointment link | Private link that lets the patient access that appointment's self-service functions. |
| Verification session | Short-lived, booking-specific permission created after a valid one-time phone code. |
| Service eligibility | Confirmation that a particular doctor offers a particular service. |
| Price snapshot | The price saved with a booking so later catalog changes do not alter its history. |
| Deposit cycle | A single payment/review attempt with its own deadline and state. |
| `pending` | Appointment awaiting the required deposit decision; not yet confirmed. In other contexts, exact use depends on the operation. |
| `confirmed` | Appointment reservation accepted by the server and currently confirmed. |
| `reschedule_required` | Clinic schedule change affects the appointment; patient/staff must select a replacement. |
| Notification claim/report | Backend work handoff to n8n, followed by an outcome report from the sending workflow. |
| MCP tool | A named, structured operation an AI agent can call to access a narrow clinic capability. |
| Human handover | A workflow state that pauses automated replies and routes the conversation to clinic staff. |

---

## 18. Presentation-ready conclusion

Pure Smile combines patient access, clinic scheduling, payment review, and staff operations in a bilingual digital service. Its AI agents make the system easier to use through conversation, while its backend maintains the authoritative records and permissions. n8n connects the system to the communication channels patients already use, and human staff remain responsible for consequential decisions. The result is an integrated clinic experience that supports the patient journey from discovery and booking through follow-up and feedback.

