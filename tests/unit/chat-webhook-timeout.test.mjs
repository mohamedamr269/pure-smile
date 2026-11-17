import { test } from 'node:test';
import assert from 'node:assert/strict';

const { CHAT_PROVIDER_TIMEOUT_MS, fetchChatProvider } = await import(
  '../../supabase/functions/chat-webhook/provider.ts'
);

test('chat provider timeout allows the observed 24.356-second n8n execution to finish', () => {
  assert.ok(CHAT_PROVIDER_TIMEOUT_MS > 24_356);
  assert.equal(CHAT_PROVIDER_TIMEOUT_MS, 45_000);
});

test('chat provider request still aborts when its configured timeout is reached', async () => {
  let observedSignal;
  const fetchImpl = (_url, init) => {
    observedSignal = init.signal;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  };

  const keepAlive = setTimeout(() => {}, 100);
  try {
    await assert.rejects(
      fetchChatProvider('https://example.com/webhook', new Headers(), {}, fetchImpl, 10),
      { name: 'TimeoutError' },
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(observedSignal.aborted, true);
});