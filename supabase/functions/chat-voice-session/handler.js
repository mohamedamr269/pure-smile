const DEFAULT_ORIGIN = 'https://pure-smile-clinic-egypt.vercel.app';
const RATE_LIMIT = 5;
const RATE_WINDOW_SECONDS = 60;
const GLOBAL_RATE_LIMIT = 120;
const GLOBAL_RATE_WINDOW_SECONDS = 60;
const ELEVENLABS_SIGNED_URL = 'https://api.elevenlabs.io/v1/convai/conversation/get-signed-url';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const sha256Hex = async (value) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

function configuredOrigins(env) {
  return new Set([
    DEFAULT_ORIGIN,
    ...(env.CHAT_ALLOWED_ORIGINS ?? '').split(','),
    env.PUBLIC_APP_URL ?? '',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ].map((raw) => {
    try { return new URL(raw.trim()).origin; } catch { return ''; }
  }).filter(Boolean));
}

function response(body, status, origin) {
  const headers = corsHeaders(origin);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}

function corsHeaders(origin) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
    'access-control-allow-methods': 'POST, OPTIONS',
    vary: 'Origin',
  });
  if (origin) headers.set('access-control-allow-origin', origin);
  return headers;
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async function handler(request) {
    const origin = request.headers.get('origin');
    const origins = configuredOrigins(env);
    const allowedOrigin = origin && origins.has(origin) ? origin : null;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }
    if (request.method !== 'POST') return response({ ok: false, code: 'method_not_allowed' }, 405, allowedOrigin);
    if (!origin || !allowedOrigin) return response({ ok: false, code: 'origin_not_allowed' }, 403, null);

    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ELEVENLABS_CHAT_API_KEY, ELEVENLABS_CHAT_AGENT_ID } = env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY
      || !ELEVENLABS_CHAT_API_KEY
      || !/^agent_[A-Za-z0-9_-]{8,}$/.test(ELEVENLABS_CHAT_AGENT_ID ?? '')) {
      return response({ ok: false, code: 'voice_not_configured' }, 503, allowedOrigin);
    }

    const forwardedFor = request.headers.get('x-forwarded-for') ?? '';
    try {
      const [clientKey, globalKey] = await Promise.all([
        sha256Hex(`${forwardedFor}\npublic-chat-voice`),
        sha256Hex('public-chat-voice\n__global__'),
      ]);
      const serviceHeaders = {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'content-type': 'application/json',
      };
      const [clientLimit, globalLimit] = await Promise.all([
        fetchImpl(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/rpc/check_public_api_rate_limit`, {
          method: 'POST', headers: serviceHeaders,
          body: JSON.stringify({ p_client_key: clientKey, p_limit: RATE_LIMIT, p_window_seconds: RATE_WINDOW_SECONDS }),
        }),
        fetchImpl(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/rpc/check_public_api_rate_limit`, {
          method: 'POST', headers: serviceHeaders,
          body: JSON.stringify({ p_client_key: globalKey, p_limit: GLOBAL_RATE_LIMIT, p_window_seconds: GLOBAL_RATE_WINDOW_SECONDS }),
        }),
      ]);
      if (!clientLimit.ok || !globalLimit.ok) return response({ ok: false, code: 'voice_unavailable' }, 503, allowedOrigin);
      const verdicts = await Promise.all([readJson(clientLimit), readJson(globalLimit)]);
      if (!verdicts.every(isRecord)) return response({ ok: false, code: 'voice_unavailable' }, 503, allowedOrigin);
      const refused = verdicts.find((verdict) => verdict.allowed === false);
      if (refused) {
        const retryAfter = Number(refused.retry_after_seconds);
        const result = response({ ok: false, code: 'rate_limited' }, 429, allowedOrigin);
        result.headers.set('retry-after', String(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : RATE_WINDOW_SECONDS));
        return result;
      }
    } catch {
      return response({ ok: false, code: 'voice_unavailable' }, 503, allowedOrigin);
    }

    try {
      const upstream = await fetchImpl(`${ELEVENLABS_SIGNED_URL}?agent_id=${encodeURIComponent(ELEVENLABS_CHAT_AGENT_ID)}`, {
        method: 'GET',
        headers: { 'xi-api-key': ELEVENLABS_CHAT_API_KEY, accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const body = await readJson(upstream);
      const signedUrl = isRecord(body) && typeof body.signed_url === 'string' ? body.signed_url : '';
      let parsedUrl;
      try { parsedUrl = new URL(signedUrl); } catch { parsedUrl = null; }
      if (!upstream.ok || !parsedUrl || parsedUrl.protocol !== 'wss:'
        || parsedUrl.hostname !== 'api.elevenlabs.io'
        || parsedUrl.pathname !== '/v1/convai/conversation'
        || parsedUrl.searchParams.get('agent_id') !== ELEVENLABS_CHAT_AGENT_ID) {
        return response({ ok: false, code: 'voice_provider_unavailable' }, 502, allowedOrigin);
      }
      return response({ ok: true, code: null, data: { signed_url: signedUrl } }, 200, allowedOrigin);
    } catch {
      return response({ ok: false, code: 'voice_provider_unavailable' }, 502, allowedOrigin);
    }
  };
}
