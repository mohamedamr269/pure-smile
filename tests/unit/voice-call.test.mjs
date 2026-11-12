// Unit tests for the link-based ElevenLabs voice-call seam (issue #135).
//
// `src/lib/voiceCall.ts` holds the voice-call destination and the open
// behavior for the clinic chat's voice option: the patient clicks a
// clearly-labeled action and the exact Milo Talk To URL opens in a
// separate tab with safe external-link behavior. The voice experience
// stays hosted by ElevenLabs; nothing here touches the chat webhook or
// appointment APIs.
//
// These tests run on Node 22 with a fake window — no network, no browser.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { MILO_TALK_TO_URL, openVoiceCall, voiceCallCopy } = await import('../../src/lib/voiceCall.ts');

// Independent source of truth: the URL specified verbatim in issue #135.
const SPEC_URL =
  'https://elevenlabs.io/app/talk-to?agent_id=agent_4701m77w423dfhjav7q5z2n5vv5m';

describe('openVoiceCall: the voice-call action opens the exact Milo Talk To URL', () => {
  test('opens the exact agent URL from the spec in a separate tab', () => {
    const opened = [];
    const win = {
      open: (url, target, features) => {
        opened.push({ url, target, features });
        return null;
      },
    };

    const result = openVoiceCall(win);

    assert.equal(result, null, 'surfaces the window.open result');
    assert.deepEqual(opened, [
      {
        url: SPEC_URL,
        target: '_blank',
        features: 'noopener,noreferrer',
      },
    ]);
  });

  test('opens through the window it is given, never a global one', () => {
    // Dependency injection keeps the action explicit and testable: the
    // component decides when to open; the seam only ever uses the window
    // handed to it.
    const globalWin = {
      open: () => {
        throw new Error('window.open must never be reached via a global');
      },
    };
    const localOpened = [];
    const localWin = {
      open: (...args) => {
        localOpened.push(args);
        return 'tab';
      },
    };
    globalThis.window = globalWin;
    try {
      assert.equal(openVoiceCall(localWin), 'tab');
      assert.equal(localOpened.length, 1);
    } finally {
      delete globalThis.window;
    }
  });

  test('the constant equals the spec URL so the link target cannot drift', () => {
    assert.equal(MILO_TALK_TO_URL, SPEC_URL);
  });
});

describe('voiceCallCopy: bilingual labels and the ElevenLabs notice', () => {
  test('English copy names both options and the separate ElevenLabs destination', () => {
    const copy = voiceCallCopy.en;
    assert.match(copy.writtenChat, /(chat|type|written)/i, 'written-chat option labeled');
    assert.match(copy.voiceCall, /voice/i, 'voice-call option labeled');
    assert.match(copy.notice, /ElevenLabs/i, 'notice names the external destination');
    assert.match(copy.notice, /(separate|new tab)/i, 'notice says it opens separately');
  });

  test('Arabic copy mirrors the same meaning for Arabic-speaking patients', () => {
    const copy = voiceCallCopy.ar;
    assert.match(copy.writtenChat, /كتاب/, 'written-chat option labeled in Arabic');
    assert.match(copy.voiceCall, /صوتي/, 'voice-call option labeled in Arabic');
    assert.match(copy.notice, /(إيليفن|اليفن)/, 'notice names ElevenLabs in Arabic');
    assert.match(copy.notice, /(نافذة|منفصل)/, 'notice says it opens separately in Arabic');
  });
});
