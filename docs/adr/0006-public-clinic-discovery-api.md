# Public Clinic Discovery & Availability API

**Status: accepted**

## Context

Online booking already runs entirely through server-authoritative Postgres
RPCs under row-level security, but anonymous callers reach those seams only
via the browser client, which re-implements discovery (doctors, services,
clinic info, FAQs, slot listing) against PostgREST directly. There is no
stable, versioned public surface that an external integration (kiosk, phone
bot, partner site) could call, and no public boundary that guarantees by
construction that internal or patient data never crosses it.

## Decision

1. Serve one read-only Edge Function, `public-clinic-api`, exposing the
   versioned routes `GET /v1/doctors`, `GET /v1/doctors/{slug}`,
   `GET /v1/services`, `GET /v1/clinic`, `GET /v1/faqs`, and
   `GET /v1/availability?doctor=&services=&from=&to=`. JWT verification is
   disabled for it (`verify_jwt = false`); every catalog and availability
   read uses the anon key, so RLS — not the handler — remains the access
   authority.
2. Narrow every entity to an explicit field allowlist inside the handler.
   Ids, timestamps, `is_active`/`is_published`, and all patient or
   appointment data are structurally incapable of crossing the boundary,
   independent of what RLS would permit.
3. Availability answers reuse the existing `public.available_slots` RPC and
   its rules unchanged (`Africa/Cairo` clock, published schedule and
   exceptions, per-service duration and buffer, 2-hour lead, 30-day
   horizon). Method and route shape (the `/v1` marker and the route's path
   segments) are rejected before any data access and before the rate
   limiter, so a malformed path never consumes budget; every accepted
   route request — including one with invalid query inputs (bad slugs,
   date range, too many services, unknown parameters) — consumes one
   rate-limit unit before any query validation or data processing, because
   validation failures must never be free probes. The handler then turns
   the RPC's once-fatal verdict codes (`unavailable`, `not_offered`,
   `no_duration`, `duplicate_service`) into 422 while per-day codes
   (`closed`, `no_slots`, `out_of_range`) stay inside the day list.
4. Rate limiting lives in Postgres, not in function process memory: a
   bounded fixed-window limiter (`check_public_api_rate_limit`) keyed by the
   SHA-256 of the gateway's `x-forwarded-for` salted per scope, plus one
   shared global key. Limits default to 60/min per client and 600/min
   globally and are tunable by deployment secrets, never by caller-supplied
   headers. The limiter RPC is an internal seam: EXECUTE is granted to
   `service_role` only (revoked from public, anon, and authenticated), and
   the function invokes it with its own platform-provided service-role key,
   which never appears in any response. If the limiter cannot be consulted
   the API fails closed with 503.
5. Errors answer only safe codes for the client; a catch-all answer maps
   everything unrecognized to 500.

## Consequences

- External consumers integrate against a stable `/v1` contract documented in
  `docs/api/openapi.yaml` and `docs/api/curl-examples.md`, without gaining
  any booking, patient, or staff capability.
- Rate-limit counters depend on the gateway forwarding real client
  addresses; what they bound is abuse, not correctness, and the limiter's
  own table self-trims stale rows per call. Because the counter RPC is
  service-role-only, its unbounded-row/bypass risk is off the public
  boundary entirely; the limiter table grants stay revoked from anon and
  authenticated.
- Adding new public fields or routes requires updating the allowlists, the
  OpenAPI document, and both test suites together; the integration suite
  asserts the exact key sets so drift fails loudly.
