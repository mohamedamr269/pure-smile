# curl examples — clinic APIs (issues #64-#70)

## POST /api/v1/notification-delivery — n8n delivery worker

The authenticated worker uses this Vercel URL; Vercel preserves the POST body
and bearer header while proxying to Supabase. Set `N8N_DELIVERY_TOKEN` in the
n8n credential store. Never place it in a browser, patient-facing client, or
source repository.

```sh
DELIVERY_URL=https://pure-smile-clinic-egypt.vercel.app/api/v1/notification-delivery
DELIVERY_TOKEN='<N8N_DELIVERY_TOKEN>'

# Claim due notifications. Deposit bookings return event objects with a stable
# delivery_id; route by `event` and deduplicate before sending. An empty items
# array means nothing is due.
curl -sS "$DELIVERY_URL" -X POST \
  -H "Authorization: Bearer $DELIVERY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"op":"claim","limit":20}'

# Report a successful provider send. Use the returned item id and provider message id.
curl -sS "$DELIVERY_URL" -X POST \
  -H "Authorization: Bearer $DELIVERY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"op":"report","notification_id":"<notification-uuid>","ok":true,"reason":null,"message_id":"<provider-message-id>"}'
```

For a failed send, report `"ok":false` and an allowlisted safe `reason` such
as `provider_unavailable`; never send raw provider errors or patient data in
the reason field. The endpoint tracks notifications and authorizes the worker;
it does not send WhatsApp itself.

Deposit lifecycle events use this same queue and report contract: payment
instructions at booking, a patient reminder 30 minutes later, a minimal
payment-group review request, and approved/rejected/expired patient outcomes.
Each event has `notification_id` and stable `delivery_id` (same UUID) for
at-least-once retries. The payment-review group event contains booking
reference, patient name, doctor, amount, and deadline, but no patient phone.
Patient events include only the delivery phone and the booking-time payment
snapshot needed for the selected message. A scheduled Supabase database job
expires unpaid reservations at one hour using database time; n8n remains the
sender and must deduplicate by `delivery_id`. No workflow is created or
modified by the repository.

## Production base URL (canonical)

All route groups share ONE production base — the Vercel API gateway. Every
`/v1/...` path in the OpenAPI contract resolves by prefixing that base
unchanged:

```sh
BASE=https://pure-smile-clinic-egypt.vercel.app/api
STAFF_BASE=$BASE
STAFF_APPOINTMENT_BASE=$BASE
ADMIN_BASE=$BASE
```

The gateway routes each group to its Supabase Edge Function (Pure Smile
project ref `ctjexgtwgmubkhxvjuow`) while preserving the method, path
suffix, query string, request body, and caller auth headers
(`apikey`, `Authorization`, `x-admin-audience`, `Idempotency-Key`):

| Canonical URL prefix            | Proxied Edge Function     |
| ------------------------------- | ------------------------- |
| `/api/v1/staff/patients...`     | `staff-patient-api`       |
| `/api/v1/staff/appointments...` | `staff-appointment-api`   |
| unmatched `/api/v1/staff/...`   | `staff-appointment-api` (keeps unknown staff routes inside the staff boundary) |
| `/api/v1/admin/...`             | `admin-clinic-api`        |
| other `/api/v1/...` routes      | `public-clinic-api`       |

## Local/testing alternatives

Direct Edge Function URLs (bypassing the gateway) exist only for local and
testing work. Do not build integrations against them in production:

```sh
# Local Supabase stack (supabase start):
# BASE=http://127.0.0.1:54321/functions/v1/public-clinic-api
# STAFF_BASE=http://127.0.0.1:54321/functions/v1/staff-patient-api
# STAFF_APPOINTMENT_BASE=http://127.0.0.1:54321/functions/v1/staff-appointment-api
# ADMIN_BASE=http://127.0.0.1:54321/functions/v1/admin-clinic-api
```

On a hosted direct-function testing target the same substitutions apply
with `https://ctjexgtwgmubkhxvjuow.supabase.co/functions/v1/<function>`.

Public discovery and booking routes use the project's anon key and are
server-side rate limited (default 60 requests per client per minute). Secure
patient self-service routes require the patient's unguessable token; staff
routes require an active staff JWT; admin routes require an active admin JWT
plus the separate audience secret, as detailed below. Hosted requests send the
project's anon key as the gateway expects:

```sh
export ANON=<supabase anon key>
```

## Using the APIs from an agent (server-side integration & auth guide)

Call these endpoints from a trusted agent backend — never from a browser
except the patient-facing discovery, availability, and booking routes
(Staff, admin, and self-service-token routes are server-side only).
The canonical base `BASE = https://pure-smile-clinic-egypt.vercel.app/api`
serves every group; the named variables above are aliases for clarity.

Role boundaries and credentials:

- **Public patient routes (discovery, availability, booking):** require the
  project's public anon key only — it is not a secret and may appear in the
  browser. Send a stable, unique `Idempotency-Key` for each logical booking.
  The API is rate limited server-side; treat `429` as retry-later with
  `Retry-After`.
- **Secure patient token:** lookup, cancellation, and rescheduling require
  the unguessable token delivered inside the clinic's booking webhook event
  (the clinic forwards it to the patient over its own trusted channel);
  a Booking ID alone never authorizes access. Treat the token as a
  credential: keep it out of logs, prompts, and analytics, send it only in
  the JSON body (never a URL or query string), and stop using it once the
  appointment is cancelled or rescheduled (the token is invalidated after
  cancellation).
- **Staff JWT (receptionist):** obtain a Supabase access token through the
  application's staff sign-in flow and send it as
  `Authorization: Bearer $STAFF_ACCESS_TOKEN` with the anon key
  (`apikey: $SUPABASE_ANON_KEY`). Keep the token server-side (memory or a
  secret store, never localStorage); refresh it when it expires and discard
  it at sign-out. Do not use the service-role key for agent calls.
- **Admin JWT + audience:** admin routes require a valid administrator
  access token AND the dedicated `x-admin-audience` secret
  (`ADMIN_API_AUDIENCE`, configured via `supabase secrets set`); a
  compromised audience credential alone is still denied, and the database
  re-verifies the administrator role for every operation. Both credentials
  are server-side secrets: never expose them, the service-role key, or a
  database credential to a browser, model prompt, or patient.
- **Secret handling & rotation:** keep staff/admin access tokens as scoped,
  short-lived server-side session credentials and refresh them through
  Supabase Auth when they expire. Keep the audience credential in the
  Supabase Edge Function secret store and the trusted agent backend's secret
  store. Rotate it immediately after suspected compromise: set the same new
  value in both trusted environments using `supabase secrets set`, then
  resume requests with the matching `x-admin-audience` header. Never hard-code
  credentials into prompts, agent tool definitions, or client bundles.

Use the endpoint-specific descriptions and runnable request examples below as
the agent tool contract. Do not let an agent construct arbitrary URLs, SQL, or
database RPC names; expose only the operations and fields documented here,
through the canonical `api/v1` base.

---

## GET /v1/services — active (published) services

```sh
curl -sS "$BASE/v1/services" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

```json
{
  "ok": true,
  "code": null,
  "data": [
    {
      "slug": "teeth-cleaning",
      "name_ar": "تنظيف الأسنان",
      "name_en": "Teeth Cleaning",
      "description_ar": "تنظيف لطيف لإزالة الجير والبلاك والحفاظ على صحة اللثة.",
      "description_en": "A gentle cleaning to remove plaque and tartar and support healthy gums.",
      "duration_minutes": 45,
      "buffer_minutes": 10,
      "price_egp": 300,
      "deposit_percentage": 15,
      "pain_level": "painless",
      "icon": "Sparkles",
      "image_url": "https://images.pexels.com/photos/6502543/...&w=940"
    }
  ]
}
```

`created_at`, `is_active`, and any other internal column are never returned.
`price_egp` is the base EGP price. A `null` price means the service is not
bookable self-service until the clinic configures it — this is distinct from
`0`, which is a real (free) price. `deposit_percentage` is the optional
service-level rate: `null` means unconfigured, while `0` explicitly exempts
the service. It is independent of a doctor's price override.

---

## GET /v1/doctors — active doctors with eligible services

```sh
curl -sS "$BASE/v1/doctors" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

```json
{
  "ok": true,
  "code": null,
  "data": [
    {
      "slug": "dr-mariam-ahmed",
      "name_ar": "د. مريم أحمد",
      "name_en": "Dr. Mariam Ahmed",
      "specialty_ar": "تجميل وعلاج الأسنان",
      "specialty_en": "Cosmetic & Restorative Dentistry",
      "bio_ar": "تقدم خطط علاج مخصصة وتشرح خطوات العلاج للمريض.",
      "bio_en": "Creates personalized treatment plans and explains every step of care.",
      "years_experience": 12,
      "image_url": "https://images.pexels.com/photos/37272329/...&w=1000",
      "services": [
        {
          "slug": "teeth-cleaning",
          "name_ar": "تنظيف الأسنان",
          "name_en": "Teeth Cleaning",
          "icon": "Sparkles",
          "duration_minutes": 45,
          "pain_level": "painless",
          "price_egp": 300,
          "deposit_percentage": 15
        }
      ]
    }
  ]
}
```

Each service in a doctor's `services` list carries the effective EGP price
for THAT doctor: the doctor-specific override when one is set, otherwise the
service base price. `null` stays unset (not bookable self-service); `0` is a
real free price. `deposit_percentage` is configured per service, not per
doctor.

## GET /v1/doctors/{slug} — one doctor

```sh
curl -sS "$BASE/v1/doctors/dr-mariam-ahmed" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

Success: the same shape as one element of the list response.

Unknown or inactive doctor (never distinguished):

```json
HTTP 404
{ "ok": false, "code": "not_found" }
```

---

## GET /v1/clinic — published clinic information

```sh
curl -sS "$BASE/v1/clinic" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

```json
{
  "ok": true,
  "code": null,
  "data": {
    "name": "عيادات بيور سمايل لطب الأسنان",
    "name_en": "Pure Smile Dental Clinics",
    "tagline": "ابتسامتك تبدأ من هنا",
    "tagline_en": "Your smile starts here",
    "phone": "+20 10 18418390",
    "whatsapp": "201018418390",
    "email": "hello@clinicconnect.eg",
    "address": "شارع التسعين، التجمع الخامس، القاهرة الجديدة، مصر",
    "address_en": "90th Street, Fifth Settlement, New Cairo, Egypt",
    "map_embed_url": "https://maps.google.com/maps?q=New%20Cairo%2C%20Egypt&...&output=embed",
    "working_hours": [
      { "day": "السبت – الخميس", "dayEn": "Saturday – Thursday", "time": "10:00 ص – 10:00 م", "timeEn": "10:00 AM – 10:00 PM" },
      { "day": "الجمعة", "dayEn": "Friday", "time": "مواعيد بالحجز", "timeEn": "By appointment" }
    ],
    "socials": { "facebook_url": "https://www.facebook.com/PureSmileTestv01" }
  }
}
```

While the row is unpublished the endpoint answers the transient-safe
`403`-free failure, never internal details:

```json
HTTP 503
{ "ok": false, "code": "unavailable" }
```

---

## GET /v1/faqs — published FAQs

```sh
curl -sS "$BASE/v1/faqs" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

```json
{
  "ok": true,
  "code": null,
  "data": [
    {
      "question_ar": "ما هي مواعيد العمل؟",
      "question_en": "What are the clinic working hours?",
      "answer_ar": "نستقبل المرضى من السبت إلى الخميس 10:00 ص – 10:00 م، وأيام الجمعة بالحجز المسبق؛ التفاصيل المحدثة تظهر بجانب معلومات التواصل في الموقع.",
      "answer_en": "We welcome patients Saturday through Thursday, 10:00 AM – 10:00 PM; Fridays by appointment. Current details appear with the contact information on the website.",
      "display_order": 3
    }
  ]
}
```

Unpublished FAQs are excluded by RLS; the endpoint only ever sees published
ones.

---

## GET /v1/availability — bookable slots for a bounded date range

```sh
curl -sS "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026-11-04&to=2026-11-05" -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
```

```json
{
  "ok": true,
  "code": null,
  "data": {
    "doctor": "dr-mariam-ahmed",
    "services": ["teeth-cleaning"],
    "from": "2026-11-04",
    "to": "2026-11-05",
    "days": [
      {
        "date": "2026-11-04",
        "code": null,
        "slots": [
          { "start": "2026-11-04T08:15:00Z", "label": "10:15 AM" },
          { "start": "2026-11-04T08:30:00Z", "label": "10:30 AM" }
        ]
      },
      {
        "date": "2026-11-05",
        "code": "closed",
        "slots": []
      }
    ]
  }
}
```

Day `code` values (day-level only): `null` (slots listed), `closed`
(full-day schedule exception), `no_slots`, `out_of_range`.

`label` is the display value in Cairo local time (`h:mm AM/PM`); `start` is
the authoritative UTC instant to pass unchanged to booking or rescheduling.

### Invalid requests — safe codes, safe status

```sh
# Bad date format
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026/11/04&to=2026-11-05"
# -> HTTP 400  { "ok": false, "code": "invalid_date_format" }

# Reversed range
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026-11-05&to=2026-11-04"
# -> HTTP 400  { "ok": false, "code": "invalid_date_range" }

# Range longer than 7 dates
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026-11-04&to=2026-11-30"
# -> HTTP 400  { "ok": false, "code": "invalid_date_range" }

# Outside the 30-day horizon (same verdict as the availability RPC)
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2027-01-01&to=2027-01-02"
# -> HTTP 422  { "ok": false, "code": "out_of_range" }

# Service the doctor does not offer
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=root-canal&from=<today>&to=<today>"
# -> HTTP 422  { "ok": false, "code": "not_offered" }

# Too many services (> 6) or malformed slug
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=a,b,c,d,e,f,g&from=<today>&to=<today>"
# -> HTTP 400  { "ok": false, "code": "too_many_services" }

# Unknown query field is rejected, never ignored
curl -sS -i "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=<today>&to=<today>&debug=1"
# -> HTTP 400  { "ok": false, "code": "unknown_query_parameter" }
```

### Wrong method / route

```sh
curl -sS -i -X POST "$BASE/v1/services"
# -> HTTP 405  { "ok": false, "code": "method_not_allowed" }   (Allow: GET, OPTIONS)

curl -sS -i "$BASE/v2/services"
# -> HTTP 404  { "ok": false, "code": "not_found" }
```

### Rate limit

```sh
# Bounding happens server-side (Postgres fixed-window counters for the
# anonymous client bucket and one global bucket). When a window's budget is
# exhausted, every further request until the window ends answers 429.
curl -sS -i "$BASE/v1/services"
# -> HTTP 429
#    retry-after: 37
#    ratelimit-limit: 60
#    ratelimit-remaining: 0
#    { "ok": false, "code": "too_many_requests" }

---

## POST /v1/appointments/booking — create and confirm a patient booking

Use a stable, unique `Idempotency-Key` for one logical attempt. Reuse that
same value after a timeout or network retry; use a new value for a new choice
of slot. The API rechecks the slot atomically. Booking confirmation never
depends on the booking webhook: delivery failure only means the clinic
contacts the patient manually. The optional `total_price_egp` field carries
the quote total the patient accepted (see the services and doctors catalogs
for `price_egp`); the server revalidates it and never books a stale price.

```sh
curl -sS "$BASE/v1/appointments/booking" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: patient-flow-20261105-001" \
  -d '{
    "doctor": "dr-mariam-ahmed",
    "services": ["teeth-cleaning"],
    "start": "2026-11-05T08:15:00Z",
    "full_name": "Sara Mostafa",
    "phone": "+201001234567",
    "email": "sara@example.com",
    "total_price_egp": 300
  }'
```

Success returns `{ "ok": true, "code": null, "data": { "booking_reference": "85M5AMTS", "replayed": false, "total_price_egp": 300 } }`.
An identical retry returns the same reference and `replayed: true`. Reusing the
key with any changed field returns `409 idempotency_key_reuse`; a concurrent
booking conflict returns `409 conflict`. Invalid schedule selections answer
`422` with a machine code such as `too_soon`, `out_of_range`, `not_offered`,
`price_not_set` (no configured price for a selected service), or
`outside_hours`. If the accepted total disagrees with the current server-side
quote, the API answers `409 price_changed` with the fresh per-service `items`
and `total_price_egp`; the patient must review and reconfirm — the booking is
never made at a changed price silently.

## POST /v1/appointments/lookup — read through the secure patient token

The token is generated and mailed by the existing optional confirmation flow.
The readable Booking ID is for staff search and is never sufficient to access
or change a patient's booking. Tokens must be sent in the JSON body, never a URL.

```sh
curl -sS "$BASE/v1/appointments/lookup" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-the-booking-confirmation>"}'
```

The response contains a minimal appointment view; it omits the appointment
UUID, phone, administrative notes, and the token. The itemized `services`
carry the immutable per-service EGP snapshots (`price_egp`) as confirmed and
`total_price_egp` the confirmed total; later catalog edits never rewrite
them. A bad/expired token returns `404 not_found`.

Every self-service action also accepts the `session_token` minted by
`POST /v1/appointments/verification/confirm` instead of the link token —
exactly one of the two per request; sending both or neither is a `400`.
The session is activity-based: it stays valid 15 minutes from the most
recent **successful** use — every successful lookup or reschedule renews
the window to a full 15 minutes, a failed attempt never does, and 15
minutes of idle time ends it. A successful cancel ends the session
immediately. Verdicts and cutoffs are identical under either credential:
an expired or unknown session token answers the same `404 not_found`
class as an unknown link token, and the same server-side timing rules
apply no matter which credential was used.

```sh
curl -sS "$BASE/v1/appointments/lookup" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"session_token":"<session-token-from-the-verification-confirm>"}'
```

## POST /v1/appointments/reschedule — move a booking

```sh
curl -sS "$BASE/v1/appointments/reschedule" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-the-booking-confirmation>","start":"2026-11-06T08:30:00Z"}'
```

The server revalidates schedule, service duration and buffer, lead time,
horizon, and overlaps. A taken slot returns `409 conflict`; a start outside
the allowed schedule or booking window returns `422`.

## POST /v1/appointments/cancel — cancel a booking

```sh
curl -sS "$BASE/v1/appointments/cancel" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-the-booking-confirmation>"}'
```

Cancellation is allowed only more than three hours before the appointment.
Inside that cutoff the API returns `422 cutoff`; the secure token is invalidated
after cancellation.

## POST /v1/appointments/verification/request — ask for a phone verification code

A patient who lost the booking link can prove possession of the booking's
phone: the clinic's messaging workflow sends a 6-digit code to the registered
number. The answer is identical whether the reference exists or not, so a
reference can never be probed. Codes expire in 10 minutes and one booking
can ask at most once per 60 seconds (three per hour) — suppression is silent.

```sh
curl -sS "$BASE/v1/appointments/verification/request" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"booking_reference":"MRWSWKF2"}'
```

The response never contains the code, the phone, or any booking data — the
code travels only through the clinic's own messaging channel.

## POST /v1/appointments/verification/confirm — exchange the code for a session

A correct code returns a session token scoped to that one appointment,
valid 15 minutes from the most recent successful use: every successful
lookup or reschedule renews the window to a full 15 minutes (`900`
in `expires_in_seconds` is that inactivity window, not a lifetime from
this exchange), and a successful cancel ends the session immediately.
Wrong, expired, consumed, and locked-out exchanges all
answer the same envelope with the remaining-attempts count; the third wrong
attempt locks the booking's verification for 15 minutes (during a lockout
even the correct code is refused, identically). A confirmed code is spent —
replay never works.

```sh
curl -sS "$BASE/v1/appointments/verification/confirm" \
  -H "apikey: $ANON" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"booking_reference":"MRWSWKF2","code":"482913"}'
```

Success: `{ "session_token": "<random>", "expires_in_seconds": 900 }`.
Failure: `{ "error": "invalid_or_expired_code", "attempts_left": 2 }` with
HTTP 401.

## Staff patient records (issue #66)

Production base (canonical): `STAFF_BASE = $BASE = https://pure-smile-clinic-egypt.vercel.app/api`
(the gateway proxies `/api/v1/staff/patients...` to `staff-patient-api`).
For local/testing, set `STAFF_BASE` to the direct function URL
(`http://127.0.0.1:54321/functions/v1/staff-patient-api`, or the hosted
`https://ctjexgtwgmubkhxvjuow.supabase.co/functions/v1/staff-patient-api`).
Set `SUPABASE_ANON_KEY` to the project anon
key, and `STAFF_ACCESS_TOKEN` to the signed-in staff user's Supabase access
token.
Every route requires a Supabase access token belonging to an active
receptionist or clinic administrator. Use the project anon key as `apikey` and
the user's access token as the bearer token; never use a service-role key from
the client. `401 unauthorized` means the token is missing/invalid, and
`403 forbidden` means the authenticated account is not active staff.

### GET /v1/staff/patients — search

Search name, phone digits, e-mail, or partial Patient ID. A minimum of two
characters is required. Page size is 1–50 (default 20); offset is capped at
10,000. Results include booking-profile fields only.

```sh
curl -sS "$STAFF_BASE/v1/staff/patients?query=ABC&limit=20&offset=0" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
```

The response is `{ "data": { "items": [], "total": 0, "limit": 20, "offset": 0 } }`.
When multiple records match, the client must let staff select a record; search
does not merge or select records automatically. Errors include `400
invalid_query`, `400 invalid_pagination`, `401 unauthorized`, `403 forbidden`,
and `503 backend_unavailable`.

### GET /v1/staff/patients/contact-matches — exact duplicate check

Use this to show existing records while preparing a create/update draft. For an
update, pass the selected `exclude_patient_id` so the patient's own unchanged
contact details do not appear as a duplicate. The create or update request
rechecks atomically when staff confirms; this lookup alone does not reserve a
phone number or e-mail.

```sh
curl -sS "$STAFF_BASE/v1/staff/patients/contact-matches?phone=0123456789&email=sara%40example.com" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
```

For an update, append `&exclude_patient_id=<PATIENT_UUID>`. The response is
`{ "data": { "matches": [] } }` with only patient ID, Patient ID, name, phone,
and e-mail. Errors include `400 invalid_contact`, `400
unknown_query_parameter`, `401 unauthorized`, `403 forbidden`, `422
invalid_phone`/`invalid_email`, and `503 backend_unavailable`.

### POST /v1/staff/patients — create

```sh
curl -sS "$STAFF_BASE/v1/staff/patients" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"full_name":"Sara Example","phone":"0123456789","email":"sara@example.com"}'
```

Returns `201` and the new patient profile. Existing phone/e-mail matches return
`409 duplicate_contact` so staff can review the matching records instead of
creating a duplicate. Invalid fields return `422`; unsupported fields return
`400 unknown_field`.

### GET /v1/staff/patients/{patientId} — read profile

```sh
curl -sS "$STAFF_BASE/v1/staff/patients/a4ea0d63-208f-40a8-9e75-1611f659c5ae" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
```

Returns only Patient ID, name, phone, e-mail, date of birth, gender, and record
timestamps; it never returns notes, contact history, appointments, or clinical
data. A missing UUID returns `404 not_found`.

### PATCH /v1/staff/patients/{patientId} — update profile

Send only changed fields from `full_name`, `phone`, `email`, `date_of_birth`,
and `gender`:

```sh
curl -sS "$STAFF_BASE/v1/staff/patients/a4ea0d63-208f-40a8-9e75-1611f659c5ae" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"phone":"0123456789","email":null}'
```

Returns the updated allowlisted profile. Errors include `400 unknown_field` or
`empty_update`, `401 unauthorized`, `403 forbidden`, `404 not_found`, and
`422 invalid_name`, `invalid_phone`, `invalid_email`, `invalid_date_of_birth`,
or `invalid_gender`.

## Staff appointment management (issue #67)

Production base (canonical): `STAFF_APPOINTMENT_BASE = $BASE =
https://pure-smile-clinic-egypt.vercel.app/api` (the gateway proxies
`/api/v1/staff/appointments...` to `staff-appointment-api`). For
local/testing use the direct function URL
`http://127.0.0.1:54321/functions/v1/staff-appointment-api` (hosted:
`https://ctjexgtwgmubkhxvjuow.supabase.co/functions/v1/staff-appointment-api`).
Every request needs the
project anon key in `apikey` and an active receptionist or administrator's
Supabase access token in `Authorization`. Patient or anonymous tokens receive
`401`/`403`; these staff routes do not grant administrator-only operations.

### GET /v1/staff/appointments — bounded roster search

The default window is today in `Africa/Cairo`. Use both `date_from` and
`date_to` for a Cairo-local range, or `all_dates=true` only when the complete
history is needed. `query` supports partial Booking ID, Patient ID, name,
phone, or e-mail matching. `limit` is 1–100 (default 20); `offset` is capped
at 10,000.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments?date_from=2026-11-05&date_to=2026-11-07&doctor=dr-mariam-ahmed&status=confirmed&query=7KQ2&limit=20&offset=0" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
```

The response is `{ "data": { "items": [], "total": 0, "limit": 20, "offset": 0 } }`.
Each item carries the saved booking-time price snapshots: `total_price_egp`
for the visit total and a `price_egp` amount inside every `services` row
(both `null` only for legacy unpriced visits — the API never re-quotes
current catalog prices for history).
Errors include `400 invalid_date`, `invalid_status`, or `invalid_pagination`,
`401 unauthorized`, `403 forbidden`, and `503 backend_unavailable`.

### POST /v1/staff/appointments — create for a selected patient

`patient_id` is the patient-record UUID selected by staff. The API delegates
to the database transaction that validates service eligibility, working hours,
the Cairo booking window, doctor conflicts, and same-patient overlap.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "patient_id":"a4ea0d63-208f-40a8-9e75-1611f659c5ae",
    "doctor":"dr-mariam-ahmed",
    "services":["teeth-cleaning"],
    "start":"2026-11-05T08:15:00Z"
  }'
```

Success is `201` with `data.appointment.id` and its readable
`data.appointment.booking_reference`. A schedule or patient overlap returns
`409 conflict`; an invalid schedule selection returns `422` with a safe code
such as `too_soon`, `outside_hours`, or `not_offered`.

The voice copilot uses the same endpoint after showing a review draft. It sends
the server quote the receptionist accepted and a stable `Idempotency-Key` for
that draft. The database rechecks the quote while locking the price catalog;
if the amount changed it returns `409 price_changed` with a fresh quote and
does not create a visit. Staff must review and confirm the new amount. An
identical retry replays the original successful appointment instead of
creating a duplicate.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: copilot-draft-appointment-0123456789" \
  -d '{
    "patient_id":"a4ea0d63-208f-40a8-9e75-1611f659c5ae",
    "doctor":"dr-mariam-ahmed",
    "services":["teeth-cleaning"],
    "start":"2026-11-05T08:15:00Z",
    "quote_confirmed":true,
    "expected_total_price_egp":350
  }'
```

### POST /v1/staff/appointments/{appointmentId}/reschedule

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/reschedule" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"start":"2026-11-06T08:30:00Z"}'
```

Rescheduling recalculates the appointment interval and rechecks availability
atomically. It accepts pending, confirmed, or cancelled appointments and
confirms the appointment at the new time. Overlaps return `409 conflict`;
schedule/window refusals return `422`.

### POST /v1/staff/appointments/{appointmentId}/cancel

The JSON body may be omitted. For compatibility, an optional `reason` string
is accepted but currently is not persisted.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/cancel" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
```

Or provide the optional reason:

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/cancel" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Patient called the clinic"}'
```

This cancels a pending or confirmed appointment and returns
`{ "data": { "cancelled": true } }`. Cancelling an already completed or
cancelled appointment returns `422 invalid_status`.

### PATCH /v1/staff/appointments/{appointmentId}/status

Only `confirmed`, `cancelled`, and `completed` are accepted. To confirm or
reconfirm a booking, availability and overlap checks run inside the database.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/status" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"completed"}'
```

### POST /v1/staff/appointments/{appointmentId}/status — compatibility alias

`POST` is accepted for existing callers and has the same authorization,
validation, and response as `PATCH`. Use `PATCH` for new integrations.

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/status" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"completed"}'
```

## Administrator clinic settings (issue #68)

Production base (canonical): `ADMIN_BASE = $BASE =
https://pure-smile-clinic-egypt.vercel.app/api` (the gateway proxies
`/api/v1/admin/...` to `admin-clinic-api`). For local/testing use
`http://127.0.0.1:54321/functions/v1/admin-clinic-api` (hosted direct:
`https://ctjexgtwgmubkhxvjuow.supabase.co/functions/v1/admin-clinic-api`).
Set `SUPABASE_ANON_KEY` to the project anon
key, `ADMIN_ACCESS_TOKEN` to a signed-in active administrator's Supabase
access token, and `ADMIN_API_AUDIENCE` to the deployment's dedicated
administrator-audience credential.

Generate the audience credential once per environment and configure it as an
Edge Function secret (`supabase secrets set ADMIN_API_AUDIENCE=<value>`); use
placeholders everywhere else in these examples. The audience is checked with a
constant-time comparison; a missing or wrong value is a generic
`401 invalid_admin_audience`. Every route also requires the active
administrator access token: receptionists, patients, and inactive staff get
`403 forbidden` because the database re-verifies the role server-side, even if
they present the audience credential. Responses are field-allowlisted, and
every successful update is recorded in the audit trail with the acting
administrator and before/after values.

### GET /v1/admin/clinic-settings — read the settings

```sh
curl -sS "$ADMIN_BASE/v1/admin/clinic-settings" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": {
    "settings": {
      "name": "عيادات بيور سمايل لطب الأسنان",
      "name_en": "Pure Smile Dental Clinics",
      "tagline": "ابتسامتك تبدأ من هنا",
      "tagline_en": "Your smile starts here",
      "phone": "+20 10 18418390",
      "whatsapp": "201018418390",
      "email": "hello@clinicconnect.eg",
      "address": "شارع التسعين، التجمع الخامس، القاهرة الجديدة، مصر",
      "address_en": "90th Street, Fifth Settlement, New Cairo, Egypt",
      "working_hours": [
        { "day": "السبت – الخميس", "dayEn": "Saturday – Thursday", "time": "10:00 ص – 10:00 م", "timeEn": "10:00 AM – 10:00 PM" }
      ],
      "map_embed_url": "https://maps.google.com/maps?q=New%20Cairo&output=embed",
      "facebook_url": "https://www.facebook.com/PureSmileTestv01",
      "instagram_url": null,
      "twitter_url": null,
      "youtube_url": null,
      "payment_method_name": "InstaPay",
      "payment_method_account": "clinic@example",
      "payment_instructions_ar": "حوّل المبلغ إلى الحساب ثم احتفظ بإيصال التحويل.",
      "payment_instructions_en": "Transfer to the account and keep your receipt.",
      "is_published": true,
      "updated_at": "2026-11-04T12:00:00Z"
    }
  }
}
```

### PATCH /v1/admin/clinic-settings — update allowed fields

Send only the fields being changed from `name`, `name_en`, `tagline`,
`tagline_en`, `phone`, `whatsapp`, `email`, `address`, `address_en`,
`working_hours`, `map_embed_url`, `facebook_url`, `instagram_url`,
`twitter_url`, `youtube_url`, `is_published`, `payment_method_name`,
`payment_method_account`, `payment_instructions_ar`, and
`payment_instructions_en`. Payment fields are patient-facing text only, never
credentials; they may be `null` to clear them.

```sh
curl -sS "$ADMIN_BASE/v1/admin/clinic-settings" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{
    "whatsapp": "201018418390",
    "payment_method_name": "InstaPay",
    "payment_method_account": "clinic@example",
    "payment_instructions_ar": "حوّل المبلغ إلى الحساب ثم احتفظ بإيصال التحويل.",
    "payment_instructions_en": "Transfer to the account and keep your receipt.",
    "working_hours": [
      { "day": "السبت – الخميس", "dayEn": "Saturday – Thursday", "time": "10:00 ص – 10:00 م", "timeEn": "10:00 AM – 10:00 PM" },
      { "day": "الجمعة", "dayEn": "Friday", "time": "مواعيد بالحجز", "timeEn": "By appointment" }
    ],
    "is_published": true
  }'
```

The response is
`{ "data": { "settings": { ... }, "changes": [ { "field": "whatsapp", "before": "...", "after": "..." } ] } }`
with one entry per field that actually moved; sending identical values
succeeds with `"changes": []` and writes no audit row. Once `is_published` is
true the public `GET /v1/clinic` endpoint publishes the updated values.

### Error verdicts

```sh
# Missing or wrong audience credential (constant-time, generic code)
curl -sS -i "$ADMIN_BASE/v1/admin/clinic-settings" \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN"
# -> HTTP 401  { "error": { "code": "invalid_admin_audience" } }

# Patient/receptionist token: the database role check re-verifies server-side
# -> HTTP 403  { "error": { "code": "forbidden" } }

# Unsupported field is rejected, never ignored
curl -sS -i "$ADMIN_BASE/v1/admin/clinic-settings" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" -H "Content-Type: application/json" \
  -d '{"injected_column":"x"}'
# -> HTTP 400  { "error": { "code": "unknown_field" } }

# Out-of-bounds field value (nothing is applied)
curl -sS -i "$ADMIN_BASE/v1/admin/clinic-settings" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" -H "Content-Type: application/json" \
  -d '{"email":"not-an-email"}'
# -> HTTP 422  { "error": { "code": "invalid_email" } }
```

Other codes: `400 empty_update`/`invalid_body`, `401 unauthorized`,
`404 not_found`, `405 method_not_allowed`, `413 payload_too_large`,
`415 invalid_content_type`, `422 invalid_name`, `invalid_tagline`,
`invalid_address`, `invalid_phone`, `invalid_working_hours`, `invalid_url`,
`invalid_is_published`, and `503 backend_not_configured` when the audience
secret (or platform wiring) is missing on the deployment.

## Administrator doctors, services, and schedule (issue #69)

Same function and same credentials as the settings routes above (`$ADMIN_BASE`,
`$SUPABASE_ANON_KEY`, `$ADMIN_ACCESS_TOKEN`, `x-admin-audience:
$ADMIN_API_AUDIENCE`). Doctors and services are addressed by slug; every
mutation is validated server-side, applied atomically, and recorded in the
append-only audit trail with the acting administrator. Receptionist, patient,
and anonymous callers receive `403 forbidden` / `401 unauthorized` on ALL
routes below — at the HTTP boundary and again at the database RPC boundary.

### GET /v1/admin/doctors — list every doctor

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctors" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": [
    {
      "slug": "dr-mariam-ahmed",
      "name_ar": "د. مريم أحمد",
      "name_en": "Dr. Mariam Ahmed",
      "specialty_ar": "تقويم الأسنان",
      "specialty_en": "Orthodontist",
      "bio_ar": null,
      "bio_en": "Placeholder bio text.",
      "years_experience": 8,
      "image_url": "https://images.example/doctors/mariam.jpeg",
      "is_active": true
    }
  ]
}
```

Inactive doctors appear too — `is_active` is the flag the public catalog
filters on.

### POST /v1/admin/doctors — create a doctor

`slug`, `name_ar`, `name_en`, `specialty_ar`, and `specialty_en` are required.
Optional: `bio_ar`, `bio_en` (≤ 1000 chars), `years_experience` (0–80 or
`null`), `image_url` (absolute http(s) URL or `null`), `is_active`.

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctors" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{
    "slug":"dr-new-doctor",
    "name_ar":"د. جديد",
    "name_en":"Dr. New",
    "specialty_ar":"تجميل",
    "specialty_en":"Cosmetic Dentistry"
  }'
```

Success is `201` with `{ "data": { "doctor": { ... }, "changes": [ ... ] } }`.
A duplicate Slug is `409 duplicate`; a bad slug is `422 invalid_slug`; missing
required fields are `422 invalid_name_ar` etc.; unknown fields are
`400 unknown_field`.

### PATCH /v1/admin/doctors/{slug} — update one doctor

Send only the fields being changed. The Slug in the path IS the identity: it
can never be patched (`400 unknown_field` if you try). Setting
`"is_active": false` hides the doctor from the public catalog and stops new
bookability immediately.

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctors/dr-new-doctor" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"bio_en":"Updated bio text.","years_experience":5}'
```

Unknown doctors answer `404 not_found`.

### GET /v1/admin/services — list every service

```sh
curl -sS "$ADMIN_BASE/v1/admin/services" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": [
    {
      "slug": "teeth-cleaning",
      "name_ar": "تنظيف الأسنان",
      "name_en": "Teeth Cleaning",
      "description_ar": "تنظيف لطيف لإزالة الجير والبلاك.",
      "description_en": "A gentle cleaning to remove plaque and tartar.",
      "duration_minutes": 45,
      "buffer_minutes": 10,
      "pain_level": "painless",
      "icon": "Sparkles",
      "image_url": "https://images.example/teeth-cleaning.jpeg",
      "is_active": true
    }
  ]
}
```

`duration_minutes: null` means the service is explicitly unbookable until
staff configure it.

### POST /v1/admin/services — create a service

`slug`, `name_ar`, `name_en` are required. `duration_minutes` must be 1–1440
or `null`; `buffer_minutes` must be 0–1440 or `null`; `pain_level` is one of
`painless`, `mild`, `moderate`, or `null`; `icon` is a short label; URLs must
be absolute http(s).

```sh
curl -sS "$ADMIN_BASE/v1/admin/services" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{
    "slug":"teeth-whitening",
    "name_ar":"تبييض الأسنان",
    "name_en":"Teeth Whitening",
    "duration_minutes":60,
    "buffer_minutes":15,
    "pain_level":"mild"
  }'
```

Success is `201`. `422 invalid_duration`, `invalid_buffer`, or
`invalid_pain_level` for failing values; `409 duplicate` for an existing slug.

### PATCH /v1/admin/services/{slug} — update one service

```sh
curl -sS "$ADMIN_BASE/v1/admin/services/teeth-whitening" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"duration_minutes":45,"buffer_minutes":0,"is_active":true}'
```

### GET /v1/admin/doctor-services?doctor={slug} — eligibility pairs

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctor-services?doctor=dr-mariam-ahmed" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": {
    "doctor": "dr-mariam-ahmed",
    "eligibility": [
      {
        "service_slug": "teeth-cleaning",
        "service_name_ar": "تنظيف الأسنان",
        "service_name_en": "Teeth Cleaning",
        "service_is_active": true,
        "service_price_egp": 300,
        "override_price_egp": 350,
        "price_egp": 350,
        "price_source": "override"
      }
    ]
  }
}
```

The `doctor` query parameter is required; other query parameters are
`400 unknown_query_parameter`. Each row surfaces the service's base price,
the doctor-specific override (or `null` to inherit), the effective price,
and its source (`override`, `inherited`, or `unset`).

### POST /v1/admin/doctor-services — grant eligibility

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctor-services" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"doctor":"dr-mariam-ahmed","service":"teeth-whitening"}'
```

Success is `201`
`{ "data": { "doctor": "dr-mariam-ahmed", "service": "teeth-whitening" } }`.
The body accepts an optional `"price_egp": 350` to set a per-doctor price
override at creation; omit it (or send `null`) to inherit the service base
price. After this, the service appears on the doctor in the public
`GET /v1/clinic/doctors` catalog and becomes bookable for that doctor.
Repeating the same pair returns `409 duplicate`.

### DELETE /v1/admin/doctor-services/{doctor}/{service} — revoke eligibility

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctor-services/dr-mariam-ahmed/teeth-whitening" -X DELETE \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

Response: `{ "data": { "doctor": "...", "service": "...", "deleted": true } }`.
This operation is idempotent — an absent pair answers `deleted: false` (and
writes a second audit row only when something was actually removed).

### PATCH /v1/admin/doctor-services/{doctor}/{service} — set or clear one price override

```sh
curl -sS "$ADMIN_BASE/v1/admin/doctor-services/dr-mariam-ahmed/teeth-cleaning" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"price_egp":350}'
```

Response: `{ "data": { "doctor": "...", "service": "...", "row": {
"service_price_egp": 300, "override_price_egp": 350, "price_egp": 350,
"price_source": "override", ... }, "changes": [ ... ] } }`. The body must
carry exactly one field, `price_egp`: a non-negative EGP amount (at most two
decimals) sets the override, and explicit `null` clears it so the pair
inherits the service base price again. Clearing does NOT remove eligibility.
A no-op answers `changes: []` and writes no audit row.

### GET /v1/admin/schedule/{doctor}/weekly-hours — recurring windows

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/weekly-hours" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": {
    "doctor": "dr-mariam-ahmed",
    "weekly_hours": [
      { "id": "0f9db6c8-4dea-4de6-8b61-61f668c49b3a", "weekday": 0,
        "starts_at_local": "09:00", "ends_at_local": "17:00" }
    ]
  }
}
```

`weekday` is `0` (Sunday) through `6` (Saturday); times are Africa/Cairo
local `HH:MM`.

### POST /v1/admin/schedule/{doctor}/weekly-hours — add a window

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/weekly-hours" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"weekday":6,"starts_at_local":"10:00","ends_at_local":"14:00"}'
```

Success is `201` with the full weekly snapshot (`data.weekly_hours`).
`ends_at_local` must be strictly after `starts_at_local` (`422
invalid_window`); anything but `HH:MM` is `422 invalid_time`; weekday outside
0–6 is `422 invalid_weekday`. A window that crosses any existing window for
the same doctor and weekday is refused transactionally (`409
overlapping_window`); an exact duplicate is `409 duplicate`. Windows that
merely touch (e.g. `09:00-10:00` and `10:00-12:00`) are allowed — half-open
intervals — and the refused call inserts nothing and writes no audit row. The
published bookable-slot grid (same `available_slots` the booking API uses)
reflects the window immediately and keeps unique slot starts.

### DELETE /v1/admin/schedule/{doctor}/weekly-hours/{id} — remove a window

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/weekly-hours/0f9db6c8-4dea-4de6-8b61-61f668c49b3a" -X DELETE \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

Response: `{ "data": { "doctor": "dr-mariam-ahmed" } }`. Unknown windows are
`404 not_found`; a non-UUID id is `422 invalid_id`.

### GET /v1/admin/schedule/{doctor}/exceptions — date-specific overrides

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/exceptions" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

```json
{
  "data": {
    "doctor": "dr-mariam-ahmed",
    "exceptions": [
      { "id": "8e9fb6c8-4dea-4de6-8b61-61f668c49b3a", "exception_date": "2026-06-18",
        "kind": "closed", "starts_at_local": null, "ends_at_local": null,
        "reason_ar": "إجازة", "reason_en": "Approved leave" }
    ]
  }
}
```

### PUT /v1/admin/schedule/{doctor}/exceptions/{date} — preview one day

Replacement semantics for one doctor-day: `kind: closed` closes the whole day
(leave, public holiday — no window fields allowed) and removes that day's
bookable slots entirely; `kind: hours` requires BOTH window fields and
replaces the recurring window for that date. An existing row on the date will
be replaced only after explicit confirmation. This first call does not change
the schedule. It returns the affected bookings whose complete visit interval
(including service buffers) conflicts with the proposed hours, using
half-open interval boundaries. The preview is bound to the administrator and
expires after 15 minutes.

```sh
# Preview approved leave — the whole day is closed
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/exceptions/2026-06-18" -X PUT \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"kind":"closed","reason_en":"Approved leave","reason_ar":"إجازة"}'
```

Example preview response:

```json
{"data":{"preview":{"id":"65b06d3e-b77e-4f4f-9edc-855ca970991b","expires_at":"2026-06-18T09:15:00Z"},"exception":{"doctor":"dr-mariam-ahmed","exception_date":"2026-06-18","kind":"closed","reason_en":"Approved leave","reason_ar":"إجازة"},"affected":[{"id":"7da2d815-85cc-4c58-92a9-0389a43f92c0","booking_reference":"ABC23XYZ","status":"confirmed","full_name":"Example Patient","starts_at":"2026-06-18T10:00:00Z","ends_at":"2026-06-18T10:45:00Z","services":[{"service":"teeth-cleaning","duration_minutes":30,"buffer_minutes":5}]}]}}
```

### POST /v1/admin/schedule/{doctor}/exceptions/{date}/confirm — confirm preview

Review the affected list before this call. If the snapshot changed since the
preview, the API returns `409 stale_preview` and a fresh preview; no schedule
or appointments are changed. Review and confirm the new preview explicitly.
On success, the schedule exception is applied atomically, only listed
appointments become `reschedule_required`, and the acting administrator is
recorded in the audit trail. The system never moves or cancels appointments
automatically.

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/exceptions/2026-06-18/confirm" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"preview_id":"65b06d3e-b77e-4f4f-9edc-855ca970991b"}'
```

Success response: `{ "data": { "exception": { ... }, "affected_count": 1 } }`.

```sh
# Preview adjusted hours — the short window replaces normal hours after confirmation
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/exceptions/2026-06-18" -X PUT \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{"kind":"hours","starts_at_local":"10:00","ends_at_local":"14:00"}'
```

`422` codes: `invalid_date` (not a real calendar date, e.g. 2026-02-30),
`invalid_kind`, `invalid_time`, and `invalid_window` (a window with a `closed`
day, an `hours` day without both fields, or `ends_at_local <=
starts_at_local`). Unknown doctor is `404 not_found`.

### DELETE /v1/admin/schedule/{doctor}/exceptions/{date}

```sh
curl -sS "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/exceptions/2026-06-18" -X DELETE \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE"
```

Response: `{ "data": { "doctor": "dr-mariam-ahmed", "exception_date":
"2026-06-18" } }`. The recurring weekly schedule applies to that date again.
An absent exception is `404 not_found`.

### Schedule effects and role denials

```sh
# Confirm the change through the public seam patients actually use
curl -sS "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026-06-18&to=2026-06-18" \
  -H "apikey: $SUPABASE_ANON_KEY"
# -> the closed day reports data.days[].code == "closed" and slots == []

# Receptionist/patient/admin-audience-less callers are denied everywhere
curl -sS -i "$ADMIN_BASE/v1/admin/schedule/dr-mariam-ahmed/weekly-hours" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $RECEPTIONIST_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" -H "Content-Type: application/json" \
  -d '{"weekday":6,"starts_at_local":"10:00","ends_at_local":"14:00"}'
# -> HTTP 403  { "error": { "code": "forbidden" } }
```

Other codes: `400 empty_update`/`invalid_body`/`unknown_field`,
`401 unauthorized`, `404 not_found`, `405 method_not_allowed`,
`409 duplicate`/`overlapping_window`, `413 payload_too_large`,
`415 invalid_content_type`,
`422 invalid_slug`/`invalid_name_ar`/`invalid_name_en`/`invalid_specialty_ar`/
`invalid_specialty_en`/`invalid_bio_ar`/`invalid_bio_en`/
`invalid_years_experience`/`invalid_image_url`/`invalid_is_active`/
`invalid_description_ar`/`invalid_description_en`/`invalid_duration`/
`invalid_buffer`/`invalid_pain_level`/`invalid_icon`/`invalid_weekday`/
`invalid_time`/`invalid_window`/`invalid_date`/`invalid_kind`/
`invalid_reason`/`invalid_id`, and `503 backend_not_configured` when the
audience secret (or platform wiring) is missing on the deployment.

### POST /v1/deposit-payment-review

Use this server-to-server endpoint from the clinic-owned n8n payment workflow
after the payment staff sender has passed n8n's allowlist check. Store the same
high-entropy secret as the Supabase Edge Function secret
`DEPOSIT_PAYMENT_REVIEW_SECRET` and an n8n credential; do not use an anon key,
administrator JWT, or service-role key here. `reviewer_identity` must be
derived by the trusted workflow from the verified sender, not accepted as a
free-form patient value.

```sh
curl -sS "$BASE/v1/deposit-payment-review" -X POST \
  -H "Content-Type: application/json" \
  -H "x-deposit-review-secret: $DEPOSIT_PAYMENT_REVIEW_SECRET" \
  -d '{"booking_reference":"ABCD2345","decision":"approved","reviewer_identity":"payment-staff-1","deposit_payment_cycle_id":"11111111-1111-4111-8111-111111111111"}'
```

Use `decision: "rejected"` to reject the deposit and cancel/release the
appointment. The first database-serialized terminal decision wins; an exact
repeat is safe and idempotent, while a conflicting decision returns `409`.
Approval confirms the appointment and creates one linked `appointment_deposit`
revenue entry. The endpoint never refunds money. Expired or disrupted bookings
cannot be approved through this route. The authenticated staff panel uses the
database RPC directly and does not use this server-to-server secret.
The scheduled 30-minute reminder and automatic deadline worker belong to
issue #221; this review endpoint still enforces expiry if a decision arrives
after the deadline before that worker has run.
