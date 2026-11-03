// Authenticated staff patient-record API. RLS/RPCs authorize the forwarded
// caller JWT; this function intentionally never reads a service-role secret.
import { makeHandler } from './handler.js';

Deno.serve(makeHandler({ env: Deno.env.toObject(), fetchImpl: fetch }));
