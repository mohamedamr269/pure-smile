# Supabase Edge Function: `public-clinic-api`

Public, read-only, versioned (`/v1/...`) discovery API for patient-facing use
(issue #64). It exposes the already-public catalog and the
server-authoritative availability rules — nothing else:

| Route (`/functions/v1/public-clinic-api/v1/...`) | Returns |
| --- | --- |
| `GET /doctors` | Active doctors, each with the services that doctor offers |
| `GET /doctors/{slug}` | One active doctor (+ eligible services); inactive/unknown = `404 not_found` |
| `GET /services` | Active (published) services |
| `GET /clinic` | Published clinic information (contacts, hours, socials, map) |
| `GET /faqs` | Published FAQs (bilingual, ordered) |
| `GET /availability` | Bookable slots: `?doctor=<slug>&services=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD` |

Full request/response shapes: [`docs/api/openapi.yaml`](../../docs/api/openapi.yaml)
with runnable examples in [`docs/api/curl-examples.md`](../../docs/api/curl-examples.md).

## Guarantees

- **Reads run under the anon role.** RLS — not the handler — decides what is
  published (`is_active` doctors/services, `is_published` clinic/FAQs). The
  handler additionally narrows every entity to an explicit field allowlist:
  no ids, timestamps, publication flags, or other internal columns are
  returned.
- **No patient data and no appointment history.** Availability reads the
  slots RPC (`public.available_slots(text, text[], date)`), which returns
  only UTC start instants and Africa/Cairo 12-hour display labels with AM/PM.
  Pass `start` unchanged to booking/rescheduling; never derive it from `label`.
- **Server-side rate limiting.** Every request consumes a bounded
  fixed-window counter in Postgres (`public.check_public_api_rate_limit`)
  — one bucket per anonymous client (SHA-256 of the gateway-owned
  `x-forwarded-for` + a scope salt) and one global bucket. No per-process
  counters and no caller-controlled counters; default 60 hits/client/minute
  and 600 global/min. 429 answers carry `Retry-After`. The counter RPC is
  **service-role-only** (anon/authenticated EXECUTE revoked in the
  migration): it is invoked with the function's own platform-provided
  service-role key, which never appears in any response, log, or client
  surface — so no anonymous caller can drive the counters directly with
  arbitrary fresh keys to bypass the endpoint limits.
- **Safe errors only.** Machine codes (`invalid_input`, `invalid_date_*`,
  `too_many_services`, `unknown_query_parameter`, `unavailable`,
  `too_many_requests`, …); database/provider errors are never echoed.

## Configuration

- Platform-provided: `SUPABASE_URL` and `SUPABASE_ANON_KEY` for every
  catalog/availability read, plus `SUPABASE_SERVICE_ROLE_KEY` used strictly
  for the internal rate-limit RPC (never returned or logged).
- Optional tuning (clamped in the rate-limit RPC to 1–240 hits within
  10–3600 seconds): `PUBLIC_API_RATE_LIMIT`,
  `PUBLIC_API_RATE_LIMIT_GLOBAL`, `PUBLIC_API_RATE_LIMIT_WINDOW_SECONDS`.

## Deployment

Gateway JWT validation is off for this one function (`verify_jwt = false` in
`supabase/config.toml`) because visitors are anonymous; the enforcement is
RLS + handler validation + server-side rate limiting. Visitors present only
the already-public anon key (it may not read anything unpublished); the
service-role key stays strictly inside the function and is used only for the
service-role-only limiter RPC.

```sh
supabase functions deploy public-clinic-api
```

Migration prerequisites: `20261103120000_public_clinic_info_and_faqs.sql`
(clinic info/FAQs), `20261103130000_public_api_rate_limiter.sql`
(rate-limit counters + RPC).
