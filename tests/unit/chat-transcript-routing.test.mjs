import test from 'node:test';
import assert from 'node:assert/strict';
import { isTypedVoiceEcho, routeTextMessage } from '../../src/lib/chatTranscript.ts';

test('voice-mode typed text is preserved exactly for the voice session', () => {
  const text = '+201243536484';
  assert.deepEqual(routeTextMessage(text, true), { channel: 'voice', text });
  assert.deepEqual(routeTextMessage('2MHR8ZZP', true), { channel: 'voice', text: '2MHR8ZZP' });
});

test('written chat keeps its existing trim behavior and empty input is ignored', () => {
  assert.deepEqual(routeTextMessage('  hello  ', false), { channel: 'webhook', text: 'hello' });
  assert.equal(routeTextMessage('  \n ', true), null);
});

test('only exact recent typed user echoes are suppressed', () => {
  const recent = [{ text: '+201243536484', timestamp: 1_000 }];
  assert.equal(isTypedVoiceEcho('user', '+201243536484', recent, 3_999), true);
  assert.equal(isTypedVoiceEcho('user', '+201243536484', recent, 4_001), false);
  assert.equal(isTypedVoiceEcho('user', '+201243536485', recent, 2_000), false);
  assert.equal(isTypedVoiceEcho('agent', '+201243536484', recent, 2_000), false);
});
