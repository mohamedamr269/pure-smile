# CONTEXT — Clinic appointment booking

The application context: patients at the clinic choose a doctor, then a
service that doctor offers, then a real available time, and receive an
immediate, server-authoritative confirmation (ADR-0001). This project is a
showcase, not a live clinic deployment. Its restricted panel has two demo
roles: receptionist and clinic administrator.

## Vocabulary (core terms; full list in [GLOSSARY.md](GLOSSARY.md))

- **Appointment** — a visit for a patient with a selected service, doctor,
  and date and time. Becomes a **confirmed appointment** once the time is
  reserved after an availability check; staff approval is not part of
  confirmation.
- **Schedule** — a doctor's **doctor availability**: recurring weekly hours
  plus date-specific **schedule exceptions** (leave, closure, adjusted
  hours). Doctors with no published availability are not bookable online.
- **Service duration / appointment buffer** — both must be explicitly
  configured per service; neither is ever assumed, defaulted, or coalesced.
  A service missing either cannot be booked online, and schedule rows that
  cannot be safely anchored stay flagged (`needs_reconciliation`) for staff.
- **Self-service link** — a token whose SHA-256 hash is stored server-side;
  the raw token is delivered by confirmation e-mail and never shown in the
  booking response or confirmation page. The link remains usable for viewing;
  eligible changes are limited to before the 24-hour cutoff, and cancellation
  invalidates the token.

## Decisions that shape this context

- **Patient records (first release)** — each patient has a reusable record
  with name and contact details plus linked appointment history; clinical
  history and staff notes are excluded. Phone number is the first matching
  clue. Staff review ambiguous matches. Existing appointments are not merged
  automatically; clear matches may be linked after staff review.
- **Staff access direction** — receptionists create, edit, and cancel
  appointments and search patient records. They may change patient contact
  details, doctor, service, and appointment time, subject to the
  server-authoritative availability check. The clinic administrator manages
  doctor records, schedules, clinic documents, and management dashboards.
- **Showcase account scope** — one receptionist account and one clinic
  administrator account are provisioned directly in Supabase Auth for the
  presentation. There is no public sign-up or in-product staff account
  administration. Multi-staff administration is outside this showcase scope.
- **Showcase staff and patient records spec** — [GitHub issue #8](https://github.com/mohamedamr269/clinic-connect-website/issues/8)
  describes the first implementation phase; analytics, document ingestion,
  and chatbot booking are separate later phases.
- **Delivery sequence** — first deliver booking operations and patient
  records; management analytics follow, then document ingestion and the
  booking-capable chatbot.

- [ADR-0001 — Confirm available appointments online](docs/adr/0001-confirm-available-appointments-online.md):
  instant confirmation with per-doctor overlap prevention (15-minute grid,
  `Africa/Cairo` clock, 2-hour lead, 30-day horizon); optional bilingual
  confirmation e-mail with a secure self-service link valid until 24 hours
  before the start; a failed or absent e-mail never undoes a confirmation —
  the patient contacts the clinic instead; staff appointment changes are
  manual-notification-only.
- **Issue #2 (schedules & atomic availability)** — staff-only management via
  RLS; deterministic legacy-migration contract (recognized names mapped,
  unresolvable days closed via exceptions, unrecognized rows retained and
  flagged); anonymous users can only read the public catalog and generated
  slot listings.
- **Issue #3 (patient booking confirmation & self-service)** — browser flow:
  doctor first → eligible services → real available times → instant on-page
  confirmation; e-mail is fire-and-forget with a bounded budget; conflicts
  are retryable (patient chooses another time).

## Code map

- `src/lib/onlineBooking.ts` — typed RPC bindings for booking/slots,
  self-service, staff actions; bilingual code-to-message map.
- `src/lib/bookingFlow.ts` — pure orchestration of the final booking step
  (confirmed outcome surfaces before the optional e-mail resolves).
- `src/lib/voiceCall.ts` — the chat's link-based ElevenLabs voice-call
  seam (issue #135): exact Milo Talk To URL, activation-only new-tab open,
  bilingual entry copy.
- `src/pages/Booking.tsx`, `src/pages/AppointmentSelfService.tsx` — patient
  flows; `src/pages/Staff.tsx` — staff scheduling panel.
- `supabase/migrations/` — server-authoritative schema, RPCs, RLS, grants.
- `supabase/functions/appointment-confirmation/` — deployment-only e-mail
  Edge Function (`handler.js` is the shared, dependency-injected core run
  under Deno in production and under Node 22 in unit tests).
- `tests/integration/` — API-boundary suites against an isolated Supabase
  stack (missing config fails the run; it is never a passing skip).
- `tests/unit/` — Node 22 unit tests for the e-mail handler and booking
  orchestration seam (mocked HTTP/functions; no network, no real e-mails).
