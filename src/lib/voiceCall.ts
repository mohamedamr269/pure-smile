/** Patient-facing copy for the in-chat voice-call choice. */
export const voiceCallCopy = {
  ar: {
    writtenChat: 'متابعة المحادثة بالكتابة',
    voiceCall: 'ابدأ مكالمة صوتية داخل المحادثة',
    notice: 'سيطلب الموقع إذن استخدام الميكروفون. يمكنك إنهاء المكالمة في أي وقت.',
    connecting: 'جارٍ الاتصال بمساعد العيادة…',
    connected: 'المساعد متصل. يمكنك التحدث أو كتابة رسالة.',
    endCall: 'إنهاء المكالمة',
    retry: 'إعادة المحاولة',
    continueText: 'المتابعة بالكتابة',
    unavailable: 'تعذر بدء المكالمة الآن. حاول مرة أخرى أو تابع بالكتابة.',
    microphone: 'اسمح باستخدام الميكروفون لبدء المكالمة.',
  },
  en: {
    writtenChat: 'Continue the written chat',
    voiceCall: 'Start an in-chat voice call',
    notice: 'The site will ask for microphone access. You can end the call at any time.',
    connecting: 'Connecting to the clinic assistant…',
    connected: 'Assistant connected. Speak or type a message.',
    endCall: 'End call',
    retry: 'Try again',
    continueText: 'Continue with text',
    unavailable: 'The voice call could not start. Retry or continue by text.',
    microphone: 'Allow microphone access to start the call.',
  },
} as const;

