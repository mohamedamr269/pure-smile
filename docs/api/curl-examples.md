# curl examples — public clinic API (issues #64 and #65)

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
```
