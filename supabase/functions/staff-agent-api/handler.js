// Authenticated staff-only session broker for the embedded ElevenLabs copilot.
// Supabase validates the caller and staff_members RLS exposes only the caller's
// own active role row. The service-role key and ElevenLabs key never leave here.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_ID = /^agent_[A-Za-z0-9]+$/;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type',
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

class ApiError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: CORS });
const fail = (code, status) => send({ error: { code } }, status);

export function makeHandler(deps = {}) {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const anonKey = env.SUPABASE_ANON_KEY;
  const elevenLabsKey = env.ELEVENLABS_API_KEY;
  const agentId = env.ELEVENLABS_STAFF_AGENT_ID;

  const requireToken = (req) => {
    const match = /^Bearer\s+([A-Za-z0-9._~-]{20,4096})$/i.exec(req.headers.get('authorization') ?? '');
    if (!match) throw new ApiError('unauthorized', 401);
    return match[1];
  };

  const requestSupabase = async (url, token) => {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { apikey: anonKey, authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ApiError('backend_unavailable', 503);
    }
    if (response.status === 401) throw new ApiError('unauthorized', 401);
    if (response.status === 403) throw new ApiError('forbidden', 403);
    if (!response.ok) throw new ApiError('backend_unavailable', 503);
    try {
      return await response.json();
    } catch {
      throw new ApiError('backend_unavailable', 503);
    }
  };

  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'POST') return fail('method_not_allowed', 405);
    if (!base || !anonKey) return fail('backend_not_configured', 503);
    if (!elevenLabsKey || !AGENT_ID.test(agentId ?? '')) return fail('copilot_unavailable', 503);

    try {
      const path = new URL(req.url).pathname.replace(/\/+$/, '');
      if (!path.endsWith('/v1/staff/agent/session')) return fail('not_found', 404);
      const token = requireToken(req);
      const user = await requestSupabase(`${base}/auth/v1/user`, token);
      if (!UUID.test(user?.id ?? '')) throw new ApiError('unauthorized', 401);

      const query = new URLSearchParams({
        select: 'role,is_active',
        user_id: `eq.${user.id}`,
      });
      const staffRows = await requestSupabase(`${base}/rest/v1/staff_members?${query}`, token);
      const staff = Array.isArray(staffRows) && staffRows.length === 1 ? staffRows[0] : null;
      if (!staff || staff.is_active !== true || !['receptionist', 'administrator'].includes(staff.role)) {
        throw new ApiError('forbidden', 403);
      }

      let response;
      try {
        const tokenUrl = new URL('https://api.elevenlabs.io/v1/convai/conversation/token');
        tokenUrl.searchParams.set('agent_id', agentId);
        tokenUrl.searchParams.set('participant_name', `staff-${user.id}`);
        response = await fetchImpl(tokenUrl, {
          method: 'GET',
          headers: { 'xi-api-key': elevenLabsKey },
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        throw new ApiError('copilot_unavailable', 503);
      }
      if (!response.ok) throw new ApiError('copilot_unavailable', 503);
      let session;
      try {
        session = await response.json();
      } catch {
        throw new ApiError('copilot_unavailable', 503);
      }
      if (typeof session?.token !== 'string' || session.token.length < 16 || session.token.length > 4096) {
        throw new ApiError('copilot_unavailable', 503);
      }

      return send({ data: { conversation_token: session.token, role: staff.role } });
    } catch (error) {
      if (error instanceof ApiError) return fail(error.code, error.status);
      return fail('internal_error', 500);
    }
  };
}
