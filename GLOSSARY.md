# Appointment Booking

This context manages patient appointments at the clinic, from choosing a service and doctor to confirming or changing a visit.

## Scheduling

**Appointment**:
A visit for a patient with a selected service, doctor, and date and time.

**Confirmed appointment**:
An appointment whose time has been reserved after availability was checked. Staff approval is not part of confirmation.

**Booking ID**:
A readable identifier displayed for a booking. Patients may share it with clinic staff for lookup in the authenticated panel; it does not grant public access. Patient self-service uses the secure token link delivered through the clinic's booking webhook; a patient who loses the link can recover access with a **verification code** (ADR-0009).

**Doctor availability**:
The times when a doctor can see patients, based on their recurring working hours and date-specific exceptions.

**Verification code**:
A 6-digit code sent to the phone number registered on a confirmed booking when the patient requests recovery (ADR-0009). Stored SHA-256 hash-only, valid 10 minutes, single use; wrong attempts are counted on the issued code and the third locks that booking's verification for 15 minutes — a lockout that also silently suppresses new code requests. The raw code exists only inside the delivered `verification.requested` webhook event — never in any table.

**Session token**:
The 15-minute credential minted by the verification confirm endpoint (ADR-0009). Random 32-byte base64url, stored SHA-256 hash-only, scoped to exactly one appointment; lookup, reschedule, and cancel accept it as an alternative to the long-lived link token, exactly one credential per request. Its residual power after a cancellation is bounded by its own expiry and the same patient cutoffs.

**Verification session**:
The `appointment_sessions` row backing a **session token** — the storage-level proof that a patient proved possession of the booking's phone within the last 15 minutes. Service-role-only access, expiry checked at use time, stale rows trimmed on any call (no cron).

**Schedule exception**:
A date-specific change to a doctor's regular availability, such as leave, a closure, or adjusted hours.

**Service duration**:
The amount of time reserved for a service during an appointment. A service without a defined duration cannot be booked online.

**Appointment buffer**:
The configurable time reserved after a service before the doctor can accept another appointment.

**Base price**:
The administrator-configured EGP price of a service (`services.price_egp`). NULL means the price is UNSET — the service is not bookable self-service until pricing is configured; it is never confused with `0`, which is a real (free) price.

**Price override**:
An optional per-doctor EGP price on a doctor/service eligibility pair (`doctor_services.price_egp`). NULL inherits the service base price.

**Effective price**:
The EGP amount a patient pays for one doctor/service pair: the override when set, otherwise the base price. Always computed server-side (a public `booking_price_quote` RPC), never by the browser.

**Price snapshot**:
The immutable per-service and total EGP amounts stored on a confirmed appointment at booking time. Later catalog or override edits never rewrite committed snapshots; a staff-changed service selection re-prices, time/doctor-only changes preserve them.

**Catalog pricing lock**:
The row lock protocol that makes quote revalidation atomic against admin price edits (`lock_catalog_pricing_rows`, issue #85). Every transaction touching effective prices takes `FOR UPDATE` on the price-bearing rows in one fixed order — doctor rows, then services rows by slug, then doctor_services rows by slug — and admin price writers lock a subset of the same schedule, so a committed edit and a booking can never interleave between a price read and the visit's committed write, and no deadlocks are possible.

**Waitlist request**:
A staff-or-patient request recorded when no suitable appointment time is available. It references a patient record, a requested doctor, one or more eligible services, and preferred dates and times, and never creates an appointment or reserves capacity. Staff move it through waiting, offered, booked, withdrawn, or expired; an **offered time is not a reservation** - contact is manual and the final visit is booked only through the normal atomic appointment path.

**Staff role**:
The server-authoritative capability level recorded on a staff member's roster row: `receptionist` or `administrator`. Decided only by an operator at provisioning; never self-registered or self-assigned.

**Receptionist**:
A staff member whose role covers the shared appointment workflow - the appointment roster, patient search, and appointment status changes - and nothing else.

**Clinic administrator**:
A staff member whose role covers everything a receptionist can do plus clinic administration: weekly hours, schedule exceptions, service durations and buffers, base service prices and per-doctor price overrides, and doctor/service eligibility.

**Patient record**:
A staff-only record containing a patient's booking contact details (full name, phone number, and optional email) and optional demographics (date of birth, gender), accompanied by administrative notes and contact logs (issue #46, ADR-0003). Strictly excludes clinical data, diagnoses, observations, or treatment plans.

**Patient profile draft**:
A staff copilot's editable proposal to create or update a patient contact profile. It has no database effect until a receptionist or administrator confirms in the staff page. Exact phone/email matches block a duplicate write; the staff API rechecks matches at confirmation.

**Patient profile audit**:
An append-only, staff-write-attributed record of a profile creation or update. It stores the patient reference, actor, action, changed field names, and time, but not before/after contact values or clinical data.

**Ambiguous match**:
A situation where a phone number matches existing patient records under a different name or matches multiple records. Ambiguous matches are never auto-merged; they require explicit staff review.

**Unmerged appointment**:
An appointment not yet linked to a patient record (such as legacy appointments). Remains unmerged until authorized staff explicitly reviews and confirms a clear match.

**Appointment notification**:
The server-authoritative record of one message the clinic owes a patient for one appointment - a **reminder**, due two hours before the visit starts, and a **feedback request**, due two hours after the visit's scheduled end. One of each per appointment, ever: duplicates are impossible at the storage layer. Rescheduling re-times a pending message; cancelling or revoking keeps the sent history. A reminder is deliverable only while the visit is still active; a feedback request only after staff mark the visit completed.

**Notification claim**:
The atomic worker step that takes ownership of a due, deliverable message so exactly one delivery program can send it. A failed delivery de-schedules a retry (the attempt count and next retry time live on the row) until attempts are exhausted; a crashed worker's claim expires and the row becomes claimable again.

## Feedback (issue #157; parent #156)

**Feedback submission**:
A patient's rating of a visit, submitted anonymously through the public feedback page — contact details (name, Egyptian mobile, optional email), required consent, and an overall 1–5 star rating. No sign-in; stored server-side with processing status `pending`.

**Feedback code**:
The readable reference of a feedback submission (`FB-` + Cairo year + eight characters from the unambiguous alphabet, issue #26 pattern). Allocated server-side for every insert path, unique and immutable at the storage layer; the patient copies it from the confirmation so the clinic can look the submission up later.

**Submission token**:
The client-generated idempotency key of a feedback submission. Stored SHA-256 hash-only with a unique index: a double-click or network retry with the same token inserts exactly one row and replays the committed answer. It grants no read or manage access — only staff can see submissions.

**Processing status**:
The delivery lifecycle of a feedback submission: `pending` at insertion, `sent`/`failed` once the analysis webhook delivery resolves (three bounded attempts with exponential backoff; a 2xx answer flips `sent`, exhaustion flips `failed`; an unconfigured webhook leaves the row `pending`), `analyzed` once results are written back (parent spec #156; the tracer stores `pending` only). Transitions are written server-side under the service role; the patient's success answer never depends on them.

**Visit details** (issue #159):
The visit context every feedback submission carries: the clinic-catalog **service** the patient received (chosen first), the **doctor** — restricted to doctors who offer that service per `doctor_services` — and the **visit date**, a Cairo-calendar day that defaults to today and is never in the future. Stored as the catalog's text keys (`service_slug`/`doctor_slug`) plus a real DATE; the write seam re-validates all three against the live catalog (activeness and eligibility), with `invalid_service`, `invalid_doctor`, `doctor_service_mismatch`, and `invalid_visit_date` as the safe verdicts.

**Base answers** (issue #160):
The six required questions every patient answers, stored under stable question IDs in the submission's `answers` jsonb — `staff_satisfaction`, `waiting_time`, `cleanliness`, `doctor_clear_helpful`, `recommend`, and `contact_requested`. Stored values are fixed English identifiers (e.g. `very_satisfied`, `yes_absolutely`, `probably_not`), never translated labels, so analysis stays language-independent; the displayed text is fully translated. Unknown question keys are refused; a missing or off-vocabulary answer is a per-question field code (`invalid_<question_id>`). `contact_requested` (whether management should reach the patient) is mirrored into its own boolean column for dashboard queries.

**Rating branch** (issue #161):
The rating-conditional set of questions a patient answers on top of the base answers, stored inside the same `answers` jsonb. One branch is active per overall rating: rating 4–5 is `positive` (optional `liked_most` free text), rating 3 is `neutral` (required multi-select `improvement_areas` plus optional `improvement_text`), and rating 1–2 is `negative` (required multi-select `problem_categories`, required `involved_party`, optional `involved_name`, and a required `problem_description` of at least 20 characters after cleanup). Branch answers use the same stable-identifier convention as the base answers. Keys of inactive branches are refused outright (`invalid_answers`) — switching the rating clears the previous branch's answers and omits them from the payload, so a stored row carries exactly the base keys plus at most the active branch's keys.

**Analysis webhook delivery** (issue #162):
The background POST of one freshly stored feedback submission to the clinic's analysis endpoint (configured server-side only: `FEEDBACK_ANALYSIS_WEBHOOK_URL` plus an optional auth header pair, the appointment/chat webhook pattern). The payload is the stored row rendered into the agreed contract — feedback code, stored timestamp, language, patient block, visit block with bilingual display names, overall rating, the stable-ID answers with inactive-branch keys absent, free text, contact-requested — sent with an `Idempotency-Key` of the feedback code so the receiving workflow can suppress redeliveries. Exactly one delivery attempt series per stored row: an idempotent replay never re-delivers.

**Satisfaction label** (issue #163):
The analysis pipeline's three-level verdict for one submission — `positive`, `neutral`, or `negative` — stored on the separate `feedback_analysis` row beside a `sentiment_score` (0–1), `issue_categories` (the shared seven-value area vocabulary), `issue_summary`, and a `severity` level (`none/low/medium/high/critical`). Written only by the service-role `record_feedback_analysis` callback RPC, which also flips the submission's processing status to `analyzed`.

**Feedback dashboard** (issue #164):
The staff panel's feedback tab, fed exclusively by the aggregate-only `feedback_dashboard` SECURITY DEFINER RPC (the reception-dashboard doctrine, issue #88): staff-role access re-verified on every call, raw submission and analysis tables stay deny-all even for staff sessions, and the browser receives aggregates only — overview metrics, per-doctor and per-service breakdowns with satisfaction distributions and top issue categories, issue analytics (category counts, severity breakdown, per-visit-day negative trend), and the recent-negative follow-up list. Negative means an analysis label of `negative`, or an unanalyzed row whose overall rating is 1–2. The filters (date range, service, doctor, rating, satisfaction label) combine server-side and apply to every tab.
