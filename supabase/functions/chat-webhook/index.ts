const MAX_TEXT_LENGTH = 2_000;
const MAX_MEDIA_DATA_URL_LENGTH = 3_000_000;
const MAX_REPLY_LENGTH = 4_000;
const MAX_PROVIDER_MEDIA_BYTES = 10_000_000;
const WEBHOOK_TIMEOUT_MS = 20_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MEDIA_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|audio\/(?:webm|wav|mpeg|mp4|ogg));base64,([A-Za-z0-9+/]+={0,2})$/;

type MessageType = 'text' | 'voice' | 'image';
type ChatRequest = {
  session_id?: unknown;
  message_id?: unknown;
  type?: unknown;
  content?: unknown;
  duration_seconds?: unknown;
};

const corsHeaders = (origin: string | null, allowedOrigins: Set<string>) => {
  const headers = new Headers({
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Expose-Headers': 'x-chat-session-id, x-chat-message-id, x-chat-reply-message-id',
    'Vary': 'Origin',
  });
  if (origin && allowedOrigins.has(origin)) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
};

function configuredOrigins(env: Record<string, string>): Set<string> {
  const values = [
    ...(env.CHAT_ALLOWED_ORIGINS ?? '').split(','),
    env.PUBLIC_APP_URL ?? '',
    'https://pure-smile-clinic-egypt.vercel.app',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ];
  return new Set(values.map((value) => {
    try { return new URL(value.trim()).origin; } catch { return ''; }
  }).filter(Boolean));
}

function webhookUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const isIpLiteral = host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    if (url.protocol !== 'https:' || url.username || url.password || isIpLiteral || host === 'localhost' || host.endsWith('.localhost')) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function validateRequest(value: unknown): { ok: true; request: { sessionId: string; messageId: string; type: MessageType; content: string; durationSeconds?: number } } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'invalid_request' };
  const body = value as ChatRequest;
  const type = body.type;
  if (type !== 'text' && type !== 'voice' && type !== 'image') return { ok: false, error: 'invalid_message_type' };
  if (body.session_id !== undefined && body.session_id !== null && (typeof body.session_id !== 'string' || !UUID_PATTERN.test(body.session_id))) {
    return { ok: false, error: 'invalid_session_id' };
  }
  if (body.message_id !== undefined && body.message_id !== null && (typeof body.message_id !== 'string' || !UUID_PATTERN.test(body.message_id))) {
    return { ok: false, error: 'invalid_message_id' };
  }
  if (typeof body.content !== 'string') return { ok: false, error: 'invalid_content' };

  if (type === 'text') {
    const content = body.content.trim();
    if (!content || content.length > MAX_TEXT_LENGTH || CONTROL_CHARACTERS.test(content)) return { ok: false, error: 'invalid_text' };
    return {
      ok: true,
      request: {
        sessionId: typeof body.session_id === 'string' ? body.session_id : crypto.randomUUID(),
        messageId: typeof body.message_id === 'string' ? body.message_id : crypto.randomUUID(),
        type,
        content,
      },
    };
  }

  if (body.content.length > MAX_MEDIA_DATA_URL_LENGTH || !MEDIA_DATA_URL.test(body.content)) {
    return { ok: false, error: 'invalid_media' };
  }
  const durationSeconds = body.duration_seconds;
  if (type === 'voice' && durationSeconds !== undefined && (!Number.isInteger(durationSeconds) || Number(durationSeconds) < 1 || Number(durationSeconds) > 120)) {
    return { ok: false, error: 'invalid_duration' };
  }
  return {
    ok: true,
    request: {
      sessionId: typeof body.session_id === 'string' ? body.session_id : crypto.randomUUID(),
      messageId: typeof body.message_id === 'string' ? body.message_id : crypto.randomUUID(),
      type,
      content: body.content,
      ...(type === 'voice' && Number.isInteger(durationSeconds) ? { durationSeconds: Number(durationSeconds) } : {}),
    },
  };
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('response_too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function readLimitedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('response_too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function mediaContentType(response: Response): string | null {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
  return /^(audio|image|video)\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(contentType) && contentType !== 'image/svg+xml'
    ? contentType
    : null;
}

function getReply(value: unknown): string | null {
  const find = (item: unknown, depth: number): string | null => {
    if (typeof item === 'string') return item.trim().slice(0, MAX_REPLY_LENGTH) || null;
    if (depth > 3 || !item || typeof item !== 'object') return null;
    if (Array.isArray(item)) {
      for (const entry of item) {
        const found = find(entry, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = item as Record<string, unknown>;
    for (const key of ['reply', 'output', 'text', 'answer', 'response', 'message', 'content', 'data']) {
      const found = find(record[key], depth + 1);
      if (found) return found;
    }
    return null;
  };
  return find(value, 0);
}

function jsonResponse(body: unknown, status: number, headers: Headers): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}

Deno.serve(async (request) => {
  const env = Deno.env.toObject();
  const origin = request.headers.get('origin');
  const allowedOrigins = configuredOrigins(env);
  const headers = corsHeaders(origin, allowedOrigins);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405, headers);
  if (origin && !allowedOrigins.has(origin)) return jsonResponse({ ok: false, error: 'origin_not_allowed' }, 403, headers);
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return jsonResponse({ ok: false, error: 'content_type_must_be_json' }, 415, headers);
  }

  const rawWebhookUrl = env.CHAT_WEBHOOK_URL;
  const url = rawWebhookUrl ? webhookUrl(rawWebhookUrl) : null;
  const headerName = env.CHAT_WEBHOOK_HEADER_NAME?.trim() ?? '';
  const headerValue = env.CHAT_WEBHOOK_HEADER_VALUE ?? '';
  if (!url || Boolean(headerName) !== Boolean(headerValue) || (headerName && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName))) {
    return jsonResponse({ ok: false, error: 'chat_unavailable' }, 503, headers);
  }

  let rawBody: string;
  try {
    rawBody = await readLimitedBody(request, 3_100_000);
  } catch {
    return jsonResponse({ ok: false, error: 'request_too_large' }, 413, headers);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return jsonResponse({ ok: false, error: 'invalid_json' }, 400, headers); }
  const validated = validateRequest(parsed);
  if (!validated.ok) return jsonResponse({ ok: false, error: validated.error }, 400, headers);

  const { sessionId, messageId, type, content, durationSeconds } = validated.request;
  const replyMessageId = crypto.randomUUID();
  const payload = {
    session_id: sessionId,
    sessionId,
    message_id: messageId,
    messageId,
    type,
    content,
    ...(type === 'text' ? { text: content, chatInput: content } : {}),
    ...(durationSeconds ? { duration_seconds: durationSeconds } : {}),
  };
  const outboundHeaders = new Headers({ 'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, audio/*, image/*, video/*' });
  if (headerName && headerValue) outboundHeaders.set(headerName, headerValue);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: outboundHeaders,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) return jsonResponse({ ok: false, error: 'chat_provider_unavailable' }, 502, headers);

    const providerMediaType = mediaContentType(response);
    if (providerMediaType) {
      const mediaBytes = await readLimitedBytes(response, MAX_PROVIDER_MEDIA_BYTES);
      if (mediaBytes.byteLength === 0) return jsonResponse({ ok: false, error: 'empty_provider_response' }, 502, headers);

      // Preserve the provider's validated media MIME so the browser can select
      // the correct renderer directly from Content-Type.
      headers.set('Content-Type', providerMediaType);
      headers.set('Cache-Control', 'no-store');
      headers.set('X-Chat-Session-Id', sessionId);
      headers.set('X-Chat-Message-Id', messageId);
      headers.set('X-Chat-Reply-Message-Id', replyMessageId);
      return new Response(mediaBytes, { status: 200, headers });
    }

    const responseText = await readLimitedBody(response, 64_000);
    let responseBody: unknown = responseText;
    const responseContentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    if (responseContentType === 'application/json' || responseContentType.endsWith('+json')) {
      try { responseBody = JSON.parse(responseText); } catch { return jsonResponse({ ok: false, error: 'invalid_provider_response' }, 502, headers); }
    }
    const reply = getReply(responseBody);
    if (!reply) return jsonResponse({ ok: false, error: 'empty_provider_response' }, 502, headers);
    return jsonResponse({
      ok: true,
      session_id: sessionId,
      message_id: messageId,
      reply_message_id: replyMessageId,
      reply,
      type: 'text',
    }, 200, headers);
  } catch {
    return jsonResponse({ ok: false, error: 'chat_provider_unavailable' }, 502, headers);
  }
});
