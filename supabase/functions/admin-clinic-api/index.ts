// Administrator doctor, service, schedule & clinic settings API (issues #68
// and #69). The handler performs its own dedicated administrator-audience
// credential check (the `ADMIN_API_AUDIENCE` Edge Function secret, never
// shipped to browsers or agent prompts); the gated RPCs authorize the
// forwarded caller JWT server-side (is_clinic_administrator) — no
// service-role credential is ever read here.
import { makeHandler } from './handler.js';

Deno.serve(makeHandler({ env: Deno.env.toObject(), fetchImpl: fetch }));
