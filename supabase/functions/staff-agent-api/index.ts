// Supabase gateway validates the caller JWT; the handler revalidates the user
// and active staff role before issuing any ElevenLabs conversation token.
import { makeHandler } from './handler.js';

Deno.serve(makeHandler({ env: Deno.env.toObject(), fetchImpl: fetch }));
