// Link-based ElevenLabs voice-call seam (issue #135).
//
// The clinic chat offers a voice conversation with the Milo agent as a
// link-based trial: the patient activates a clearly-labeled action and the
// ElevenLabs Talk To page opens in a separate tab with safe external-link
// behavior. The voice experience stays hosted by ElevenLabs — nothing here
// embeds it, captures audio, or touches the chat webhook or appointment
// APIs. The open happens only through this helper, only when the patient
// activates the action.

/** The Milo Talk To agent URL, verbatim from the clinic's configuration. */
export const MILO_TALK_TO_URL =
  'https://elevenlabs.io/app/talk-to?agent_id=agent_4701m77w423dfhjav7q5z2n5vv5m';

type OpenTarget = { open: (url: string, target: string, features: string) => unknown };

/**
 * Open the Milo Talk To agent in a separate browser tab. Only the window
 * handed in is used, so the component stays in control of when the patient
 * has actually activated the action.
 */
export function openVoiceCall(win: OpenTarget): unknown {
  return win.open(MILO_TALK_TO_URL, '_blank', 'noopener,noreferrer');
}

/**
 * Patient-facing copy for the chat's voice-call choice, following the
 * site's selected language. The notice makes clear that the voice
 * conversation opens separately on ElevenLabs and leaves the website.
 */
export const voiceCallCopy = {
  ar: {
    writtenChat: 'متابعة المحادثة بالكتابة',
    voiceCall: 'ابدأ مكالمة صوتية مع ميلو',
    notice: 'المحادثة الصوتية تُفتح في نافذة منفصلة على منصة إيليفن لابس وتترك موقع العيادة.',
  },
  en: {
    writtenChat: 'Continue the written chat',
    voiceCall: 'Start a voice call with Milo',
    notice: 'The voice conversation opens separately on ElevenLabs in a new tab and leaves the clinic website.',
  },
} as const;

