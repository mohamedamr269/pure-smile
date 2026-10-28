# Booking rollout: staff accounts, schedule entry, and e-mail (issue #1)

> Demo/showcase setup for the fictional demo clinic is documented separately
> in [DEMO-SETUP.md](DEMO-SETUP.md). Real clinic onboarding starts here.

The booking feature is installed end to end but stays **disabled by design**
until the clinic's real data is entered. Nothing below touches project
credentials: secrets live in deployment configuration only.

## 1. Create staff accounts

Booking management (weekly hours, exceptions, durations, eligible
doctor/services, confirmed appointments) is restricted to authorized
employee accounts through staff-only Row Level Security.

1. In the Supabase dashboard (Authentication → Users) invite/create an
   employee with their e-mail and a password. Accounts are regular Supabase
   Auth users.
2. Register the user as an employee (SQL editor, using the new user's id):

   ```sql
   insert into public.staff_members (user_id, display_name)
   values ('<auth-user-id>', 'Front Desk')
   on conflict (user_id) do nothing;
   ```

Without a `staff_members` row, signing in gives the account **no** access (and
the appointment panel stays empty). Remove access any time by setting
`is_active = false`.

## 2. Enter the real schedule (enables automatic confirmation)

Sign in at the site's `/staff` route with the employee account and enter:

- **Each doctor's recurring weekly hours** ("Schedule" tab). Doctors without
  published hours offer no online times because demo hours are not real.
- **Date-specific exceptions/closures** ("Schedule" tab): full-day closures
  or reduced-hours days, with optional Arabic/English reason.
- **Service eligibility** ("Services" tab): which services each doctor offers
  online (`doctor_services`).
- **Service durations and post-service buffers** ("Services" tab). Both must be
  configured explicitly; neither is assumed. A service whose duration or
  buffer is left empty cannot be booked online, and no default is ever
  invented for the buffer.

The patient page then shows real availability: Africa/Cairo wall-clock times
in 15-minute increments, up to 30 days ahead, at least 2 hours' lead time,
with duration + buffer reserved per doctor. Independent doctors may hold
simultaneous bookings. The database enforces overlap prevention (exclusion
constraint), so two concurrent reservations for the same doctor can never
both succeed.

## 3. Configure confirmation e-mail (optional but recommended)

E-mail is delivered by the `appointment-confirmation` Supabase Edge
Function; see `supabase/functions/appointment-confirmation/README.md`. In
short:

```bash
supabase functions deploy appointment-confirmation
supabase secrets set \
  RESEND_API_KEY='<provider key>' \
  APPOINTMENT_EMAIL_FROM='Clinic <appointments@your-domain.eg>' \
  PUBLIC_APP_URL='https://your-site-domain'
```

Behavior note: patients' e-mail is **optional**. When an e-mail is present
and this function is configured, the patient receives the confirmation plus
a secure self-service link (`/appointment/<token>`) for rescheduling or
cancelling until **24 hours before** the start. When no e-mail is given, or
the e-mail setup is missing/failed, the booking **stays confirmed**, the site
shows the confirmation on screen, and the patient is directed to contact the
clinic by phone for changes. The raw self-service token is only sent by
e-mail; only its SHA-256 hash is stored server-side. The link can be used to
view the appointment, while changes are allowed only before the 24-hour
cutoff. Cancelling the appointment invalidates the link.

E-mail delivery is fire-and-forget on the site: the browser calls the Edge
Function after the booking is already confirmed and never lets a slow or
failed send delay, undo, or fake a booking result. Staff appointments
(reschedule/confirm/cancel in the panel) trigger **no** automatic e-mail —
employees notify patients manually by phone/WhatsApp.

## 4. Privacy and access model

- Patient/appointment rows are never readable or writable by anonymous
  visitors; only staff accounts (via RLS) see them.
- The browser cannot insert appointments or set statuses directly; booking
  and status logic live in server-authoritative database functions and
  policies.
- Anonymous users can only read what is needed to choose a doctor, service
  and time: the public catalog and generated slot listings.
