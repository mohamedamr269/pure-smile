// Appointment booking webhook (issue #7, deployment-only entry point).
//
// The testable core lives in `./handler.js` (shared with Node unit tests,
// dependency-injected). This file only wires the Deno edge runtime.
//
// Secrets (set via `supabase secrets set`; never committed):
//   APPOINTMENT_WEBHOOK_URL          - clinic-owned POST target (e.g. n8n)
//   APPOINTMENT_WEBHOOK_AUTH_HEADER  - optional auth header name
//   APPOINTMENT_WEBHOOK_AUTH_VALUE   - optional auth header value
//   PUBLIC_APP_URL                   - site origin used for the self-service link
// (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.)

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
