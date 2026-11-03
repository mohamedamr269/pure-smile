// Public clinic discovery & availability API (issue #64).
//
// Deployment-only Deno entry: reads the platform-provided environment once
// and hands it to the shared, dependency-injected core in `handler.js` (run
// under Node >= 22 with injected fakes in unit tests). All routes are
// read-only and rate-limited server-side; RLS keeps non-public rows out.
import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
