// clinic-speech Edge Function (deployment-only entry point).
//
// Proxies chat audio synthesis so the Bland API key remains server-side.
// The shared dependency-injected core in `handler.js` runs under Deno here
// and under Node 22 in the unit tests; the caller authorization gate
// (issue #110) is enforced there, before any paid upstream fetch.

import { makeHandler } from './handler.js';

const handler = makeHandler({
  env: {
    SUPABASE_URL: Deno.env.get('SUPABASE_URL'),
    SUPABASE_ANON_KEY: Deno.env.get('SUPABASE_ANON_KEY'),
    BLAND_API_KEY: Deno.env.get('BLAND_API_KEY'),
    BLAND_VOICE_ID: Deno.env.get('BLAND_VOICE_ID'),
  },
});

Deno.serve(handler);
