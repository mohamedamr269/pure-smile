# CONTEXT — Clinic appointment booking

The application context: patients at the clinic choose a doctor, then a
service that doctor offers, then a real available time, and receive an
immediate, server-authoritative confirmation (ADR-0001). Staff manage
schedules and appointments through a restricted panel. Purpose, vocabulary,
and settled decisions below; the glossary holds the complete term list.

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
- **Issue #11 (two showcase staff roles)** — [ADR-0002](docs/adr/0002-two-showcase-staff-roles.md):
  operator-provisioned **receptionist** and **clinic administrator** roles,
  stored server-authoritatively on the roster and enforced by RLS
  (`is_clinic_administrator()` gates clinic administration; the shared
  `is_staff()` gate keeps both roles managing appointments). No
  self-registration into staff access and no role self-assignment; existing
  rows are backfilled as administrator once, while every future row must set
  its role explicitly. Follow-up tickets split the remaining work: #14 for
  doctor profiles and availability, #15 for reusable patient records, and #16
  for receptionist appointment creation and changes.

## Code map

- `src/lib/onlineBooking.ts` — typed RPC bindings for booking/slots,
  self-service, staff actions; bilingual code-to-message map.
- `src/lib/bookingFlow.ts` — pure orchestration of the final booking step
  (confirmed outcome surfaces before the optional e-mail resolves).
- `src/pages/Booking.tsx`, `src/pages/AppointmentSelfService.tsx` — patient
  flows; `src/pages/Staff.tsx` — staff scheduling panel (role-aware:
  receptionists render the shared appointment workflow only, administrators
  the full administration set).
- `supabase/demo/setup-demo-clinic.mjs` — guarded operator provisioning of
  the showcase clinic, including the two showcase role accounts.
- `supabase/migrations/` — server-authoritative schema, RPCs, RLS, grants.
- `supabase/functions/appointment-confirmation/` — deployment-only e-mail
  Edge Function (`handler.js` is the shared, dependency-injected core run
  under Deno in production and under Node 22 in unit tests).
- `tests/integration/` — API-boundary suites against an isolated Supabase
  stack (missing config fails the run; it is never a passing skip).
- `tests/unit/` — Node 22 unit tests for the e-mail handler and booking
  orchestration seam (mocked HTTP/functions; no network, no real e-mails).
