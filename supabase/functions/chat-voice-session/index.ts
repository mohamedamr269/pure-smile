import { makeHandler } from './handler.js';

Deno.serve(makeHandler({ env: Deno.env.toObject(), fetchImpl: fetch }));
