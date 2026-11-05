// Authenticated staff appointment API. RLS/RPCs authorize the forwarded
// caller JWT; this function intentionally never reads a service-role secret.
import { makeHandler } from './handler.js';

const edgeRuntime = (globalThis as typeof globalThis & {
  EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void };
}).EdgeRuntime;

Deno.serve(makeHandler({
  env: Deno.env.toObject(),
  fetchImpl: fetch,
  waitUntil: edgeRuntime?.waitUntil.bind(edgeRuntime),
}));
