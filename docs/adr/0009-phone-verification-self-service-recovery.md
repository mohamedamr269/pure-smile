# Phone-Possession Verification for Self-Service Recovery Only (issues #122–#126)

**Status: accepted (spec #122, slices #123–#125; booking creation stays verification-free per [ADR-0001](0001-confirm-available-appointments-online.md))**

A patient who loses the WhatsApp self-service link has no way back into
their booking: the booking ID is deliberately not a public self-service
key ([ADR-0001](0001-confirm-available-appointments-online.md)), so the
only recourse was phoning the clinic. The clinic adopts
**phone-possession verification as a recovery path**: a patient holding
the booking reference proves control of the booking's registered phone
by receiving a 6-digit code through the clinic's existing n8n webhook
delivery ([ADR-0008](0008-booking-webhook-delivery.md)) and
exchanging it for a short-lived session credential that acts on exactly
that one appointment.

**Recovery only — creation is unaffected.** Booking creation stays
verification-free under the original confirm-online decision
([ADR-0001](0001-confirm-available-appointments-online.md)): the
availability check and instant confirmation remain the whole booking
gate. Verification exists to re-establish access to an existing
confirmed booking, never to gate a new one.

## Service-role-only verification RPCs

The verification logic lives in two database RPCs —
`appointment_verification_request` (mint a code for a confirmed
booking) and `appointment_verification_confirm` (exchange a code for a
session token) — granted to **`service_role` only**, never to `anon` or
`authenticated`. The public-clinic-api Edge Function calls them under
its platform credentials, exactly like the existing service-role-only
rate-limit counters ([ADR-0006](0006-public-clinic-discovery-api.md)).
The raw code is returned only to the Edge Function, which forwards it
into the webhook event; a caller holding only the anon key can never
fetch a code by bypassing the endpoint. Likewise the session-token RPCs
(`appointment_sessions` reads and the confirm exchange) are reachable
only through the Edge Function routes — the sessions table itself has
every grant revoked except `service_role`, with RLS enabled.

## Direct-POST `verification.requested` delivery

The code is delivered as a `verification.requested` event through the
existing appointment-webhook machinery (configured n8n URL, optional
auth header, bounded timeout, `Idempotency-Key` header) — but as a
**direct POST**, not through the queued-events path used for
appointment changes. The queued path persists event payloads in a
table, and the raw code must never sit in any table: it exists only
inside the delivered event. If delivery fails, nothing is retried and
nothing is stored — the request still answers success, the code simply
expires unused, and the patient can request a new one. The raw code is
hash-only in the database everywhere (`appointment_verifications.code_hash`),
as are session tokens (`appointment_sessions.token_hash`) and the
long-lived link tokens before them.

## Session tokens and the dual credential

A successful confirm mints a random 32-byte base64url session token
(same generator discipline as the self-service link token), stored
SHA-256 hash-only, valid **15 minutes**, scoped to **exactly one
appointment**, and **lazily expired**: its expiry is checked at use
time and stale rows are trimmed on any call (no cron) — within its
15 minutes it may drive several actions on its one appointment
(lookup, reschedule, and cancel), so single-use describes the code,
never the session. Lookup, reschedule, and cancel accept **either**
credential — the long-lived link token
(unchanged for anyone holding the WhatsApp link) or the session token —
exactly one per request, with all eligibility, cutoff, and verdict
logic computed in one place in the self-service RPCs. Cancellation
under either credential deletes the long-token rows (the link stays
single-use); a session's residual power is bounded by its own expiry
and the same cutoffs. An expired or unknown session token answers the
same `not_found` class of verdict as an unknown link token — no oracle
exists between the credential classes.

## Security rules

- **Attempts and lockout**: wrong codes are counted on the booking's
  current verification row (a newly requested code starts a fresh
  budget); the 3rd wrong attempt locks **the whole booking's**
  verification for **15 minutes**, and during a lockout even the
  correct code is refused with the identical failure envelope. A
  lockout also silently suppresses new code *requests* — a fresh code
  must never become the side door around the lock.
- **Per-booking request caps**: at most **1 code request per 60
  seconds** and **3 per rolling hour** per booking, enforced by counting
  recent verification rows — protecting the patient's phone from
  message floods. This is a patient-protection rule, not only an
  anti-abuse one; its silent answers never leak whether the reference
  exists.
- **IP limit**: **20 requests/minute** per client on the verification
  endpoints through the existing Postgres fixed-window limiter
  (salted gateway `x-forwarded-for` keys, service-role-only counters —
  [ADR-0006](0006-public-clinic-discovery-api.md)).
- **Hash-only codes**: only SHA-256 hashes are persisted; the raw code
  exists only inside the delivered webhook event.
- **10-minute single-use code**: a code expires after 10 minutes and a
  successful confirm consumes it — replay never works; a consumed,
  expired, or wrong code is indistinguishable in the failure envelope.
- **Code-free logging**: every request and confirm is logged without
  the code; no table in the repository stores a raw code or a raw IP.
- **Indistinguishable responses**: the request endpoint answers the
  byte-identical `sent_if_found` envelope for an existing confirmed
  booking, a non-confirmed booking, and an unknown reference, and never
  includes the phone number or any booking data.

## Change-event attribution

Self-service changes queue immutable webhook event snapshots whose
`authorization_hash` identifies the acting credential. When a change is
driven by a session token, the self-service RPC publishes the session's
hash through a transaction-local setting, so the clinic's n8n workflow
learns about session-driven changes even when the patient no longer
holds the link at all; link-driven and staff-driven changes keep the
legacy attribution ([ADR-0008](0008-booking-webhook-delivery.md)).

## Addendum (issue #132): the session window slides with use

The 15-minute session lifetime as accepted above ran from the **confirm
instant**. In a real agent conversation that broke: a chat that lasts
longer than 15 minutes, or a patient who returns later the same day,
died mid-conversation and forced a full re-verification — throttled to
1 request per 60 seconds and 3 per hour per booking, so the recovery
path felt broken precisely when it was needed most.

The window's length is unchanged; its **anchor moves**. The session
stays valid for 15 minutes from the **most recent successful use**:

- Every session-authenticated self-service operation that succeeds —
  lookup and reschedule — renews the stored expiry to `now + 15
  minutes`. A conversation that keeps working never expires.
- Failed attempts never refresh: a `conflict`, `cutoff`, or any other
  verdict is not a use. Idle time is the only thing that spends the
  window.
- A session idle for the full 15 minutes still dies and answers the
  same `not_found` class — the leaked-token bound is preserved, now
  measured from inactivity instead of from minting.
- Cancellation terminates the session outright: the session rows die
  with the link-token rows, so nothing survives to poll a dead booking.
  (Previously a cancelled visit's session kept read-only power bounded
  by its own expiry; with sliding refresh that residual would renew
  itself indefinitely while polled — termination is the honest
  boundary.)
- The link-token branch never refreshes anything: the long-lived
  WhatsApp link is not an activity signal for the session.
- The verification code itself, the lockout, and the request caps are
  untouched; the confirm response keeps returning
  `expires_in_seconds: 900`, now documented as the inactivity window.

This supersedes the "15 minutes from confirm" wording of the accepted
decision above; everything else in that decision stands. The agent
contract that follows: hold one session token per conversation, reuse
it across operations, and treat `404 not_found` on a session call as
"start the verification loop again" — never ask for a new code while
the session is still working.
