// Patient discovery, availability, booking & secure self-service API
// (issues #64/#65).
//
// Deployment-only Deno entry: reads the platform-provided environment once
// and hands it to the shared, dependency-injected core in `handler.js` (run
// under Node >= 22 with injected fakes in unit tests). Catalog/availability
// reads are GET-only; patient booking and token-authorized self-service are
// POST-only. All routes are rate-limited server-side; RLS keeps non-public
// rows out. Service-role credentials never leave this process (the only
// internal service-role RPC is the rate-limit counter).
import { makeHandler } from './handler.js';

const edgeRuntime = (globalThis as typeof globalThis & {
  EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void };
}).EdgeRuntime;

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
    waitUntil: edgeRuntime?.waitUntil.bind(edgeRuntime),
  }),
);
