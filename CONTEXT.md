# CONTEXT â€” Clinic appointment booking

The application context: patients at the clinic choose a doctor, then a
service that doctor offers, then a real available time, and receive an
immediate, server-authoritative confirmation (ADR-0001). Staff manage
schedules and appointments through a restricted panel. Purpose, vocabulary,
and settled decisions below; the glossary holds the complete term list.

## Vocabulary (core terms; full list in [GLOSSARY.md](GLOSSARY.md))

- **Appointment** â€” a visit for a patient with a selected service, doctor,
  and date and time. Becomes a **confirmed appointment** once the time is
  reserved after an availability check; staff approval is not part of
  confirmation.
- **Schedule** â€” a doctor's **doctor availability**: recurring weekly hours
  plus date-specific **schedule exceptions** (leave, closure, adjusted
  hours). Doctors with no published availability are not bookable online.
- **Service duration / appointment buffer** â€” both must be explicitly
  configured per service; neither is ever assumed, defaulted, or coalesced.
  A service missing either cannot be booked online, and schedule rows that
  cannot be safely anchored stay flagged (`needs_reconciliation`) for staff.
- **Appointment ID / booking ID** â€” the appointment's random UUID plus its
  readable reference (issue #26), both collected by authenticated staff search
  (roster: Booking ID, Patient ID, name, phone, e-mail). A booking ID is
  **not** a public self-service key (issue #32): it commands no read and no
  manage for anonymous callers.
- **Self-service link** â€” a webhook-delivered link carrying the SHA-256-hashed
  self-service token; the token remains usable for viewing and eligible
  changes: rescheduling until the appointment starts, and patient
  cancellation until **3 hours** before it (issue #33; the superseded single
  24-hour cutoff is retired). Cancellation (public or staff) deletes
  all appointment link-token rows. The delivery channel is the
  clinic's own booking webhook (issue #7, [ADR-0008](docs/adr/0008-booking-webhook-delivery.md));
  the earlier e-mail-only channel is retired.
- **Verification recovery** â€” a patient who lost the link proves control of
  the booking's registered phone with a **verification code** (6 digits,
  hash-only storage, 10-minute single use, delivered as a direct-POST
  `verification.requested` event) and exchanges it for a **session token**
  (15-minute inactivity window renewed by every successful use, one
  appointment) that lookup/reschedule/cancel accept as an
  alternative credential, exactly one per request (issues #122â#126 and
  #132,
  [ADR-0009](docs/adr/0009-phone-verification-self-service-recovery.md));
  recovery only â booking creation stays verification-free.
- **Public chat voice** â€” the visitor chat starts an ElevenLabs conversation
  in the existing chat panel. `chat-voice-session` reads a separate
  `ELEVENLABS_CHAT_API_KEY` and `ELEVENLABS_CHAT_AGENT_ID` from Supabase,
  enforces exact allowed origins and bounded server-side rate limits, and
  returns only a short-lived signed URL. The API key is never sent to the
  browser; these secrets remain separate from the staff copilot credentials.
  Voice transcripts render in the chat, and closing the panel ends the session.
- **Patient record** â€” a staff-only record containing a patient's booking
  contact details (name, phone, email) and optional demographics (date of
  birth, gender), accompanied by append-only administrative notes and contact
  logs (issue #46, ADR-0003); contains no clinical data.
- **Multi-service appointment** â€” one visit may include multiple services
  offered by the selected doctor. It reserves one contiguous interval equal to
  the sum of each configured service duration and buffer; itemized snapshots â€”
  including each service's EGP price at booking time (issue #85) â€” preserve
  the booking while legacy single-service rows remain readable.

## Decisions that shape this context

- **Issue #182 (staff copilot patient profiles)** — the copilot may prepare an
  editable contact-profile draft and show exact phone/email matches, but never
  writes. A receptionist or administrator must explicitly confirm in the staff
  page; the authenticated API rechecks role, target, validation, and duplicate
  contacts atomically. Successful writes append an actor-attributed audit row
  with action and changed field names only.

- **Issue #184 (copilot waitlist + feedback summaries)** - the copilot may
  search the staff waitlist and prepare an editable draft (a new request, or
  offering a real available slot / withdrawing a request), but never writes;
  staff confirm in the page and each RPC rechecks `is_staff()` with actor
  attribution (`created_by`, `offered_by`, contact-log `staff_id`). Feedback
  and reception dashboard questions are answered from the existing aggregate,
  role-scoped RPCs only — the copilot payload never gains finance or
  administrator-only analytics fields.

- **Issue #185 (copilot administrator catalog)** - the copilot may search the
  administrator catalog (doctor profiles, services with duration/buffer/price,
  doctor/service eligibility with effective prices) and prepare editable
  drafts (doctor create/update, service create/update, eligibility add/price
  override change), but never writes; the administrator confirms in the page
  and each write re-runs the existing `admin_*` SECURITY DEFINER RPCs, which
  recheck `is_clinic_administrator()` server-side and append
  `clinic_admin_audit` rows attributed to the confirming administrator.
  Unset values stay explicit: a blank draft field is NULL (unpriced /
  unbookable), zero is a configured value (free price, no buffer), and an
  eligibility pair shows its effective price as override, inherited, or unset.

- **Issue #186 (copilot administrator schedule)** - the copilot may read a
  doctor's recurring weekly hours and dated schedule exceptions and prepare
  editable drafts (weekly-hours window add/remove, dated closure/leave or
  adjusted-hours exception set/remove), but never writes; the administrator
  confirms in the page and each write re-runs the existing
  `admin_add_weekly_hours`, `admin_delete_weekly_hours`,
  `admin_set_schedule_exception`, and `admin_delete_schedule_exception`
  SECURITY DEFINER RPCs, which recheck `is_clinic_administrator()`,
  revalidate time ranges, overlaps, exception rules, and doctor identity
  server-side, and append `clinic_admin_audit` rows attributed to the
  confirming administrator. Weekly drafts anchor to the searched snapshot so
  a removal reviews the exact stored window (weekday 0 = Sunday, strict
  Cairo-local HH:MM), a closure takes no time window while adjusted hours
  require `ends` after `starts`, and exception reasons stay within 500
  characters.

- **Issue #187 (copilot administrator finance and analytics)** - the copilot
  may answer administrator questions about clinic finance and analytics from
  the existing server-calculated reads, but is strictly read-only: it never
  computes, infers, or fabricates authoritative totals, and it never creates
  or modifies revenue, expense, or ledger entries. The
  `summarize_admin_finance` and `summarize_admin_kpis` tools call the
  `admin_clinic_analytics` and `admin_kpi_analytics` SECURITY DEFINER RPCs,
  which recheck `is_clinic_administrator()` per request so receptionists,
  patients, anonymous callers, and expired sessions stay denied server-side.
  Payloads keep the two amount families visibly separate — recorded ledger
  entries (ADR-0005, date-range-only filters) versus booked appointment
  values from price snapshots (#85) — carry the server filter note when the
  ledger scope differs from the applied filters, and include no
  patient-identifying details.

- **Issue #85 (doctor-specific service pricing)** â€” services gain an
  administrator-configured **base EGP price** (`services.price_egp`) and
  doctor/service pairs an optional **override**
  (`doctor_services.price_egp`); NULL means UNSET and is never free â€” self
  service booking refuses any selection whose effective price is unset
  (`price_not_set`) until pricing is configured. The effective price of a
  doctor/service pair is exactly
  `coalesce(override, base)`, computed SERVER-SIDE: a public
  `booking_price_quote` RPC is the only truth the discovery and booking
  surfaces display, and `book_appointment` revalidates the accepted total
  atomically â€” a changed amount answers
  `price_changed` with the fresh quote and NEVER books silently. The
  revalidation is serialized against concurrent admin price edits by a row
  lock protocol (`lock_catalog_pricing_rows`): every transaction that reads
  or fresh-stamps effective prices pins the price-bearing `services` and
  `doctor_services` rows FOR UPDATE in one global order â€” doctor rows, then
  services rows (slug asc), then doctor_services rows (slug asc) â€” which the
  admin price writers honor as a subset, so an edit either commits before
  the booking re-reads it (`price_changed`) or waits behind a committed
  snapshot; no deadlocks. Confirmed
  appointments persist immutable per-service and total snapshots
  (`appointment_services.price_egp`, `appointments.total_price_egp`); staff
  time/doctor-only changes preserve them verbatim while a changed selection
  re-prices. Pricing management joins the issue #69 doctrine: the same
  two-credential administrative boundary with field-allowlisted writes
  (`price_egp` on service create/update, optional price on eligibility
  create, and a dedicated `PATCH
  /v1/admin/doctor-services/{doctor}/{service}` that sets or clears one
  override without touching eligibility), all audited in
  `clinic_admin_audit`; eligibility listings expose the base, the override,
  and the effective price WITH its source (override/inherited/unset).
- **Issue #218 (service deposits and clinic payment method)** — each service
  has an optional administrator-configured `deposit_percentage` from 0 to
  100 with at most two decimal places; NULL means not configured and 0 is an
  explicit deposit exemption. Rates are service-level and do not change the
  existing service base or doctor override prices. The administrator configures
  one patient-facing payment method name, account/destination, and Arabic and
  English instructions in the clinic settings surface. These fields are public
  display data, never credentials; only the allowlisted fields appear in public
  clinic/service discovery. Settings and service changes go through
  administrator-authorized, audited RPCs. Deposit-required booking behavior
  and quote calculation are specified separately in #217 and implemented by
  later tickets.
- **Issue #86 (saved prices in patient and staff records)** â€” the patient's
  secure self-service appointment view, the shared staff appointment roster
  detail, and the staff patient record all show ONLY the immutable
  booking-time snapshots of issue #85 (`appointment_services.price_egp`,
  `appointments.total_price_egp`): the payloads read the stored amounts and
  no view re-quotes the catalog, so a later price edit can never rewrite what
  a visit cost. Legacy visits without snapshots keep NULL amounts and render
  an explicit unpriced/amount-unavailable state instead of any estimated
  figure (`get_patient_profile` was the only payload missing the fields and
  was re-created in
  `20261107010000_patient_history_price_records.sql`). Price display adds no
  clinical data to patient records and does not move the self-service token
  boundary: the booking reference alone still commands no read, and history
  stays reachable only through the delivered token link or staff access.
- **Issue #87 (interactive administrator analytics charts)** â€” the
  administrator analytics panel leads with responsive interactive charts
  (daily volume by status, booked value per day/doctor/service, doctor
  performance, service demand, ledger revenue/expenses/net) that respond to
  the Cairo date range, doctor, service, and appointment-status filters;
  displayed totals and the PDF/XLSX exports use the same filters. Every
  "booked" amount is read strictly from the immutable appointment-time
  snapshots of issue #85, while collected revenue, expenses, and net stay
  sourced only from the audited finance ledger with date-range-only
  semantics â€” the two money families carry distinct wording, colors, and
  export blocks, never inferred from each other. Charts ship readable
  tooltips, a collapsible exact-value table for touch and assistive
  technology, and explicit empty/loading/error states; all analytics reads
  stay administrator-only server-side (`admin_clinic_analytics` re-created
  in `20261108010000_admin_analytics_charts.sql` with the preserved output
  keys and the fail-closed role check first).
- **Issue #157 (feedback tracer: public bilingual submission)** — the first
  slice of the feedback feature (parent #156): a public, unauthenticated
  `/feedback` page where a patient submits name, Egyptian mobile (local or
  international spelling, normalized server-side to E.164 `+20…`), optional
  email, required consent, and an overall 1–5 star rating (labeled,
  keyboard-operable radios). Submissions go through the
  `feedback-submissions` Edge Function — strict unknown-field rejection,
  control-character stripping, length limits, and consent as a hard gate —
  into `feedback_submissions` via the SECURITY DEFINER `submit_feedback`
  RPC (granted to anon; the table's RLS is deny-all so anonymous callers
  can never read rows). Each submission carries a client-generated
  **submission token** stored hash-only: a retry with the same token
  inserts exactly one row and replays the committed answer. The readable
  **feedback code** (`FB-` + Cairo year + eight unambiguous characters)
  follows the issue #26 reference pattern — server-allocated by a BEFORE
  INSERT trigger, unique + format CHECK + immutability trigger, advisory-
  lock collision protocol. Rows store `pending` processing status; the
  analysis-webhook delivery is deliberately NOT part of the tracer, so an
  unconfigured webhook can never block the patient's success.
- **Issue #159 (feedback visit details)** — every feedback submission now
  carries its visit context: the patient picks the **service** first, then a
  **doctor** list filtered to doctors who offer that service
  (`doctor_services` eligibility, active entries only), then the
  **visit date** — a Cairo-calendar day defaulting to today that can never
  be in the future. The form's options come from the public catalog
  (anon-readable, active-only policies); `service_slug`/`doctor_slug` are
  the catalog's text keys, FK-referenced with `on delete restrict`, and
  `visit_date` is a real DATE column. Both gates re-validate: the Edge
  Function's pure validator checks slug shape and the Cairo future-date
  rule (injectable `todayCairo` for tests), and the widened
  `submit_feedback` RPC checks the LIVE catalog — service and doctor must
  exist and be active and the doctor must offer the service. Unknown and
  inactive catalog entries share one verdict (`invalid_service` /
  `invalid_doctor`) so existence never leaks; a doctor who does not offer
  the service is `doctor_service_mismatch`; a future or malformed day is
  `invalid_visit_date`.
- **Issue #160 (feedback base answers)** — every submission also carries
  the SIX REQUIRED BASE QUESTIONS keyed by stable question IDs in the
  `answers` jsonb column: `staff_satisfaction` (five levels),
  `waiting_time` / `cleanliness` (four levels each), `doctor_clear_helpful`
  (four options), `recommend` (five levels), and `contact_requested`
  (boolean). Stored values are the fixed English identifiers of the parent
  spec's agreed vocabulary, independent of display language — the handler
  exports `FEEDBACK_BASE_QUESTIONS` as the single vocabulary source and
  refuses any other key inside `answers` (`invalid_answers`); a missing or
  off-vocabulary answer is a per-question field code
  (`invalid_<question_id>`) both at the Edge Function and in the storage
  RPC. `contact_requested` is mirrored into its own boolean column for the
  dashboard's contact-request metrics. The optional comments step stores
  into `free_text` (trim + control-character strip, hard 1000-character cap
  in the validator, the RPC, and a CHECK constraint) with a live counter
  on the page; empty means null, never ''.
- **Issue #161 (feedback conditional rating branches and review step)** —
  the `answers` jsonb also carries the ACTIVE RATING BRANCH's answers, one
  branch per rating: rating 4–5 is the `positive` branch (optional
  `liked_most` free text); rating 3 is `neutral` (REQUIRED multi-select
  `improvement_areas` plus optional `improvement_text`); rating 1–2 is
  `negative` (REQUIRED multi-select `problem_categories`, REQUIRED
  `involved_party`, optional `involved_name`, and REQUIRED
  `problem_description` with a 20-character minimum AFTER cleanup). The
  multi-select vocabulary is one fixed seven-value list
  (`waiting_time/staff/doctor_communication/facilities/pricing/
  cleanliness/other`), shared by both branches; involved parties are
  `doctor/staff/reception/facilities/other`. The handler exports
  `FEEDBACK_BRANCH_QUESTIONS` (typed `text`/`single`/`multi` specs with
  `required`/`values`/`minLength`) and `ratingBranch` as the branch
  vocabulary source; the rating is validated BEFORE the answers, because
  requiredness and the allowed key set both depend on it. Keys of inactive
  branches are REFUSED (`invalid_answers`) rather than ignored — the
  frontend omits them from the payload entirely, so their presence is
  malformed input, and stored answer objects stay analysis-clean. Branch
  free texts share the `free_text` cleanup (trim, control-character strip,
  1000 cap; blank means omitted, never '' — a present-but-blank required
  text is a refusal, not an omission). The page swaps the branch on rating
  change and clears the previous branch's answers, pre-fills the involved
  doctor's name from the selected visit doctor, shows the name-or-role
  field only for staff/reception, and renders a bilingual review summary
  of every collected answer before consent; the submit button is disabled
  while submitting.
- **Issue #162 (feedback webhook delivery and processing status)** — after
  a FRESH insert (never an idempotent replay) the Edge Function delivers
  the stored submission to the clinic's analysis webhook and moves
  `processing_status`: `pending -> sent` on a 2xx answer, `pending ->
  failed` after the bounded retries (three attempts, exponential backoff,
  per-attempt timeout — a hung endpoint can never wedge delivery). The
  configuration follows the appointment/chat webhook pattern, entirely
  server-side env vars: `FEEDBACK_ANALYSIS_WEBHOOK_URL` plus the optional
  `FEEDBACK_ANALYSIS_WEBHOOK_AUTH_HEADER`/`_VALUE` pair (both or neither;
  a malformed URL or half-pair is a configuration error — the row stays
  `pending` and nothing is attempted, so an unconfigured webhook leaves
  the submission stored and the patient successful). Transient stored-row
  reads and status writes retry with bounded backoff; exhausted row reads
  are marked `failed`. The payload is built
  from the STORED row (a bounded-retry service-role read by feedback code): the
  agreed contract with `feedback_code`, `submitted_at`, `language`,
  `patient`, `visit` (identifiers plus bilingual display names — a
  lookup failure degrades to nulls, never blocks), `overall_rating`,
  `answers` (stable IDs, inactive-branch keys already absent from the
  stored object), `free_text`, `contact_requested`, and an
  `Idempotency-Key` header so the receiving workflow can suppress
  redeliveries. Delivery runs AFTER the patient's success answer (in the
  background under the edge runtime's `waitUntil`), the status write runs
  under the service role, and failures are logged with the feedback code
  and attempt counts only — never a name, phone, e-mail, or secret.
- **Issue #158 (feedback spam hardening)** — the public feedback endpoint
  runs TWO gates before any database call: a per-IP rate limiter reusing the
  existing DB fixed-window RPC `check_public_api_rate_limit` under the
  service role (five submissions per ten minutes by default, env-tunable
  via `FEEDBACK_RATE_LIMIT` / `FEEDBACK_RATE_LIMIT_WINDOW_SECONDS`; the
  client key is the SHA-256 of the gateway's `x-forwarded-for` and the
  `feedback-submissions` scope salt, so no IP is stored; a refused verdict
  is 429 `too_many_requests` with `retry-after`, and a limiter failure is a
  loud 503 rather than an open gate), and a honeypot: the hidden `website`
  field real users never see, so ANY non-empty value classifies the sender
  as a bot — answered with the same success shape but a null feedback code,
  storing nothing and calling nothing, not even the limiter. Requests
  without a forwarded IP are refused (`invalid_client`) rather than sharing
  one unbounded bucket.
- **Issue #164 (staff feedback dashboard)** — the staff panel's feedback tab
  reads ONLY through the aggregate-only SECURITY DEFINER RPC
  `feedback_dashboard` (the `reception_operational_dashboard` doctrine,
  issue #88): the raw `feedback_submissions` and `feedback_analysis`
  tables stay deny-all even for staff sessions, and the RPC re-verifies
  `is_staff()` on every call, returning the zeroed `forbidden` verdict to
  non-staff authenticated users. One server-side filtered row set (visit
  date window defaulting to the last 30 Cairo days, plus service, doctor,
  rating, and analysis-label filters that apply to EVERY tab) feeds five
  tabs: overview (total submissions, average rating, analyzed count,
  satisfaction rate = positive share of analyzed rows, contact-request
  rate), per-doctor and per-service breakdowns (submissions, average
  rating, satisfaction distribution, top issue categories), issue
  analytics (category counts over the shared seven-value area vocabulary,
  severity breakdown, per-visit-day negative trend), and the recent
  negative follow-up list (analysis label `negative`, or an unanalyzed
  row rated 1-2 — newest first, capped at ten, with severity, summary,
  and the contact-request highlight carrying the patient's phone). Rates
  round to four decimals server-side and render as percentages; inverted
  or oversized date ranges and off-vocabulary filters are refused
  (`invalid_date_range` / `invalid_rating` / `invalid_label`), never
  clamped. The frontend binding is the pure `src/lib/feedbackDashboard.ts`
  (Node-testable), the fetch seam rides `src/lib/clinicOperations.ts`, and
  the panel is `src/components/StaffFeedbackDashboard.tsx` wired as the
  staff-shared `feedback` tab in `Staff.tsx` (receptionists see it too).
- [ADR-0001 â€" Confirm available appointments online](docs/adr/0001-confirm-available-appointments-online.md):
  instant confirmation with per-doctor overlap prevention (30-minute grid,
  `Africa/Cairo` clock, 2-hour lead, 30-day horizon); each online or staff
  booking displays its booking ID (random UUID, readable reference since
  issue #26) for staff-assisted tracking, while public self-service runs
  solely through the secure webhook-delivered token link (issues #32 and #7,
  ADR-0008) with the
  patient cutoffs of issue #33 â€” rescheduling until the visit starts,
  cancellation until 3 hours before it; delivery remains independent of
  booking success;
  staff appointment changes are manual-notification-only.
- **Issue #2 (schedules & atomic availability)** â€” staff-only management via
  RLS; deterministic legacy-migration contract (recognized names mapped,
  unresolvable days closed via exceptions, unrecognized rows retained and
  flagged); anonymous users can only read the public catalog and generated
  slot listings.
- **Issue #210 (schedule exception impact confirmation)** — administrators
  prepare an actor-bound 15-minute preview before applying a date exception.
  The preview lists bookings whose full visit interval, including every
  service buffer, conflicts with the proposed hours using half-open interval
  boundaries. Confirmation rechecks the reviewed snapshot under booking
  locks; stale previews make no writes and require a fresh review. Only the
  reviewed appointments become `reschedule_required`; appointments are never
  moved or cancelled automatically. Patients may use their existing secure
  self-service link to reschedule or cancel, and staff can filter this status.
- **Issue #211 (schedule-disruption notices)** — each newly affected appointment
  gets one queue row per disruption cycle. The existing `notification-delivery`
  claim/report boundary returns a minimal event and secure self-service link;
  retries retain one `delivery_id` for n8n deduplication. Removing all causes
  before delivery cancels the notice; after a possibly delivered notice it
  queues a generic correction. Patient reschedule/cancel resolves the cycle
  without a correction. Reminder and feedback eligibility stays status-gated.
- **Issue #209 (schedule exception reconciliation)** — when an administrator
  narrows or removes an exception, only unresolved `reschedule_required`
  appointments are candidates for restoration. A visit returns to `confirmed`
  only when no remaining exception overlaps any part of its full interval;
  patient-rescheduled and cancelled visits are never overwritten. Each restore
  is recorded in the admin audit trail under the administrator who changed the
  exception, while the notification queue cancels an unsent notice or sends a
  generic correction after a notice may have been delivered. The legacy admin
  setter still refuses changes that newly affect active visits and reconciles
  unresolved visits after a harmless edit.
- **Issue #208 (secure resolution of disrupted appointments)** — a patient
  reaches the disruption through the same webhook-delivered self-service
  token link as any booking; the readable Booking ID and appointment UUID
  still authorize nothing. The self-service view reports
  `reschedule_required` with both actions open, and rescheduling offers only
  slots the availability system currently returns. `self_service_reschedule`
  revalidates hours, exception windows, alignment, lead time, horizon, and
  doctor/patient overlap under the appointment and doctor row locks, then
  moves the visit atomically back to `confirmed` without touching the
  immutable booking-time price snapshots. Patient cancellation keeps the
  existing 3-hour cancellation window and token-revocation discipline for
  disrupted visits too: inside the window the link reports no cancellation,
  the server refuses it, and staff follow-up remains; a successful cancel
  deletes the link and session rows. With no patient action the visit stays
  `reschedule_required`, remaining in the staff roster for follow-up; staff
  resolve it through the same authorized reschedule/cancel workflow, which
  re-checks `is_staff()` and the booking rules.
- **Issue #3 (patient booking confirmation & self-service)** â€” browser flow:
  doctor first â†’ eligible services â†’ real available times â†’ instant on-page
  confirmation; the booking webhook is fire-and-forget with a bounded
  budget; conflicts
  are retryable (patient chooses another time).
- **Issue #11 (two showcase staff roles)** â€” [ADR-0002](docs/adr/0002-two-showcase-staff-roles.md):
  operator-provisioned **receptionist** and **clinic administrator** roles,
  stored server-authoritatively on the roster and enforced by RLS
  (`is_clinic_administrator()` gates clinic administration; the shared
  `is_staff()` gate keeps both roles managing appointments). No
  self-registration into staff access and no role self-assignment; existing
  rows are backfilled as administrator once, while every future row must set
  its role explicitly.
- **Issue #15 (reusable patient records, historical)** â€” [ADR-0003](docs/adr/0003-reusable-patient-records.md):
  initial staff-only reusable patient records with booking contact details only (name,
  phone, email) guarded by RLS (`is_staff()`); phone as the primary search
  clue; explicit staff selection for ambiguous matches (never auto-merged);
  legacy appointments remain unmerged until staff reviews/confirms a match;
  public booking with an ambiguous phone match creates a separate record and
  surfaces a candidate review; anonymous visitors denied all read access.
  Phone formats are normalized on patient-record writes and before matching;
  booking transactions recheck identity under a per-phone lock (issue #48).
- **Issue #46 (patient CRM, waitlist & analytics)** â€” supersedes the contact-only
  scope of Issue #15 ([ADR-0003](docs/adr/0003-reusable-patient-records.md)):
  expands staff patient profiles with optional demographic fields (date of birth,
  gender), append-only administrative notes, and contact logs with audited staff
  authors, while strictly excluding clinical data. Adds a staff waitlist
  with preference filtering and manual contact workflows, and administrator-only
  clinic analytics covering appointment volumes and audited financial ledger
  totals.
- **Issue #47 (multiple services per appointment)** â€” every selected service
  must be active, configured with duration and buffer, and offered by the same
  doctor. The booking stores an ordered service snapshot, but reserves one
  contiguous interval for all service durations and buffers; the existing
  appointment-level overlap rules remain authoritative.
- **Issue #28 (filtered staff appointment roster)** â€” receptionists and
  administrators share one server-side roster seam
  (`staff_appointment_roster` RPC): the date window defaults to today in
  Africa/Cairo, date range / doctor / status / partial search (Booking ID,
  Patient ID, name, phone, e-mail) all combine at the database with bounded
  pagination and a stable filtered total; the browser never receives full
  appointment history to filter client-side. Status actions, staff RBAC, and
  anonymous restrictions are unchanged.
- **Issue #34 (reminder & feedback-request tracking)** â€” the clinic owes
  exactly **one reminder and one feedback request per appointment**, tracked
  as a row each in `appointment_notifications` with the message type, due
  time, status, sent time, creation time, attempt count, next retry time,
  and one business-safe diagnostic reason; a unique
  (appointment_id, type) index makes duplicates impossible at the storage
  layer, not by sender discipline. An `appointments` trigger holds the
  tracking rows to the visit's lifecycle on every scheduling path: a visit
  is tracked when it is active (pending/confirmed) and anchored
  (absolute start + configured duration), the reminder is due 2 hours
  before it and the feedback request 2 hours after its scheduled end;
  reschedule re-times still-pending rows transactionally (delivered history
  keeps its sent/scheduled times), cancellation revokes still-owed rows as
  non-deliverable with a safe reason, completion revokes only the reminder
  because completion is exactly the gate that makes feedback deliverable.
  The delivery program claims and reports through two service-role RPCs
  (`claim_appointment_notifications` / `report_appointment_notification`)
  with row-locked exclusivity, attempt counting, a stepped retry backoff,
  and a claim lease for crashed workers; reminders are deliverable only
  while a visit is still active, feedback requests only for completed
  visits. No patient-visible surface changes.
- **Issue #35 (WhatsApp delivery through n8n)** â€” [ADR-0004](docs/adr/0004-whatsapp-delivery-through-n8n.md):
   n8n is the delivery worker but holds **no Supabase service-role key and no
   table access**; it polls only the `notification-delivery` Edge Function â€”
   the narrow authenticated server boundary that holds server credentials
   internally and exposes exactly `claim` and `report` under the worker's
   shared token. The claim response carries only the fields needed to send
   (recipient phone, patient name, visit start); eligibility is re-checked at
   the boundary so a cancelled visit is never handed out as a reminder and a
   feedback request never before completion. Failures are reported as
   business-safe reason codes only (never raw provider error text), provider
   message ids are stamped on `sent` rows through their own service-role RPC,
   and retry/attempt limits stay in the database RPCs. The importable n8n
   workflow ships inactive with placeholders; provider credentials live only
   in n8n's credential store.
- **Issue #7 (booking webhook delivery)** —
  [ADR-0008](docs/adr/0008-booking-webhook-delivery.md): the confirmation
  e-mail channel is retired; confirmed patient bookings post best-effort
  appointment.created events to the clinic's own webhook. The event carries
  the booking reference, patient details, doctor/services, Cairo-local
  schedule and secure link. Successful patient or staff reschedules emit
  appointment.rescheduled with a fresh secure link and the same
  reschedule/cancellation cutoffs. Reschedule tokens are encrypted in the
  outbox until delivery succeeds and stored as hashes for access checks;
  previously delivered links remain valid. Cancellation deletes all
  appointment link-token rows. No n8n workflow is created by this repository.
- **Issues #122–#126 (verification-code self-service recovery)** â€”
  [ADR-0009](docs/adr/0009-phone-verification-self-service-recovery.md):
  phone-possession verification is adopted for **self-service recovery
  only** (a lost-link patient proves control of the booking's phone;
  creation stays verification-free per ADR-0001). Two service-role-only
  RPCs behind the public API edge function mint a hash-only 6-digit code
  (10-minute single use, 3 wrong attempts â 15-minute booking-wide lockout
  that also suppresses new requests, 1/60 s and 3/hour per-booking request
  caps, 20 req/min IP limit) delivered as a direct-POST
  `verification.requested` event â the queued-events path is rejected
  because its payloads persist in tables and the raw code must never sit
  in any table. The confirm exchange returns a **session token**
  scoped to exactly one appointment, and lookup/reschedule/cancel accept
  either credential, exactly one per request, with verdicts, envelopes,
  and cutoffs byte-identical under both (computed in one place in the
  self-service RPCs); a session-driven cancellation still deletes the
  long-token rows, and the change-event trigger records the hash of
  whichever credential the patient actually used.
- **Issue #132 (sliding self-service session)** — the #122–#126 addendum
  to [ADR-0009](docs/adr/0009-phone-verification-self-service-recovery.md):
  the session token's 15-minute window is anchored to the **most recent
  successful use**, not to the confirm instant — a successful lookup or
  reschedule renews it to a full 15 minutes, a failed attempt never does,
  the link-token branch never touches it, and a successful cancel is
  terminal for the session too (its rows die with the link-token rows, so
  nothing survives to poll a dead booking). `expires_in_seconds: 900`
  keeps its value, documented as the inactivity window; the verification
  code, lockout, and request caps are untouched.
- **Issue #49 (clinic finance ledger)** â€” [ADR-0005](docs/adr/0005-auditable-finance-ledger.md): administrators maintain an RLS-protected EGP ledger of collected revenue and paid expenses, dated in the Africa/Cairo business calendar. Revenue may reference an appointment; corrections preserve creator/creation time and stamp updater/time without changing appointment history. Receptionists and anonymous callers cannot access the ledger.
- **Issue #64 (public clinic discovery & availability API)** â€” [ADR-0006](docs/adr/0006-public-clinic-discovery-api.md): one read-only Edge Function (`public-clinic-api`) serves versioned `/v1` routes for doctors, services, clinic info, FAQs, and availability. Catalog and availability reads use the anon key so RLS stays the access authority, and each response is narrowed further to handler-side field allowlists, so ids, timestamps, patient or appointment data can never cross the boundary. Availability reuses `available_slots` unchanged (Cairo clock, published schedule, duration + buffer, 2-hour lead, 30-day horizon); method and route shape are rejected before the rate limiter so malformed paths never consume budget, while every accepted route request â€” including invalid query inputs â€” spends one rate-limit unit before query validation or data processing, and limiting is a Postgres fixed-window limiter (per-client via salted gateway `x-forwarded-for`, plus a global key) invoked with the function's own service-role credential â€” its EXECUTE privilege is granted to `service_role` only, so anonymous callers can never drive the counters directly â€” that fails closed with 503 if unreachable.
- **Issue #68 (administrator clinic settings API)** â€” [ADR-0007](docs/adr/0007-administrator-api-audience.md): the administrator-only `admin-clinic-api` Edge Function gates `GET/PATCH /v1/admin/clinic-settings` behind TWO independent credentials â€” the caller's Supabase access token re-verified server-side by SECURITY DEFINER RPCs, and the dedicated `ADMIN_API_AUDIENCE` Edge Function secret presented in the `x-admin-audience` header and compared in constant time â€” so a leaked access token alone can never change the clinic's public configuration. Updates are strictly field-allowlisted (unknown fields and out-of-bounds values refused, nothing partially applied), recorded in an append-only `clinic_settings_audit` table with the acting administrator and before/after values, and surfaced through the public discovery seam only when the row is published.
- **Issue #69 (administrator doctor, service & schedule API)** â€” the same `admin-clinic-api` function and the same two credentials now cover doctors (`/v1/admin/doctors[/{slug}]`), services (`/v1/admin/services[/{slug}]`), eligibility (`/v1/admin/doctor-servicesâ€¦`), and schedule administration (`/v1/admin/schedule/{doctor}/weekly-hoursâ€¦` and `â€¦/exceptionsâ€¦`). Everything runs through SECURITY DEFINER verdict RPCs on the `{ok, code}` pattern that re-verify `is_clinic_administrator()` server-side â€” the HTTP allowlist is defense in depth, never the access authority. Doctor/service puts are field-allowlisted with the slug as immutable identity; service duration/buffer re-validate on every write (`null` stays explicitly unbookable); weekly hours and exceptions use doctor-local `HH:MM` windows that feed the SAME `available_slots` computation patient booking uses. Because that generator emits one row per stored window, `admin_add_weekly_hours` refuses any same-doctor/same-weekday window that overlaps another under half-open intervals (`409 overlapping_window`, checked transactionally under the doctor row `FOR UPDATE` lock so concurrent additions cannot race; adjacency is allowed and exact duplicates keep `409 duplicate`) â€” keeping published slot starts unique without touching the availability SQL. Eligibility deletes are idempotent (removed-nothing answers `deleted: false`, not audited again) while exception deletes deny absent rows; all mutations record the acting administrator in the new append-only `clinic_admin_audit` table (admin-only select RLS, same doctrine as `clinic_settings_audit`).

## Code map

- `src/lib/onlineBooking.ts` â€” typed RPC bindings for booking/slots,
  self-service, patient records, staff actions; bilingual code-to-message map.
- `src/lib/bookingFlow.ts` â€” pure orchestration of the final booking step
  (confirmed outcome surfaces before the optional webhook event resolves).
- `src/lib/voiceCall.ts` — bilingual copy for the chat's in-panel ElevenLabs
  voice choice; session management stays in `src/components/ChatWidget.tsx`.
- `supabase/functions/chat-voice-session/` — origin-checked and rate-limited
  signed-session endpoint for the public visitor chat; its API key stays in
  Supabase Edge Function secrets.
- `src/pages/Booking.tsx`, `src/pages/AppointmentSelfService.tsx` â€” patient
  flows; `src/pages/Staff.tsx` â€” staff scheduling panel (role-aware:
  receptionists render the shared appointment & patient workflow, administrators
  the full administration set); the appointments tab renders the filtered,
  paged roster through `fetchStaffRoster` and opens
  `src/components/StaffAppointmentDetail.tsx` for the per-appointment detail
  (appointment + linked patient profile, existing staff actions reused).
- `src/components/AdminFinancePanel.tsx` â€” administrator-only revenue and
  expense ledger UI backed by the RLS-protected `clinic_finance_entries` table.
- `src/components/StaffDepositReviewPanel.tsx` â€” receptionist/admin queue for
  deposit-pending bookings; the locked `review_appointment_deposit` RPC confirms
  or cancels them, records review attribution, and adds one linked income entry
  only after approval (issue #220, ADR-0005 addendum).
- `supabase/functions/deposit-payment-review/` â€” secret-authenticated n8n
  payment-review callback; sender allowlisting remains in the trusted n8n
  workflow, while the function keeps service-role credentials server-side.
- `src/components/StaffPatientCrmPanel.tsx` â€” staff CRM panel (demographics,
  administrative notes, contact log, multi-service appointment history).
- `src/components/StaffWaitlistPanel.tsx` â€” staff waitlist management (preferences,
  slot offers, booking confirmation).
- `src/components/AdminAnalyticsPanel.tsx` â€” administrator-only analytics with
  interactive charts (issue #87) leading the report, PDF and XLSX export.
- `src/components/ChartKit.tsx` â€” dependency-free SVG chart kit (bar, line,
  donut) with tooltips, accessible exact-value tables, and bilingual labels.
- `src/lib/clinicOperations.ts` â€” typed RPC bindings for CRM, waitlist, and
  analytics operations.
- `src/lib/receptionDashboard.ts` â€” typed binding for the staff-shared
  receptionist operational dashboard (issue #88), aggregates only.
- `src/components/StaffReceptionDashboard.tsx` â€” staff operational dashboard
  panel (Cairo-today/upcoming counts, status breakdown, doctor workload,
  new/returning patient activity charts) reading the aggregate-only
  `reception_operational_dashboard` RPC; finance and admin analytics stay
  administrator-only (issues #49 and #52).
- `src/lib/clinicAnalyticsExport.ts` â€” deterministic export generation for PDF
  and spreadsheet reporting.
- `src/lib/feedback.ts` — typed seam to the feedback-submissions Edge
  Function (issue #157): client-generated idempotency token, submission
  marshal, demo-mode guard.
- `src/lib/feedbackDashboard.ts` — pure domain logic for the staff
  feedback dashboard (issue #164): filter marshaling into RPC arguments,
  the bilingual area-category labels, the accessible whole-dashboard
  summary, and rate formatting. Directly runnable under the Node 22 test
  runner.
- `src/components/StaffFeedbackDashboard.tsx` — the staff panel's feedback
  tab (issue #164): five inner tabs (overview / by doctor / by service /
  issues / recent negative) fed exclusively by the aggregate-only
  `feedback_dashboard` RPC, with the filters bar combining server-side
  across every tab and the contact-request highlight on the follow-up
  list.
- `src/pages/Feedback.tsx` — public bilingual (ar RTL / en LTR) feedback
  page: contact + consent + keyboard-accessible 1–5 star rating, then the
  copyable feedback-code confirmation; language persistence rides the
  site-wide `LanguageProvider` (`clinic-language`).
- `supabase/functions/feedback-submissions/` — the public feedback
  submission boundary (issue #157): allowlist validation, Egyptian mobile
  normalization, control-character stripping, consent gate; `handler.js`
  shared core (Node 22 unit-tested), `index.ts` the Deno entry.
- `tests/unit/feedback-submission.test.mjs` — the handler validation seam
  (rejections, normalization, one-RPC-call contract, idempotent replay
  mapping, safe failures).
- `tests/integration/feedback-submission.test.mjs` — deployed-surface
  proof (isolated stack): code format/uniqueness, one-row-per-token
  idempotency, anon RLS denial.
- `supabase/demo/setup-demo-clinic.mjs` â€" guarded operator provisioning of
  the showcase clinic, including the two showcase role accounts.
- `supabase/migrations/` â€” server-authoritative schema, RPCs, RLS, grants;
  includes the verification-recovery storage (issues #122â#126,
  ADR-0009): `appointment_verifications` (hash-only 6-digit codes,
  attempt counts, lockouts) and `appointment_sessions` (hash-only
  15-minute session tokens), both RLS-enabled with every grant revoked
  except service_role.
- `supabase/functions/appointment-webhook/` â€” deployment-only booking webhook
  Edge Function (issue #7, ADR-0008): one best-effort `appointment.created`
  POST per confirmed booking to the clinic's own WhatsApp workflow endpoint,
  with the single-use self-service token, fail-safe/idempotent delivery, and
  bounded timeout; also delivers the `verification.requested` event
  (issue #123, ADR-0009) as a direct POST â the raw code exists only inside
  the event, never in any queued table (`handler.js` is the shared,
  dependency-injected core run under Deno in production and under Node 22
  in unit tests).
- `supabase/functions/notification-delivery/` â€” the worker-facing
  notification delivery boundary (issues #35, #211 and #221): claim/report
  only, worker-token auth, eligibility re-check, deposit payment/reminder/
  review/outcome events, and stable at-least-once delivery IDs. Supabase Cron
  expires unpaid deposit bookings using database time; n8n remains the
  clinic-owned sender. `handler.js` is the shared core and `index.ts` the Deno
  entry.
- `supabase/functions/public-clinic-api/` â€” the public clinic API
  (issues #64 and #122–#126, ADR-0006 and ADR-0009): versioned `/v1`
  routes over doctors, services,
  clinic info, FAQs, and slot availability with field allowlists and
  Postgres-backed rate limiting; the verification-recovery routes:
  `POST /v1/appointments/verification/request`
  (indistinguishable `sent_if_found` envelope) and
  `POST /v1/appointments/verification/confirm` (code-to-session exchange),
  both driving their service-role-only RPCs; and the self-service
  lookup/cancel/reschedule routes accepting either credential
  (link token or session token, exactly one); `handler.js` shared core,
  `index.ts` the Deno entry.
- `supabase/functions/admin-clinic-api/` â€” the administrator-only clinic
  settings, doctor/service/catalog, and schedule API (issues #68 and #69,
  ADR-0007): `GET/PATCH /v1/admin/clinic-settings`, doctors/services
  create-list-update by slug, eligibility pairs, recurring weekly hours, and
  date-specific leave/closure/adjusted-hour exceptions â€” all behind the bearer
  token plus the administrator-audience secret, with strict field allowlists
  and the append-only `clinic_settings_audit` / `clinic_admin_audit` trails;
  `handler.js` shared core, `index.ts` the Deno entry.
- `docs/api/openapi.yaml`, `docs/api/curl-examples.md` â€” the `/v1` public
  API contract (OpenAPI 3.1) and runnable request examples.
- `supabase/n8n/appointment-whatsapp-delivery.workflow.json` â€” the importable
  n8n delivery workflow (schedule â†’ claim â†’ WhatsApp send â†’ report); imports
  inactive, no secrets, placeholder configuration.
- `docs/n8n/whatsapp-delivery-setup.md` â€” operator setup: secrets, credential
  binding, import/configuration, activation, safe verification.
- `tests/integration/` â€” API-boundary suites against an isolated Supabase
  stack (missing config fails the run; it is never a passing skip);
  `patient-booking-api.test.mjs` covers the deployed verification-recovery
  surface (issues #122â#126): request/confirm flow, indistinguishable
  envelopes, attempt lockout and request caps, hash-only code storage,
  credential equivalence and cutoff independence under the link token and
  session token, session expiry and single-appointment scoping.
- `tests/unit/` â€” Node 22 unit tests for the booking webhook handler
  (including the `verification.requested` delivery shape), the
  notification delivery boundary, the workflow definition, the public
  clinic API handler (including the verification routes and dual-credential
  body parsing), booking orchestration seam, the booking free-text
  cap mirror (client `maxLength` ↔ schema CHECK lockstep), and patient
  record helpers.
- Schedule-disrupted deposit appointments (#222) retain quote history and
  collected funds. Unpaid deadlines pause, and payment decisions require the
  active payment-cycle id. Patients must accept a server-revalidated quote
  for the same services with an available doctor before a replacement takes
  effect; remaining deposits get a new one-hour window. Existing deposits
  carry as credit, excess is settled manually, and collected income is never
  duplicated or automatically refunded.
