// Appointment confirmation e-mail handler (issue #3, shared core).
//
// This module is deliberately dependency-free so it runs under BOTH the Deno
// edge runtime (see `index.ts`) and Node >= 22 (built-in fetch/Request/
// Response/webcrypto) for unit tests with injected fakes. All external
// effects are injected: environment variables, `fetch`, clock, and token
// generation.
//
// Fail-safe by design: when e-mail sending is not configured or any step
// fails, the handler answers `{ sent: false }` without throwing, so a
// patient's booking always stays confirmed regardless of e-mail delivery
// state.
//
// Secrets (deployment only, via `supabase secrets set`; never committed):
//   RESEND_API_KEY          - e-mail provider API key
//   APPOINTMENT_EMAIL_FROM  - verified sender, e.g. "Clinic <appts@domain.eg>"
//   PUBLIC_APP_URL          - site origin used for the self-service link

 export const RECENT_WINDOW_MS = 10 * 60 * 1000;

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'content-type': 'application/json',
    },
  });

export const sha256Hex = async (raw) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

export const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * Build the request handler with injected dependencies.
 *
 * @param {object} deps
 * @param {Record<string, string|undefined>} [deps.env] - deployment environment
 *   variables (defaults to `{}` for tests).
 * @param {typeof fetch} [deps.fetchImpl] - outbound HTTP (defaults to global fetch).
 * @param {() => number} [deps.nowMs] - current wall clock (abuse guard).
 * @param {() => string} [deps.randomToken] - token generator (injectable for tests).
 * @param {number} [deps.recentWindowMs] - abuse-guard window.
 * @returns {(req: Request) => Promise<Response>}
 */
export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const makeToken = deps.randomToken ?? randomToken;
  const recentWindowMs = deps.recentWindowMs ?? RECENT_WINDOW_MS;

  /**
   * Best-effort bilingual display name for a catalog slug. Any lookup failure
   * degrades to the raw slug; a missing display name must never block the
   * confirmation e-mail (fail-safe).
   */
  const displayName = async (table, slug) => {
    try {
      const res = await fetchImpl(
        `${env.SUPABASE_URL}/rest/v1/${table}?slug=eq.${encodeURIComponent(slug)}&select=name_ar,name_en`,
        { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (!res.ok) return slug;
      const rows = await res.json();
      const row = Array.isArray(rows) ? rows[0] : undefined;
      if (!row || (!row.name_ar && !row.name_en)) return slug;
      if (row.name_ar && row.name_en) return `${row.name_en} / ${row.name_ar}`;
      return row.name_en ?? row.name_ar ?? slug;
    } catch {
      return slug;
    }
  };

  return async function handler(req) {
    if (req.method === 'OPTIONS') {
      return new Response('ok', { headers: corsHeaders });
    }

    if (req.method !== 'POST') return json({ sent: false, reason: 'method_not_allowed' }, 405);

    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, APPOINTMENT_EMAIL_FROM, PUBLIC_APP_URL } = env;

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json({ sent: false, reason: 'backend_not_configured' });
    }
    if (!RESEND_API_KEY || !APPOINTMENT_EMAIL_FROM || !PUBLIC_APP_URL) {
      // Delivery not configured: the booking stays confirmed; the site shows
      // the on-page confirmation and asks the patient to contact the clinic.
      return json({ sent: false, reason: 'email_not_configured' });
    }

    let appointmentId;
    try {
      const body = await req.json();
      appointmentId = body?.appointmentId;
    } catch {
      appointmentId = undefined;
    }
    if (!appointmentId || typeof appointmentId !== 'string') {
      return json({ sent: false, reason: 'bad_request' }, 400);
    }

    try {
      const res = await fetchImpl(
        `${SUPABASE_URL}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=*`,
        { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
      );
      if (!res.ok) return json({ sent: false, reason: 'lookup_failed' });
      const rows = await res.json();
      const appointment = Array.isArray(rows) ? rows[0] : undefined;
      if (!appointment) return json({ sent: false, reason: 'not_found' });
      if (appointment.status !== 'confirmed' || !appointment.email) {
        return json({ sent: false, reason: 'no_email' });
      }
      // Abuse guard: only very recently created bookings can trigger mail.
      if (
        !appointment.created_at ||
        nowMs() - new Date(appointment.created_at).getTime() > recentWindowMs
      ) {
        return json({ sent: false, reason: 'too_late' });
      }

      const serviceHeaders = {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      };

      // One live self-service token and one confirmation e-mail per
      // appointment. A repeat request (double submit, client retry) must not
      // mint another usable token or send another message. The raw token is
      // not recoverable, so an existing row means delivery already happened.
      const existing = await fetchImpl(
        `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&select=token_hash&limit=1`,
        { headers: serviceHeaders },
      );
      if (!existing.ok) return json({ sent: false, reason: 'token_failed' });
      const existingRows = await existing.json();
      if (Array.isArray(existingRows) && existingRows.length > 0) {
        return json({ sent: true });
      }

      // Generate + store the hashed self-service token. The raw token is
      // never stored server-side; it exists only inside the mailed link.
      const token = makeToken();
      const tokenHash = await sha256Hex(token);
      const insert = await fetchImpl(`${SUPABASE_URL}/rest/v1/appointment_access_tokens`, {
        method: 'POST',
        headers: {
          ...serviceHeaders,
          'content-type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointment.id }),
      });
      if (!insert.ok) {
        // Unique appointment_id: a concurrent request already stored the one
        // live token. Do not mint another or send a second e-mail.
        if (insert.status === 409) {
          const concurrent = await fetchImpl(
            `${SUPABASE_URL}/rest/v1/appointment_access_tokens?appointment_id=eq.${encodeURIComponent(appointment.id)}&select=token_hash&limit=1`,
            { headers: serviceHeaders },
          );
          if (concurrent.ok) {
            const concurrentRows = await concurrent.json();
            if (Array.isArray(concurrentRows) && concurrentRows.length > 0) {
              return json({ sent: true });
            }
          }
        }
        return json({ sent: false, reason: 'token_failed' });
      }

      // Bilingual doctor/service display names for the e-mail body.
      const [doctorName, serviceName] = await Promise.all([
        displayName('doctors', appointment.doctor),
        displayName('services', appointment.service),
      ]);

      const link = `${PUBLIC_APP_URL.replace(/\/+$/, '')}/appointment/${token}`;
      const send = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: APPOINTMENT_EMAIL_FROM,
          to: [appointment.email],
          subject: 'Pure Smile Dental Clinics — تم تأكيد حجز موعدك / Your appointment is confirmed',
          text: [
            'Thank you for booking with Pure Smile Dental Clinics.',
            'شكراً لحجزك في عيادات بيور سمايل.',
            '',
            `Doctor / الطبيب: ${doctorName}`,
            `Service / الخدمة: ${serviceName}`,
            `Date & time / التاريخ والوقت: ${appointment.appointment_date} ${appointment.appointment_time} (Africa/Cairo)`,
            '',
            'Reschedule online until your visit starts; cancel online until 3 hours before:',
            'يمكنك تعديل الموعد إلكترونياً حتى بدء الزيارة، وإلغائه حتى ٣ ساعات قبله:',
            link,
          ].join('\n'),
        }),
      });
      if (!send.ok) {
        // The raw token lived only in this undelivered message. Drop the row
        // so a later retry can deliver once, and so a failed send does not
        // leave a live token that blocks that retry.
        try {
          await fetchImpl(
            `${SUPABASE_URL}/rest/v1/appointment_access_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}`,
            { method: 'DELETE', headers: serviceHeaders },
          );
        } catch {
          // Still report the provider failure. A leftover row makes a later
          // retry idempotent (no second token, no second e-mail).
        }
        return json({ sent: false, reason: 'smtp_failed' });
      }

      return json({ sent: true });
    } catch {
      return json({ sent: false, reason: 'error' });
    }
  };
}
