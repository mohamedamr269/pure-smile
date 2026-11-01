// Proxies chat audio synthesis so the Bland API key remains server-side.
// Configure BLAND_API_KEY and BLAND_VOICE_ID with `supabase secrets set`.

const MAX_TEXT_LENGTH = 5000;

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders() });
  }

  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const apiKey = Deno.env.get('BLAND_API_KEY');
  const voiceId = Deno.env.get('BLAND_VOICE_ID');
  if (!apiKey || !voiceId) {
    return json({ error: 'Speech service is not configured' }, 503);
  }

  let body: { text?: unknown };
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

  let upstream: Response;
  try {
    upstream = await fetch('https://api.bland.ai/v2/tts', {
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
});

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
  });
}
