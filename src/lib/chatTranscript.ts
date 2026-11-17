export type VoiceRole = 'user' | 'agent';
export type RecentTypedMessage = { text: string; timestamp: number };

/** Preserve user input for the active voice agent; the existing written-chat
 * path keeps its trim behavior before posting to the chat webhook. */
export function routeTextMessage(text: string, voiceSessionActive: boolean) {
  if (!text.trim()) return null;
  return voiceSessionActive
    ? { channel: 'voice' as const, text }
    : { channel: 'webhook' as const, text: text.trim() };
}

/** ElevenLabs may echo a typed turn as a user message. Suppress only an exact
 * user-text duplicate during the short echo window; spoken turns stay visible. */
export function isTypedVoiceEcho(
  role: VoiceRole,
  text: string,
  recentTypedMessages: RecentTypedMessage[],
  now: number,
  windowMs = 3_000,
): boolean {
  return role === 'user' && recentTypedMessages.some((typed) =>
    typed.text === text && now >= typed.timestamp && now - typed.timestamp <= windowMs
  );
}
