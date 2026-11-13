# Booking rollout: staff accounts, schedule entry, and booking webhook (issue #1)

> Demo/showcase setup for the fictional demo clinic is documented separately
> in [DEMO-SETUP.md](DEMO-SETUP.md). Real clinic onboarding starts here.

The booking feature is installed end to end but stays **disabled by design**
until the clinic's real data is entered. Nothing below touches project
credentials: secrets live in deployment configuration only.

## 1. Create staff accounts

Booking management (weekly hours, exceptions, durations, eligible
doctor/services, confirmed appointments) is restricted to authorized
employee accounts through staff-only Row Level Security. Every staff account
has a server-authoritative **role** (issue #11, see
[ADR-0002](../adr/0002-two-showcase-staff-roles.md)):

- **`receptionist`** — the shared appointment workflow only: the appointment
  roster, patient search, and appointment status changes.
- **`administrator`** — everything the receptionist can do, plus clinic
  administration: weekly hours, schedule exceptions, service durations and
  buffers, and doctor/service eligibility.

There is no self-registration into staff access and no way to self-assign a
role; role changes are operator work.

1. In the Supabase dashboard (Authentication → Users) invite/create an
   employee with their e-mail and a password. Accounts are regular Supabase
   Auth users.
2. Register the user as an employee (SQL editor, using the new user's id),
   choosing the role explicitly — it is never defaulted or inferred:

   ```sql
   -- Receptionist (front desk):
   insert into public.staff_members (user_id, display_name, role)
   values ('<auth-user-id>', 'Front Desk', 'receptionist')
   on conflict (user_id) do nothing;
   ```

   ```sql
   -- Clinic administrator (manages schedules, services, eligibility):
   insert into public.staff_members (user_id, display_name, role)
   values ('<auth-user-id>', 'Clinic Manager', 'administrator')
   on conflict (user_id) do nothing;
   ```

Rows that existed before this role was introduced are backfilled once as
`administrator`, preserving their prior access. New rows have no role default
and must set `receptionist` or `administrator` explicitly.

Without a `staff_members` row, signing in gives the account **no** access (and
the appointment panel stays empty). Remove access any time by setting
`is_active = false`; change who does what by updating `role` (each operator
action).

## 2. Enter the real schedule (enables automatic confirmation)

Sign in at the site's `/staff` route with a **clinic administrator** account
and enter (receptionist accounts see the appointment workflow only):

- **Each doctor's recurring weekly hours** ("Weekly Hours" tab; the
  administrator's). Doctors without published hours offer no online times
  because demo hours are not real.
- **Date-specific exceptions/closures** ("Schedule Exceptions" tab):
  full-day closures or reduced-hours days, with optional Arabic/English
  reason.
- **Service eligibility** ("Services & Durations" tab): which services each
  doctor offers online (`doctor_services`).
- **Service durations and post-service buffers** ("Services & Durations"
  tab). Both must be configured explicitly; neither is assumed. A service
  whose duration or buffer is left empty cannot be booked online, and no
  default is ever invented for the buffer.

The patient page then shows real availability: Africa/Cairo wall-clock times
in 15-minute increments, up to 30 days ahead, at least 2 hours' lead time,
with duration + buffer reserved per doctor. Independent doctors may hold
simultaneous bookings. The database enforces overlap prevention (exclusion
constraint), so two concurrent reservations for the same doctor can never
both succeed.

## 3. Configure the booking webhook (optional; clinic-owned WhatsApp workflow)

The confirmed-booking notification is delivered by the `appointment-webhook`
Supabase Edge Function, which POSTs a minimal booking event to a
**clinic-owned webhook endpoint** (see
`supabase/functions/appointment-webhook/README.md` and
[ADR-0008](adr/0008-booking-webhook-delivery.md)). The endpoint owner is the
clinic — typically the clinic's own WhatsApp workflow builder (e.g. an n8n
webhook node). **This repository ships no workflow**: the clinic builds,
imports, and activates its own workflow outside the repo, and supplies the
endpoint and its auth material AFTER implementation:

```bash
supabase functions deploy appointment-webhook
supabase secrets set \
  APPOINTMENT_WEBHOOK_URL='https://your-n8n-host/webhook/appointment-created' \
  APPOINTMENT_WEBHOOK_AUTH_HEADER='x-webhook-secret' \
  APPOINTMENT_WEBHOOK_AUTH_VALUE='<clinic-owned secret>' \
  PUBLIC_APP_URL='https://your-site-domain'
```

When retiring the old email delivery, remove the deployed
`appointment-confirmation` Edge Function and unset its `RESEND_API_KEY` and
`APPOINTMENT_EMAIL_FROM` secrets in the connected Supabase project. Removing
the source folder alone does not remove a function or secrets already deployed.

The secrets are never committed to this repository, written into client code,
or logged; the auth header and its value are optional but must be set
together.

Behavior note: every confirmed online or receptionist-created booking fires an event
(`appointment.created`), carrying a stable event ID, booking reference, patient name and
phone (e-mail only if the patient entered one), the doctor and itemized
services with bilingual display names, the Cairo wall-clock date/time, and
the secure self-service link (`/appointment/<token>`) for viewing,
rescheduling (until the visit starts), and cancelling (until **3 hours**
before the start — issue #33; rejected server-side inside that window).
Repeated or concurrent requests are suppressed where delivery is known to
have succeeded. The same stable ID is sent in the `Idempotency-Key` header so
the receiving workflow can deduplicate retries if an HTTP timeout leaves the
delivery result uncertain.

When the webhook is not configured, or a delivery fails, the booking **stays
confirmed**: the site shows the on-screen confirmation with the Booking ID,
and the patient is directed to contact the clinic by phone/WhatsApp for
changes. The raw self-service token only ever travels inside the webhook
event; only its SHA-256 hash is stored server-side. Cancelling the
appointment invalidates the link.

Delivery is fire-and-forget: neither the browser nor the booking APIs
lets a slow or failed delivery delay, undo, or fake a booking result.
Reschedules and cancellations (patient or staff) are delivered as
`appointment.rescheduled` / `appointment.cancelled` change events after the
operation succeeds, and since issue #166 a patient- or staff-initiated
reschedule event also carries a usable `self_service.url` plus the
reschedule/cancel cutoffs — the raw token is built at delivery time only and
is never stored or exposed anywhere else.

## 4. Privacy and access model

- Patient/appointment rows are never readable or writable by anonymous
  visitors; only staff accounts (via RLS) see them.
- The browser cannot insert appointments or set statuses directly; booking
  and status logic live in server-authoritative database functions and
  policies.
- Anonymous users can only read what is needed to choose a doctor, service
  and time: the public catalog and generated slot listings.
- Signed-in users gain staff powers only through an operator-provisioned
  `staff_members` row; the roster grants no write privilege, so nobody can
  register themselves as staff or self-assign a role (issue #11, ADR-0002).
