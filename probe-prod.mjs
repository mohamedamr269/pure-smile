// Production diagnostics (read-only public endpoints + benign verification probe)
import { readFileSync } from 'node:fs';
const envLine = (name) => {
  const l = readFileSync(process.cwd() + '/.env.local', 'utf8').split(/\r?\n/).find(x => x.startsWith(name + '='));
  return l ? l.slice(name.length + 1).replace(/^["']|["']$/g, '') : null;
};
const URL_ENV = envLine('VITE_SUPABASE_URL');
const ANON = envLine('VITE_SUPABASE_ANON_KEY');
const GATEWAY = 'https://pure-smile-clinic-egypt.vercel.app/api';
console.log('project url from .env.local:', URL_ENV);

const probe = async (label, url, method, body, anon = ANON) => {
  const res = await fetch(url, {
    method,
    headers: { apikey: anon, Authorization: 'Bearer ' + anon, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let t = ''; try { t = await res.text(); } catch {}
  console.log(`\n[${label}] ${method} ${url}\n  -> ${res.status} ${t.slice(0, 300)}`);
};

// 1) gateway health (public read)
await probe('gateway clinic', GATEWAY + '/v1/clinic', 'GET');
// 2) the user's exact failing call via the gateway
await probe('gateway verification/request EHPJ4QRJ', GATEWAY + '/v1/appointments/verification/request', 'POST', { booking_reference: 'EHPJ4QRJ' });
// 3) same call directly at the Supabase function URL (isolates Vercel rewrite)
await probe('direct supabase verification/request EHPJ4QRJ', URL_ENV.replace(/\/+$/, '') + '/functions/v1/public-clinic-api/v1/appointments/verification/request', 'POST', { booking_reference: 'EHPJ4QRJ' });
// 4) control: a known-good read route via the gateway
await probe('gateway services', GATEWAY + '/v1/services', 'GET');
