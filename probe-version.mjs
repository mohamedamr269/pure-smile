// Version probe: does the DEPLOYED public-clinic-api accept session_token on lookup?
// Pre-#125 build answers 400 (unknown field); #125+ answers 404 not_found (unknown session).
import { readFileSync } from 'node:fs';
const envLine = (name) => {
  const l = readFileSync(process.cwd() + '/.env.local', 'utf8').split(/\r?\n/).find(x => x.startsWith(name + '='));
  return l ? l.slice(name.length + 1).replace(/^["']|["']$/g, '') : null;
};
const ANON = envLine('VITE_SUPABASE_ANON_KEY');
const GATEWAY = 'https://pure-smile-clinic-egypt.vercel.app/api';
const probe = async (label, url, body) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { apikey: ANON, Authorization: 'Bearer ' + ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let t = ''; try { t = await res.text(); } catch {}
  console.log(`[${label}] -> ${res.status} ${t.slice(0, 200)}`);
};
await probe('lookup with garbage session_token', GATEWAY + '/v1/appointments/lookup', { session_token: 'z'.repeat(43) });
await probe('lookup with garbage token', GATEWAY + '/v1/appointments/lookup', { token: 'z'.repeat(43) });
