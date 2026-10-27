# Supabase Edge Function: appointment-confirmation

Sends the confirmation e-mail with a secure self-service link after a patient
successfully books an appointment. This is a deployment-only integration: the
raw self-service token is never exposed through the website's public API; it
is generated here, stored as a SHA-256 hash, and delivered only inside the
e-mail.

## Browser access (CORS / preflight)

The function answers `OPTIONS` preflight requests directly and returns
permissive CORS headers plus `Access-Control-Allow-Origin: *` on every
response, so `supabase.functions.invoke('appointment-confirmation', ...)`
works from the browser as part of the booking flow.

## Staff appointment changes are manual notification only

Staff reschedules, confirmations, and cancellations made in the staff panel
do **not** trigger any automatic e-mail. If the clinic changes a booking
through the staff panel, the employee notifies the patient by phone or
WhatsApp. E-mail is sent exactly once, right after a patient's own online
booking.

## Sender identity

The body is bilingual (Arabic/English) and contains the doctor and service
display names from the public catalog, the Cairo wall-clock date and time of
the visit, and the single token link.

## Required configuration (fail-safe)

This function is a no-op (returns `{ sent: false, reason: 'email_not_configured' }`)
when the following secrets are not configured, so a missing e-mail setup never
undoes a confirmed booking:

- `RESEND_API_KEY` — API key for the e-mail sender (e.g. Resend).
- `APPOINTMENT_EMAIL_FROM` — verified "from" address, e.g.
  `Clinic <appointments@your-domain.eg>`.
- `PUBLIC_APP_URL` — public website origin used to build the self-service
  link (`{PUBLIC_APP_URL}/appointment/{token}`).

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically by
the platform and must never be set manually in code.

## Abuse guard

The function only e-mails appointments whose `created_at` is within the last
10 minutes, so it cannot be replayed endlessly against arbitrary appointment
IDs.

## Setup

```bash
supabase functions deploy appointment-confirmation --no-verify-jwt=false
supabase secrets set RESEND_API_KEY=... APPOINTMENT_EMAIL_FROM='Clinic <appointments@your-domain.eg>' PUBLIC_APP_URL=https://your-site
```
