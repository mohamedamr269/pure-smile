// Public feedback submission function (issue #157, deployment-only entry).
//
// The testable core lives in `./handler.js` (shared with Node unit tests,
// dependency-injected). This file only wires the Deno edge runtime.
//
// Secrets: none beyond the platform-provided SUPABASE_URL /
// SUPABASE_ANON_KEY — submissions store as `pending` and the analysis
// webhook delivery (spec #156) arrives in a later slice.

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
