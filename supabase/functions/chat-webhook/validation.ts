// Pure request validation for the chat webhook (extracted from index.ts so
// tests can run it under Node without Deno APIs). No side effects, no I/O.

export const MAX_TEXT_LENGTH = 2_000;
export const MAX_MEDIA_DATA_URL_LENGTH = 3_000_000;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// Media arrives as a data URL. MP3 files are reported by browsers and
// upload tools as either the canonical `audio/mpeg` or the common
// `audio/mp3`, so the allowlist accepts both.
export const MEDIA_DATA_URL = /^data:(image\/(?:jpeg|png|webp)|audio\/(?:webm|wav|mpeg|mp3|mp4|ogg));base64,([A-Za-z0-9+/]+={0,2})$/;

export type MessageType = 'text' | 'voice' | 'image';
export type ChatRequest = {
  session_id?: unknown;
  message_id?: unknown;
  type?: unknown;
  content?: unknown;
  duration_seconds?: unknown;
};

export function validateRequest(value: unknown): { ok: true; request: { sessionId: string; messageId: string; type: MessageType; content: string; durationSeconds?: number } } | { ok: false; error: string } {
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
