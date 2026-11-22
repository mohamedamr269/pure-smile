// The n8n payment-review endpoint uses a dedicated shared secret, not a
// Supabase user JWT. The service-role credential stays inside this function.
import { makeHandler } from './handler.js';

Deno.serve(makeHandler({ env: Deno.env.toObject(), fetchImpl: fetch }));
