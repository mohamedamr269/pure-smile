export const CHAT_PROVIDER_TIMEOUT_MS = 45_000;

export function fetchChatProvider(
  url: string,
  headers: Headers,
  payload: unknown,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CHAT_PROVIDER_TIMEOUT_MS,
): Promise<Response> {
  return fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}