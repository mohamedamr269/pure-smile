// Probe the PRODUCTION appointment-webhook config state (zero side effects):
// a random UUID appointment id → the handler looks it up and answers
// {sent:false, reason:'not_found'} IF the webhook URL is configured,
// or {sent:false, reason:'webhook_not_configured'} if the secrets are missing.
import { readFileSync } from 'node:fs';
const envLine = (name) => {
  const l = readFileSync(process.cwd() + '/.env.local', 'utf8').split(/\r?\n/).find(x => x.startsWith(name + '='));
  return l ? l.slice(name.length + 1).replace(/^["']|["']$/g, '') : null;
};
const ANON = envLine('VITE_SUPABASE_ANON_KEY');
const BASE = envLine('VITE_SUPABASE_URL').replace(/\/+$/, '');
const res = await fetch(BASE + '/functions/v1/appointment-webhook', {
  method: 'POST',
  headers: { apikey: ANON, Authorization: 'Bearer ' + ANON, 'Content-Type': 'application/json' },
  body: JSON.stringify({ appointmentId: '00000000-0000-4000-8000-000000000000' }),
});
let t = ''; try { t = await res.text(); } catch {}
console.log('appointment-webhook probe ->', res.status, t.slice(0, 300));
