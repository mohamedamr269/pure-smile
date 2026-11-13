// Regression test for the chat webhook's media validation seam.
//
// `supabase/functions/chat-webhook/validation.ts` decides whether an
// uploaded attachment is acceptable before the webhook forwards it to the
// chat provider. Patients' MP3 files arrive with the MIME type `audio/mp3`
// in many browsers and upload tools (the canonical name is `audio/mpeg`),
// so the allowlist must accept both or the chat shows the generic
// "could not send" failure for a perfectly valid MP3 attachment.
//
// These tests run on Node 22 — no Deno, no network, no Supabase project.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { validateRequest } = await import(
  '../../supabase/functions/chat-webhook/validation.ts'
);

const tinyBase64 = 'AAAA'; // 3 bytes of filler; size is not under test

const voiceContent = (mimeType) => ({
  type: 'voice',
  content: `data:${mimeType};base64,${tinyBase64}`,
});

describe('chat webhook media validation: patient audio attachments', () => {
  test('canonical audio/mpeg data URLs are accepted', () => {
    const result = validateRequest(voiceContent('audio/mpeg'));
    assert.equal(result.ok, true, 'canonical MP3 MIME must be accepted');
  });

  test('the common audio/mp3 MIME is accepted like audio/mpeg (the reported bug)', () => {
    // Reported symptom: a 335 kB audio.mp3 with Mime Type `audio/mp3`
    // fails the webhook and the chat falls back to the generic error.
    const result = validateRequest(voiceContent('audio/mp3'));
    assert.equal(result.ok, true, 'audio/mp3 must be accepted the same as audio/mpeg');
    assert.equal(result.ok === true && result.request.type, 'voice');
  });

  test('unsupported media types stay rejected', () => {
    assert.equal(validateRequest(voiceContent('audio/flac')).ok, false, 'unknown audio must still be rejected');
    assert.equal(validateRequest(voiceContent('image/svg+xml')).ok, false, 'SVG must stay rejected');
    assert.equal(validateRequest({ type: 'voice', content: 'not-a-data-url' }).ok, false,
      'non-data-URL media must still be rejected');
  });
});
