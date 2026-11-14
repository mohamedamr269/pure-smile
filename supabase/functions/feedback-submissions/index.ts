// Public feedback submission function (issue #157, deployment-only entry).
//
// The testable core lives in `./handler.js` (shared with Node unit tests,
// dependency-injected). This file only wires the Deno edge runtime.
//
// Secrets: none beyond the platform-provided SUPABASE_URL /
// SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY, plus the clinic-owned
// FEEDBACK_ANALYSIS_WEBHOOK_URL (+ optional auth header pair) for the
// analysis delivery (issue #162) — all server-side only.

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
