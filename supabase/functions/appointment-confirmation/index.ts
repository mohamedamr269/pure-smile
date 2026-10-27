// Appointment confirmation e-mail (issue #1, deployment-only).
//
// Fail-safe by design: when e-mail sending is not configured, this returns
// { sent: false } without throwing, so a patient's booking always stays
// confirmed regardless of e-mail delivery state.
//
// Secrets (set via `supabase secrets set`; never committed):
//   RESEND_API_KEY          - e-mail provider API key
//   APPOINTMENT_EMAIL_FROM  - verified sender, e.g. "Clinic <appts@domain.eg>"
//   PUBLIC_APP_URL          - site origin used for the self-service link

const RECENT_WINDOW_MS = 10 * 60 * 1000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'content-type': 'application/json',
    },
  });

const sha256Hex = async (raw: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * Best-effort bilingual display name for a catalog slug. Any lookup failure
 * degrades to the raw slug; a missing display name must never block the
 * confirmation e-mail (fail-safe).
 */
const displayName = async (
  supabaseUrl: string,
  serviceKey: string,
  table: string,
  slug: string,
): Promise<string> => {
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/${table}?slug=eq.${encodeURIComponent(slug)}&select=name_ar,name_en`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') return json({ sent: false, reason: 'method_not_allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const from = Deno.env.get('APPOINTMENT_EMAIL_FROM');
  const appUrl = Deno.env.get('PUBLIC_APP_URL');

  if (!supabaseUrl || !serviceKey) {
    return json({ sent: false, reason: 'backend_not_configured' });
  }
  if (!resendKey || !from || !appUrl) {
    // Delivery not configured: the booking stays confirmed; the site shows
    // the on-page confirmation and asks the patient to contact the clinic.
    return json({ sent: false, reason: 'email_not_configured' });
  }

  let appointmentId: string | undefined;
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
    const res = await fetch(
      `${supabaseUrl}/rest/v1/appointments?id=eq.${encodeURIComponent(appointmentId)}&select=*`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
    );
    if (!res.ok) return json({ sent: false, reason: 'lookup_failed' });
    const rows = await res.json();
    const appointment = Array.isArray(rows) ? rows[0] : undefined;
    if (!appointment) return json({ sent: false, reason: 'not_found' });
    if (appointment.status !== 'confirmed' || !appointment.email) {
      return json({ sent: false, reason: 'no_email' });
    }    // Abuse guard: only very recently created bookings can trigger mail.
    if (
      !appointment.created_at ||
      Date.now() - new Date(appointment.created_at).getTime() > RECENT_WINDOW_MS
    ) {
      return json({ sent: false, reason: 'too_late' });
    }

    // Generate + store the hashed self-service token.
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    const insert = await fetch(`${supabaseUrl}/rest/v1/appointment_access_tokens`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'content-type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({ token_hash: tokenHash, appointment_id: appointment.id }),
    });
    if (!insert.ok) return json({ sent: false, reason: 'token_failed' });

    // Bilingual doctor/service display names for the e-mail body.
    const [doctorName, serviceName] = await Promise.all([
      displayName(supabaseUrl, serviceKey, 'doctors', appointment.doctor),
      displayName(supabaseUrl, serviceKey, 'services', appointment.service),
    ]);

    const link = `${appUrl.replace(/\/+$/, '')}/appointment/${token}`;
    const send = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [appointment.email],
        subject: 'Cairo Smile Dental Clinics — تم تأكيد حجز موعدك / Your appointment is confirmed',
        text: [
          'Thank you for booking with Cairo Smile Dental Clinics.',
          'شكراً لحجزك في عيادات ابتسامة القاهرة.',
          '',
          `Doctor / الطبيب: ${doctorName}`,
          `Service / الخدمة: ${serviceName}`,
          `Date & time / التاريخ والوقت: ${appointment.appointment_date} ${appointment.appointment_time} (Africa/Cairo)`,
          '',
          'Reschedule or cancel online until 24 hours before your visit:',
          'يمكنك تعديل أو إلغاء الموعد إلكترونياً حتى ٢٤ ساعة قبل الموعد:',
          link,
        ].join('\n'),
      }),
    });
    if (!send.ok) return json({ sent: false, reason: 'smtp_failed' });

    return json({ sent: true });
  } catch {
    return json({ sent: false, reason: 'error' });
  }
});
