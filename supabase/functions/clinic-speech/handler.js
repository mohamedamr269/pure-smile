// Proxies chat audio synthesis so the Bland API key remains server-side
// (issue #110, audit lead 2 of spec #96).
//
// Caller authorization gate: ONLY a real authenticated Supabase user (a
// logged-in patient or staff member — someone the operator intends to pay
// for) may reach the paid upstream. Every invocation is verified
// server-side against GoTrue (`/auth/v1/user`) BEFORE the upstream fetch,
// independent of the gateway `verify_jwt` pin: no Authorization header,
// the bare anon key, expired tokens, and malformed tokens are all
// rejected in-function, and an unreachable verification endpoint fails
// closed (503). An anon key is bundled with the site's own JS, so it
// authorizes nobody; the gate accepts `role: authenticated` callers of
// either audience. The gateway pin (`verify_jwt = true` in
// supabase/config.toml) filters structurally invalid JWTs at the edge —
// this gate is the authoritative check.
//
// Configure BLAND_API_KEY and BLAND_VOICE_ID with `supabase secrets set`.

const MAX_TEXT_LENGTH = 5000;
const BEARER_PATTERN = /^Bearer\s+([A-Za-z0-9._~-]{20,4096})$/i;

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;

  const handler = async (request) => {
    if (request.method === 'OPTIONS') {
      return new Response('ok', { headers: corsHeaders() });
    }

    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }

    // The caller gate runs BEFORE any body is read and before anything
    // paid: only a verified authenticated user may proceed.
    const caller = await verifyCaller(request, env, fetchImpl);
    if (!caller.ok) {
      return json({ error: caller.error }, caller.status);
    }

    const apiKey = env.BLAND_API_KEY;
    const voiceId = env.BLAND_VOICE_ID;
    if (!apiKey || !voiceId) {
      return json({ error: 'Speech service is not configured' }, 503);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON body' }, 400);
    }

    if (typeof body.text !== 'string' || !body.text.trim()) {
      return json({ error: 'text is required' }, 400);
    }
    if (body.text.length > MAX_TEXT_LENGTH) {
      return json({ error: 'text exceeds the 5000 character limit' }, 400);
    }

    let upstream;
    try {
      upstream = await fetchImpl('https://api.bland.ai/v2/tts', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: body.text, voice: voiceId, audio: { container: 'wav' } }),
      });
    } catch {
      return json({ error: 'Speech service is temporarily unavailable' }, 502);
    }

    const headers = new Headers(corsHeaders());
    const contentType = upstream.headers.get('Content-Type');
    if (contentType) headers.set('Content-Type', contentType);
    for (const name of ['x-cost', 'x-model', 'x-request-id', 'x-voice-id', 'x-sample-rate', 'x-latency', 'retry-after']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }

    // Preserve upstream status and body so JSON errors are never played as audio.
    return new Response(upstream.body, { status: upstream.status, headers });
  };

  return handler;
}

/** Verify the caller's bearer JWT against GoTrue. The anon key is itself a
 *  JWT, but `/auth/v1/user` answers 200 only for a real user session
 *  (role `authenticated`), so anon-key-only, expired, and forged tokens
 *  all fail here. Verification failures fail closed: an unreachable
 *  verification endpoint is a 503, never a pass-through. */
async function verifyCaller(request, env, fetchImpl) {
  const header = request.headers.get('authorization') ?? '';
  const match = BEARER_PATTERN.exec(header);
  if (!match) {
    return { ok: false, error: 'Unauthorized', status: 401 };
  }
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const anonKey = env.SUPABASE_ANON_KEY;
  if (!base || !anonKey) {
    return { ok: false, error: 'Speech service is not configured', status: 503 };
  }
  try {
    const response = await fetchImpl(`${base}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${match[1]}`,
      },
    });
    if (!response.ok) {
      return { ok: false, error: 'Unauthorized', status: 401 };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Speech service is temporarily unavailable', status: 503 };
  }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
  });
}
