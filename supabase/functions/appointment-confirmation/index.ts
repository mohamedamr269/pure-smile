// Appointment confirmation e-mail (issue #3, deployment-only entry point).
//
// The testable core lives in `./handler.js` (shared with Node unit tests,
// dependency-injected). This file only wires the Deno edge runtime:
//
// Secrets (set via `supabase secrets set`; never committed):
//   RESEND_API_KEY          - e-mail provider API key
//   APPOINTMENT_EMAIL_FROM  - verified sender, e.g. "Clinic <appts@domain.eg>"
//   PUBLIC_APP_URL          - site origin used for the self-service link
// (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.)

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
