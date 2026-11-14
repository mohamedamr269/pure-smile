// Private server-to-server analysis callback (issue #163).
// The callback secret is held only in Edge Function secrets; it is never
// included in browser-facing configuration or the feedback submission API.

import { makeHandler } from './handler.js';

Deno.serve(
  makeHandler({
    env: Deno.env.toObject(),
    fetchImpl: fetch,
  }),
);
