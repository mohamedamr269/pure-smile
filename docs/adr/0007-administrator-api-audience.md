# Administrator API Audience Credential

**Status: accepted**

## Context

Issue #68 adds an administrator-only clinic-settings API. Staff-boundary
functions (receptionist/administrator) already gate routes with the caller's
Supabase access token plus a server-side role re-verification. An
administrator route is a different risk class: a patient or receptionist
account is a persistent, frankly held credential (a stolen laptop keeps its
token for an hour, a phished staff account keeps its sign-in), and the
settings it can change are the clinic's public face — phone numbers, working
hours, map links, and even where those are published.

Two facts make a single-credential gate uncomfortable for this route:

1. Any attacker who obtains a valid administrator access token can
   immediately change the public clinic configuration; there is no second
   factor the token alone cannot satisfy.
2. See issue #63: the platform's existing pattern for machine-to-machine
   boundaries is a server-side-only shared credential checked in the Edge
   Function (already used by the notification-delivery worker
   `N8N_DELIVERY_TOKEN`), but no such credential existed for the
   administrator boundary.

## Decision

1. The administrator clinic-settings API requires TWO independent
   credentials on every request:
   - the caller's Supabase access token (an active administrator, verified
     server-side by the SECURITY DEFINER RPCs — never trusted from the
     token contents),
   - the dedicated administrator-audience credential: an Edge Function
     secret `ADMIN_API_AUDIENCE` (`openssl rand -hex 32`, set via
     `supabase secrets set`), presented by callers in the `x-admin-audience`
     header and compared in constant time, mirroring the
     notification-delivery worker token pattern.
   A wrong or missing audience value is a generic `401 invalid_admin_audience`
   regardless of role; a valid audience with a non-administrator token is a
   `403 forbidden` from the database verdict. Neither credential substitutes
   for the other.
2. The audience secret is a deployment secret only: it is never returned by
   any endpoint, never logged, never accepted via query string or body, and
   the API never reveals which of the two credentials failed beyond the
   coarse 401/403 verdicts.
3. The role re-verification stays in Postgres, not the handler. The
   `admin_get_clinic_settings` / `admin_update_clinic_settings` RPCs are
   SECURITY DEFINER, re-check `is_clinic_administrator()` on every call, and
   are granted directly to `authenticated` — so defense in depth holds even
   when the RPCs are invoked directly through PostgREST.
4. If the secret is not configured on the deployment, the API fails closed
   with `503 backend_not_configured` rather than degrading to the JWT-only
   boundary.

## Consequences

- A leaked administrator access token alone cannot change the public clinic
  configuration; an attacker must also exfiltrate a deployment secret, and
  the audience credential can be rotated independently of user sessions
  without invalidating any patient or staff session.
- Operations must provision the secret per environment (including local
  stacks); test suites flag the missing-secret configuration as an explicit
  failure instead of silently passing.
- The secret is shared by everyone who needs the administrator API surface;
  per-user audience credentials or hardware MFA would be stronger still and
  remain a possible future hardening, at which point the header stays stable
  and only the verification service changes.
- Any future administrator route inherits this gate by convention: bearer
  token first, audience header second, Postgres role verdict last.
