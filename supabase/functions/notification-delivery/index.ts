// Notification delivery boundary (issue #35, deployment-only entry point).
//
// The testable core lives in `./handler.js` (shared with Node unit tests,
// dependency-injected). This file only wires the Deno edge runtime.
//
// Secrets (set via `supabase secrets set`; never committed):
//   N8N_DELIVERY_TOKEN - shared worker token n8n presents as
//                        `Authorization: Bearer <token>`; NOT a Supabase key
// (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.)
//
// n8n only ever talks to this function; it never receives the Supabase
// service-role key, the database URL, or any table access. See
// docs/n8n/whatsapp-delivery-setup.md for the operator-facing setup.

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
