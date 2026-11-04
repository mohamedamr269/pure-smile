# curl examples — clinic APIs (issues #64-#68)

Base URL on a local stack (edge functions are served when the API is up):

```sh
BASE=http://127.0.0.1:54321/functions/v1/public-clinic-api
```

On a hosted project:

```sh
BASE=https://<project-ref>.supabase.co/functions/v1/public-clinic-api
```

All routes are unauthenticated and
server-side rate limited (default 60 requests per client per minute).
Hosted deployments still expect the project's anon key to reach the
function; send it as the gateway expects:

```sh
export ANON=<supabase anon key>
```

---

## GET /v1/services — active (published) services

```sh
curl -sS "$BASE/v1/services" -H "Authorization: Bearer $ANON"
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
      "pain_level": "painless",
      "icon": "Sparkles",
      "image_url": "https://images.pexels.com/photos/6502543/...&w=940"
    }
  ]
}
```

`created_at`, `is_active`, and any other internal column are never returned.

---

## GET /v1/doctors — active doctors with eligible services

```sh
curl -sS "$BASE/v1/doctors" -H "Authorization: Bearer $ANON"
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
          "pain_level": "painless"
        }
      ]
    }
  ]
}
```

## GET /v1/doctors/{slug} — one doctor

```sh
curl -sS "$BASE/v1/doctors/dr-mariam-ahmed" -H "Authorization: Bearer $ANON"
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
curl -sS "$BASE/v1/clinic" -H "Authorization: Bearer $ANON"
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
    "phone": "01558629998",
    "whatsapp": "201558629998",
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
curl -sS "$BASE/v1/faqs" -H "Authorization: Bearer $ANON"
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
curl -sS "$BASE/v1/availability?doctor=dr-mariam-ahmed&services=teeth-cleaning&from=2026-11-04&to=2026-11-05" -H "Authorization: Bearer $ANON"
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
          { "start": "2026-11-04T08:15:00Z", "label": "10:15" },
          { "start": "2026-11-04T08:30:00Z", "label": "10:30" }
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
of slot. The API rechecks the slot atomically. Email is optional, and sending
the confirmation email never determines whether the appointment is confirmed.

```sh
curl -sS "$BASE/v1/appointments/booking" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: patient-flow-20261105-001" \
  -d '{
    "doctor": "dr-mariam-ahmed",
    "services": ["teeth-cleaning"],
    "start": "2026-11-05T08:15:00Z",
    "full_name": "Sara Mostafa",
    "phone": "+201001234567",
    "email": "sara@example.com"
  }'
```

Success returns `{ "ok": true, "code": null, "data": { "booking_reference": "85M5AMTS", "replayed": false } }`.
An identical retry returns the same reference and `replayed: true`. Reusing the
key with any changed field returns `409 idempotency_key_reuse`; a concurrent
booking conflict returns `409 conflict`. Invalid schedule selections answer
`422` with a machine code such as `too_soon`, `out_of_range`, `not_offered`,
or `outside_hours`.

## POST /v1/appointments/lookup — read through the secure patient token

The token is generated and mailed by the existing optional confirmation flow.
The readable Booking ID is for staff search and is never sufficient to access
or change a patient's booking. Tokens must be sent in the JSON body, never a URL.

```sh
curl -sS "$BASE/v1/appointments/lookup" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-confirmation-email>"}'
```

The response contains a minimal appointment view; it omits the appointment
UUID, phone, administrative notes, and the token. A bad/expired token returns
`404 not_found`.

## POST /v1/appointments/reschedule — move a booking

```sh
curl -sS "$BASE/v1/appointments/reschedule" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-confirmation-email>","start":"2026-11-06T08:30:00Z"}'
```

The server revalidates schedule, service duration and buffer, lead time,
horizon, and overlaps. A taken slot returns `409 conflict`; a start outside
the allowed schedule or booking window returns `422`.

## POST /v1/appointments/cancel — cancel a booking

```sh
curl -sS "$BASE/v1/appointments/cancel" \
  -H "Authorization: Bearer $ANON" \
  -H "Content-Type: application/json" \
  -d '{"token":"<unguessable-token-from-confirmation-email>"}'
```

Cancellation is allowed only more than three hours before the appointment.
Inside that cutoff the API returns `422 cutoff`; the secure token is invalidated
after cancellation.

## Staff patient records (issue #66)

Base URL: `https://<project-ref>.supabase.co/functions/v1/staff-patient-api`.
For a local stack use `http://127.0.0.1:54321/functions/v1/staff-patient-api`.
Set `STAFF_BASE` to the selected URL, `SUPABASE_ANON_KEY` to the project anon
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

Base URL: `https://<project-ref>.supabase.co/functions/v1/staff-appointment-api`.
For the local Supabase stack use
`http://127.0.0.1:54321/functions/v1/staff-appointment-api`.
Set `STAFF_APPOINTMENT_BASE` to the selected URL. Every request needs the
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

```sh
curl -sS "$STAFF_APPOINTMENT_BASE/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/cancel" -X POST \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $STAFF_ACCESS_TOKEN"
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

## Administrator clinic settings (issue #68)

Base URL: `https://<project-ref>.supabase.co/functions/v1/admin-clinic-api`.
For a local stack use `http://127.0.0.1:54321/functions/v1/admin-clinic-api`.
Set `ADMIN_BASE` to the selected URL, `SUPABASE_ANON_KEY` to the project anon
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
      "phone": "01558629998",
      "whatsapp": "201558629998",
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
`twitter_url`, `youtube_url`, and `is_published`. URL fields may be `null` to
clear them.

```sh
curl -sS "$ADMIN_BASE/v1/admin/clinic-settings" -X PATCH \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "x-admin-audience: $ADMIN_API_AUDIENCE" \
  -H "Content-Type: application/json" \
  -d '{
    "whatsapp": "201558629998",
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
