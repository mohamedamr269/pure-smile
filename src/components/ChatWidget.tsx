import { useState, useRef, useEffect, useCallback } from 'react';
import { Conversation } from '@elevenlabs/client';
import {
  X,
  Send,
  Mic,
  ImagePlus,
  Calendar,
  Stethoscope,
  Clock,
  Sparkles,
  MessageCircle,
  Phone,
  Copy,
  Check,
} from 'lucide-react';
import { useLanguage } from '../lib/language-context';
import { supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase';
import { voiceCallCopy } from '../lib/voiceCall';
import { isTypedVoiceEcho, routeTextMessage } from '../lib/chatTranscript';

const MAX_TEXT_LENGTH = 2_000;
const MAX_MEDIA_BYTES = 2 * 1024 * 1024;
const MAX_PROVIDER_MEDIA_BYTES = 10_000_000;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_AUDIO_TYPES = new Set(['audio/webm', 'audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/ogg']);

function loadChatSessionId(): string | null {
  try {
    const value = sessionStorage.getItem('pure-smile-chat-session');
    return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

type Message = {
  id: string;
  role: 'user' | 'agent';
  type: 'text' | 'image' | 'voice' | 'media' | 'booking';
  text: string;
  mediaType?: string;
  duration?: number;
  timestamp: number;
  source: 'voice' | 'typed';
};

type MessageInput = Omit<Message, 'source'> & { source?: Message['source'] };

const welcomeMessage: Message = {
  id: 'welcome',
  role: 'agent',
  type: 'text',
  text: "Hi! I'm your virtual dental assistant. I can help you book an appointment or answer questions about our services. How can I help?",
  timestamp: Date.now(),
  source: 'typed',
};

const quickReplies = [
  { label: 'Book an appointment', icon: Calendar, action: 'booking' },
  { label: 'See our services', icon: Stethoscope, action: 'services' },
  { label: 'Clinic hours', icon: Clock, action: 'hours' },
];

// Shared shape for the chat entry options (issue #135): both actions keep
// the same layout and keyboard-focus ring; color tokens differ per action.
const ENTRY_OPTION_BASE_CLASS =
  'flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 text-left shadow-sm w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400';

const botResponses: Record<string, string> = {
  booking: "I'd be happy to help you book an appointment! You can reserve a slot right here on our booking page. Just tap the button below to get started.",
  services: 'Please see the Services page for the current clinic service list, or use the booking page to choose an available service.',
  hours: 'Clinic hours are Saturday to Thursday, 10:00 AM to 10:00 PM Cairo time. Fridays are by appointment.',
  hello: "Hello! How can I help you with your dental care today?",
  hi: "Hi there! What can I do for you today? You can ask me about our services, book an appointment, or check our opening hours.",
  price: "Our pricing varies by treatment. For specific pricing, I'd recommend booking a consultation where our doctors can assess your needs and give you a personalized quote. Would you like to book?",
  pain: 'For advice about symptoms or treatment, please contact the clinic or book an appointment so a clinician can assess your needs.',
  whitening: 'Please see the Services page or ask the clinic for current teeth-whitening details and availability.',
  implants: 'Please see the Services and Doctors pages for current implant information, or use the booking page to check availability.',
  braces: 'Please see the Services and Doctors pages for current orthodontic information, or use the booking page to check availability.',
  default: 'I can help you find the booking page, clinic hours, and service information on this website. For anything else, please contact the clinic.',
};

function getBotResponse(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes('book') || lower.includes('appointment') || lower.includes('schedule')) return botResponses.booking;
  if (lower.includes('service') || lower.includes('treatment')) return botResponses.services;
  if (lower.includes('hour') || lower.includes('open') || lower.includes('time')) return botResponses.hours;
  if (lower.includes('hi') && lower.length < 5) return botResponses.hi;
  if (lower.includes('hello')) return botResponses.hello;
  if (lower.includes('price') || lower.includes('cost') || lower.includes('how much')) return botResponses.price;
  if (lower.includes('pain') || lower.includes('scared') || lower.includes('afraid') || lower.includes('anxious')) return botResponses.pain;
  if (lower.includes('whiten')) return botResponses.whitening;
  if (lower.includes('implant')) return botResponses.implants;
  if (lower.includes('brace') || lower.includes('align') || lower.includes('straight')) return botResponses.braces;
  return botResponses.default;
}

export default function ChatWidget() {
  const { language } = useLanguage();
  const isArabic = language === 'ar';
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([{
    ...welcomeMessage,
    text: isArabic
      ? 'أهلًا بك! أنا مساعد العيادة، أقدر أساعدك في حجز موعد أو الإجابة عن أسئلتك حول خدماتنا. كيف أقدر أساعدك؟'
      : welcomeMessage.text,
  }]);
  const [input, setInput] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [typing, setTyping] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [showNotification, setShowNotification] = useState(true);
  const [sessionId, setSessionId] = useState<string | null>(loadChatSessionId);
  // Patients can choose written chat or a live ElevenLabs conversation in
  // this same panel. The browser receives only a short-lived signed URL.
  const [entryChoice, setEntryChoice] = useState<'undecided' | 'written' | 'voice'>('undecided');
  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [voiceError, setVoiceError] = useState(false);
  const entryCopy = voiceCallCopy[isArabic ? 'ar' : 'en'];
  const sendingRef = useRef(false);
  const mediaObjectUrlsRef = useRef(new Set<string>());
  const voiceConversationRef = useRef<Awaited<ReturnType<typeof Conversation.startSession>> | null>(null);
  const voiceStartAbortRef = useRef<AbortController | null>(null);
  const recentTypedVoiceMessagesRef = useRef<Array<{ text: string; timestamp: number }>>([]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
      setUnreadCount(0);
      setShowNotification(false);
    }
  }, [messages, isOpen, scrollToBottom]);

  useEffect(() => {
    const timer = setTimeout(() => setShowNotification(false), 5000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => () => {
    voiceStartAbortRef.current?.abort();
    void voiceConversationRef.current?.endSession();
  }, []);

  const addMessage = (msg: MessageInput) => {
    setMessages((prev) => [...prev, { ...msg, source: msg.source ?? 'typed' }]);
  };

  const endVoiceConversation = async () => {
    voiceStartAbortRef.current?.abort();
    voiceStartAbortRef.current = null;
    const conversation = voiceConversationRef.current;
    voiceConversationRef.current = null;
    if (conversation) {
      try { await conversation.endSession(); } catch { /* the session may already be disconnected */ }
    }
    setVoiceStatus('idle');
    setVoiceError(false);
    setEntryChoice('written');
  };

  const startVoiceConversation = async () => {
    if (!supabaseUrl || !supabaseAnonKey) {
      setVoiceError(true);
      setVoiceStatus('error');
      setEntryChoice('voice');
      return;
    }

    voiceStartAbortRef.current?.abort();
    const controller = new AbortController();
    voiceStartAbortRef.current = controller;
    setEntryChoice('voice');
    setVoiceStatus('connecting');
    setVoiceError(false);
    try {
      const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/chat-voice-session`, {
        method: 'POST',
        headers: {
          apikey: supabaseAnonKey,
          Authorization: `Bearer ${supabaseAnonKey}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      const signedUrl = body?.data?.signed_url;
      if (!response.ok || typeof signedUrl !== 'string') throw new Error('voice_session_unavailable');
      if (controller.signal.aborted) return;

      const conversation = await Conversation.startSession({
        signedUrl,
        onConnect: () => setVoiceStatus('connected'),
        onDisconnect: () => {
          voiceConversationRef.current = null;
          setVoiceStatus('idle');
          setEntryChoice('written');
        },
        onError: () => {
          setVoiceError(true);
          setVoiceStatus('error');
        },
        onMessage: ({ role, message }) => {
          const content = message.trim();
          if (!content || (role !== 'user' && role !== 'agent')) return;
          const receivedAt = Date.now();
          if (isTypedVoiceEcho(role, message, recentTypedVoiceMessagesRef.current, receivedAt)) return;
          addMessage({
            id: crypto.randomUUID(),
            role,
            type: 'text',
            text: content,
            timestamp: receivedAt,
            source: 'voice',
          });
        },
        clientTools: {
          show_booking_id: async (parameters: Record<string, unknown>) => {
            if (typeof parameters?.booking_id !== 'string' || !parameters.booking_id) return 'invalid booking_id';
            addMessage({
              id: crypto.randomUUID(),
              role: 'agent',
              type: 'booking',
              text: parameters.booking_id,
              timestamp: Date.now(),
              source: 'voice',
            });
            return 'shown';
          },
        },
      });
      if (controller.signal.aborted) {
        await conversation.endSession();
        return;
      }
      voiceConversationRef.current = conversation;
    } catch {
      if (controller.signal.aborted) return;
      setVoiceError(true);
      setVoiceStatus('error');
    } finally {
      if (voiceStartAbortRef.current === controller) voiceStartAbortRef.current = null;
    }
  };

  const sendChatMessage = async (type: Message['type'], content: string, durationSeconds?: number) => {
    if (sendingRef.current) return;
    const cleanContent = type === 'text' ? content.trim() : content;
    if (!cleanContent || (type === 'text' && cleanContent.length > MAX_TEXT_LENGTH)) {
      addMessage({
        id: crypto.randomUUID(), role: 'agent', type: 'text',
        text: isArabic ? 'الرسالة النصية طويلة جدًا. الحد الأقصى 2000 حرف.' : 'That message is too long. Please keep it under 2,000 characters.',
        timestamp: Date.now(),
      });
      return;
    }
    sendingRef.current = true;
    const messageId = crypto.randomUUID();
    const userMsg: Message = {
      id: messageId,
      role: 'user',
      type,
      text: cleanContent,
      duration: durationSeconds,
      timestamp: Date.now(),
      source: 'typed',
    };
    addMessage(userMsg);
    setEntryChoice('written');
    setTyping(true);
    try {
      let replyType: Message['type'] = 'text';
      let replyContent = '';
      let replyMediaType: string | undefined;
      let replyMessageId: string = crypto.randomUUID();
      if (supabase && supabaseUrl && supabaseAnonKey) {
        const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/chat-webhook`, {
          method: 'POST',
          headers: {
            apikey: supabaseAnonKey,
            Authorization: `Bearer ${supabaseAnonKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/plain, audio/*, image/*, video/*',
          },
          body: JSON.stringify({
            session_id: sessionId,
            message_id: messageId,
            type,
            content: cleanContent,
            ...(type === 'voice' && durationSeconds ? { duration_seconds: durationSeconds } : {}),
          }),
        });
        if (!response.ok) throw new Error('Chat request failed');

        const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
        const mediaType = /^(audio|image|video)\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(contentType)
          && contentType !== 'image/svg+xml'
          ? contentType
          : null;
        replyMessageId = response.headers.get('x-chat-reply-message-id') || replyMessageId;
        const responseSessionId = response.headers.get('x-chat-session-id');
        if (responseSessionId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(responseSessionId)) {
          setSessionId(responseSessionId);
          try { sessionStorage.setItem('pure-smile-chat-session', responseSessionId); } catch { /* session remains in memory */ }
        }

        if (mediaType) {
          const blob = await response.blob();
          if (blob.size === 0 || blob.size > MAX_PROVIDER_MEDIA_BYTES) {
            throw new Error('Invalid media reply');
          }
          replyType = 'media';
          replyMediaType = mediaType;
          replyContent = URL.createObjectURL(new Blob([blob], { type: mediaType }));
          mediaObjectUrlsRef.current.add(replyContent);
        } else if (contentType === 'application/json' || contentType.endsWith('+json')) {
          const fallbackResponse = response.clone();
          let data: unknown;
          let parsedJson = true;
          try {
            data = await response.json();
          } catch {
            const fallbackText = await fallbackResponse.text();
            if (!fallbackText.trim() || fallbackText.length > 4_000) throw new Error('Chat request failed');
            replyContent = fallbackText;
            parsedJson = false;
          }
          if (parsedJson) {
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Chat request failed');
            const result = data as { ok?: unknown; reply?: unknown; reply_message_id?: unknown; session_id?: unknown };
            if (result.ok !== true || typeof result.reply !== 'string') throw new Error('Chat request failed');
            replyContent = result.reply;
            replyMessageId = typeof result.reply_message_id === 'string' ? result.reply_message_id : replyMessageId;
            if (typeof result.session_id === 'string') {
              setSessionId(result.session_id);
              try { sessionStorage.setItem('pure-smile-chat-session', result.session_id); } catch { /* session remains in memory */ }
            }
          }
        } else {
          replyContent = await response.text();
          if (!replyContent.trim() || replyContent.length > 4_000) throw new Error('Invalid text reply');
        }
      } else {
        replyContent = type === 'text'
          ? getBotResponse(cleanContent)
          : isArabic
            ? 'استقبلنا رسالتك. يمكنك التواصل مع العيادة إذا احتجت مساعدة إضافية.'
            : 'We received your message. Please contact the clinic if you need more help.';
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      addMessage({
        id: replyMessageId,
        role: 'agent',
        type: replyType,
        text: replyContent,
        ...(replyMediaType ? { mediaType: replyMediaType } : {}),
        timestamp: Date.now(),
      });
      if (!isOpen) setUnreadCount((count) => count + 1);
    } catch {
      addMessage({
        id: crypto.randomUUID(),
        role: 'agent',
        type: 'text',
        text: isArabic
          ? 'تعذر إرسال الرسالة الآن. حاول مرة أخرى بعد قليل.'
          : 'Your message could not be sent. Please try again in a moment.',
        timestamp: Date.now(),
      });
    } finally {
      sendingRef.current = false;
      setTyping(false);
    }
  };

  const sendTextMessage = () => {
    const exactText = input;
    const route = routeTextMessage(exactText, voiceConversationRef.current !== null && voiceStatus === 'connected');
    if (!route) return;
    setInput('');
    if (route.channel === 'voice' && voiceConversationRef.current) {
      const now = Date.now();
      addMessage({
        id: crypto.randomUUID(),
        role: 'user',
        type: 'text',
        text: route.text,
        timestamp: now,
        source: 'typed',
      });
      recentTypedVoiceMessagesRef.current = [
        ...recentTypedVoiceMessagesRef.current.filter((typed) => now - typed.timestamp <= 3_000),
        { text: route.text, timestamp: now },
      ];
      try {
        voiceConversationRef.current.sendUserMessage(route.text);
      } catch {
        addMessage({
          id: crypto.randomUUID(),
          role: 'agent',
          type: 'text',
          text: isArabic ? 'تعذر إرسال الرسالة إلى المساعد الصوتي.' : 'The message could not be sent to the voice assistant.',
          timestamp: Date.now(),
          source: 'voice',
        });
      }
      return;
    }
    void sendChatMessage('text', route.text);
  };

  const closeChat = () => {
    if (voiceConversationRef.current || voiceStartAbortRef.current || voiceStatus !== 'idle') {
      void endVoiceConversation();
    }
    setIsOpen(false);
  };

  const handleQuickReply = (action: string) => {
    void sendChatMessage('text', quickReplies.find((reply) => reply.action === action)?.label ?? action);
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!ALLOWED_IMAGE_TYPES.has(file.type) || file.size > MAX_MEDIA_BYTES) {
      addMessage({
        id: crypto.randomUUID(), role: 'agent', type: 'text',
        text: isArabic ? 'ارفع صورة JPG أو PNG أو WebP لا يتجاوز حجمها 2 ميجابايت.' : 'Upload a JPG, PNG, or WebP image smaller than 2 MB.',
        timestamp: Date.now(),
      });
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') void sendChatMessage('image', reader.result);
    };
    reader.onerror = () => addMessage({
      id: crypto.randomUUID(), role: 'agent', type: 'text',
      text: isArabic ? 'تعذر قراءة الصورة. حاول رفعها مرة أخرى.' : 'The image could not be read. Please upload it again.',
      timestamp: Date.now(),
    });
    reader.readAsDataURL(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const audioType = (recorder.mimeType || 'audio/webm').split(';', 1)[0];
        const blob = new Blob(audioChunksRef.current, { type: audioType });
        stream.getTracks().forEach((track) => track.stop());
        if (!ALLOWED_AUDIO_TYPES.has(blob.type) || blob.size > MAX_MEDIA_BYTES) {
          addMessage({
            id: crypto.randomUUID(), role: 'agent', type: 'text',
            text: isArabic ? 'التسجيل الصوتي غير مدعوم أو أكبر من 2 ميجابايت.' : 'That audio format is not supported or the recording is larger than 2 MB.',
            timestamp: Date.now(),
          });
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') void sendChatMessage('voice', reader.result, recordingTime);
        };
        reader.onerror = () => addMessage({
          id: crypto.randomUUID(), role: 'agent', type: 'text',
          text: isArabic ? 'تعذر قراءة التسجيل. حاول مرة أخرى.' : 'The recording could not be read. Please try again.',
          timestamp: Date.now(),
        });
        reader.readAsDataURL(blob);
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      setRecordingTime(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingTime((t) => t + 1);
      }, 1000);
    } catch {
      setIsRecording(false);
    }
  };

  const stopRecording = () => {
    mediaRecorderRef.current?.stop();
    setIsRecording(false);
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
  };

  useEffect(() => {
    const mediaObjectUrls = mediaObjectUrlsRef.current;
    return () => {
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      for (const objectUrl of mediaObjectUrls) URL.revokeObjectURL(objectUrl);
      mediaObjectUrls.clear();
    };
  }, []);

  return (
    <>
      {/* Floating Button */}
      <div className="fixed bottom-6 right-6 z-50 flex flex-col items-end gap-3">
        {showNotification && !isOpen && (
          <div className="bg-white rounded-2xl shadow-xl border border-neutral-100 p-4 max-w-[240px] animate-slide-in-right relative">
            <button
              onClick={() => setShowNotification(false)}
              className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-neutral-200 hover:bg-neutral-300 flex items-center justify-center transition-colors"
            >
              <X className="w-3.5 h-3.5 text-neutral-600" />
            </button>
            <div className="flex items-center gap-2 mb-1">
              <Sparkles className="w-4 h-4 text-primary-500" />
              <span className="font-semibold text-sm text-neutral-900">{isArabic ? 'مساعد العيادة' : 'Clinic Assistant'}</span>
            </div>
            <p className="text-xs text-neutral-500 leading-relaxed">
              {isArabic ? 'أهلاً بك، هل تحتاج مساعدة بخصوص أسنانك؟' : 'Need help with a dental question? I’m here to chat.'}
            </p>
          </div>
        )}

        <button
          onClick={() => setIsOpen(!isOpen)}
          className="relative w-16 h-16 rounded-full bg-gradient-to-br from-primary-500 to-primary-700 flex items-center justify-center shadow-2xl shadow-primary-600/30 hover:scale-105 transition-all duration-300 group"
          aria-label={isArabic ? 'افتح مساعد بيور سمايل' : 'Open Pure Smile chat assistant'}
        >
          {/* Launcher artwork: the clinic's supplied Pure Smile icon asset.
              Used only here — never as the site logo. */}
          {isOpen ? (
            <X className="w-7 h-7 text-white" />
          ) : (
            <img
              src="/pure-smile-chatbot-icon.jpeg"
              alt=""
              className="w-14 h-14 rounded-full object-cover group-hover:scale-105 transition-transform"
            />
          )}

          {/* Pulsing ring */}
          {!isOpen && (
            <span className="absolute inset-0 rounded-full bg-primary-500 animate-ping opacity-20" />
          )}

          {/* Unread badge */}
          {unreadCount > 0 && !isOpen && (
            <span className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 rounded-full text-white text-xs font-bold flex items-center justify-center border-2 border-white">
              {unreadCount}
            </span>
          )}

          {/* Online indicator */}
          {!isOpen && (
            <span className="absolute bottom-1 right-1 w-3.5 h-3.5 bg-accent-400 rounded-full border-2 border-white" />
          )}
        </button>
      </div>

      {/* Chat Window */}
      {isOpen && (
        <div className="fixed bottom-24 right-4 sm:right-6 z-50 w-[calc(100vw-2rem)] sm:w-[400px] h-[600px] max-h-[calc(100vh-7rem)] bg-white rounded-3xl shadow-2xl border border-neutral-100 flex flex-col overflow-hidden animate-fade-in-up">
          {/* Header */}
          <div className="bg-gradient-to-r from-primary-600 to-primary-700 px-5 py-4 flex items-center gap-3 flex-shrink-0">
            <div className="relative">
              <div className="w-11 h-11 rounded-full bg-white/20 flex items-center justify-center backdrop-blur-sm">
                <MessageCircle className="w-5 h-5 text-white" strokeWidth={1.8} />
              </div>
              <span className="absolute bottom-0 right-0 w-3 h-3 bg-accent-400 rounded-full border-2 border-primary-700" />
            </div>
            <div className="flex-1">
              <h3 className="font-display font-bold text-white text-base">{isArabic ? 'مساعد العيادة' : 'Clinic Assistant'}</h3>
              <p className="text-xs text-primary-100 flex items-center gap-1">
                <span className="w-1.5 h-1.5 bg-accent-400 rounded-full" />
                {isArabic ? 'مساعد العيادة الإلكتروني' : 'Online — Virtual Dental Assistant'}
              </p>
            </div>
            <button onClick={closeChat} className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center transition-colors">
              <X className="w-5 h-5 text-white" />
            </button>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-neutral-50">
            {messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} isArabic={isArabic} />
            ))}
            {typing && (
              <div className="flex items-end gap-2">
                <div className="w-8 h-8 rounded-full bg-primary-100 flex items-center justify-center flex-shrink-0">
                  <MessageCircle className="w-4 h-4 text-primary-600" strokeWidth={1.8} />
                </div>
                <div className="bg-white rounded-2xl rounded-bl-md px-4 py-3 shadow-sm border border-neutral-100">
                  <div className="flex gap-1">
                    <span className="w-2 h-2 bg-neutral-300 rounded-full animate-bounce" style={{ animationDelay: '0s' }} />
                    <span className="w-2 h-2 bg-neutral-300 rounded-full animate-bounce" style={{ animationDelay: '0.15s' }} />
                    <span className="w-2 h-2 bg-neutral-300 rounded-full animate-bounce" style={{ animationDelay: '0.3s' }} />
                  </div>
                </div>
              </div>
            )}

            {/* Entry choice: stay in text chat or start a live in-panel voice call. */}
            {messages.length === 1 && !typing && entryChoice === 'undecided' && (
              <div className="flex flex-col gap-2 pt-2">
                <button
                  onClick={() => setEntryChoice('written')}
                  className={`${ENTRY_OPTION_BASE_CLASS} bg-white border border-primary-100 text-primary-700 hover:bg-primary-50 hover:border-primary-300`}
                >
                  <MessageCircle className="w-4 h-4 text-primary-500 flex-shrink-0" />
                  {entryCopy.writtenChat}
                </button>
                <button
                  onClick={() => { void startVoiceConversation(); }}
                  className={`${ENTRY_OPTION_BASE_CLASS} bg-primary-600 border border-primary-600 text-white hover:bg-primary-700 focus-visible:ring-offset-2`}
                >
                  <Phone className="w-4 h-4 flex-shrink-0" />
                  {entryCopy.voiceCall}
                </button>
                <p className="text-xs text-neutral-500 leading-relaxed px-1" role="note">
                  {entryCopy.notice}
                </p>
              </div>
            )}

            {entryChoice === 'voice' && (
              <div className="flex flex-col gap-2 rounded-2xl border border-primary-100 bg-white p-3 shadow-sm" role="status" aria-live="polite">
                <p className="text-sm text-neutral-700">
                  {voiceStatus === 'connecting' ? entryCopy.connecting
                    : voiceStatus === 'connected' ? entryCopy.connected
                      : voiceError ? entryCopy.unavailable : entryCopy.microphone}
                </p>
                {voiceStatus === 'connected' && (
                  <button
                    type="button"
                    onClick={() => { void endVoiceConversation(); }}
                    className="flex items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
                  >
                    <Phone className="h-4 w-4 rotate-[135deg]" />
                    {entryCopy.endCall}
                  </button>
                )}
                {voiceStatus === 'error' && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => { void startVoiceConversation(); }}
                      className="flex-1 rounded-xl bg-primary-600 px-4 py-2 text-sm font-semibold text-white hover:bg-primary-700"
                    >
                      {entryCopy.retry}
                    </button>
                    <button
                      type="button"
                      onClick={() => { setVoiceStatus('idle'); setEntryChoice('written'); }}
                      className="flex-1 rounded-xl border border-neutral-200 px-4 py-2 text-sm font-semibold text-neutral-700 hover:bg-neutral-50"
                    >
                      {entryCopy.continueText}
                    </button>
                  </div>
                )}
                {voiceStatus === 'connecting' && (
                  <button
                    type="button"
                    onClick={() => { void endVoiceConversation(); }}
                    className="self-start rounded-lg px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100"
                  >
                    {entryCopy.continueText}
                  </button>
                )}
              </div>
            )}

            {/* Quick replies (after the patient chose the written chat) */}
            {messages.length === 1 && !typing && entryChoice === 'written' && (
              <div className="flex flex-col gap-2 pt-2">
                {quickReplies.map((qr) => (
                  <button
                    key={qr.action}
                    onClick={() => handleQuickReply(qr.action)}
                    disabled={typing}
                    className="flex items-center gap-2 px-4 py-2.5 bg-white border border-primary-100 rounded-xl text-sm font-medium text-primary-700 hover:bg-primary-50 hover:border-primary-300 transition-all duration-200 text-left shadow-sm"
                  >
                    <qr.icon className="w-4 h-4 text-primary-500" />
                    {qr.label}
                  </button>
                ))}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Recording overlay */}
          {isRecording && (
            <div className="px-4 py-3 bg-red-50 border-t border-red-100 flex items-center gap-3">
              <div className="flex items-center gap-2 flex-1">
                <span className="w-3 h-3 bg-red-500 rounded-full animate-pulse" />
                <span className="text-sm font-medium text-red-700">Recording... {formatTime(recordingTime)}</span>
              </div>
              <button onClick={stopRecording} className="px-4 py-1.5 bg-red-500 text-white text-sm font-semibold rounded-lg hover:bg-red-600 transition-colors">
                Stop & Send
              </button>
            </div>
          )}

          {/* Input */}
          {!isRecording && (
            <div className="px-3 py-3 border-t border-neutral-100 bg-white flex items-center gap-2 flex-shrink-0">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleImageUpload}
                className="hidden"
              />
              {voiceStatus !== 'connected' && (
                <>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={typing || voiceStatus === 'connecting'}
                    className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary-600 hover:bg-primary-50 transition-all flex-shrink-0"
                    aria-label={isArabic ? 'رفع صورة' : 'Upload image'}
                  >
                    <ImagePlus className="w-5 h-5" />
                  </button>
                  <button
                    onClick={startRecording}
                    disabled={typing || voiceStatus === 'connecting'}
                    className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary-600 hover:bg-primary-50 transition-all flex-shrink-0"
                    aria-label={isArabic ? 'تسجيل رسالة صوتية' : 'Record voice message'}
                  >
                    <Mic className="w-5 h-5" />
                  </button>
                </>
              )}
              {voiceStatus === 'idle' && entryChoice !== 'undecided' && (
                <button
                  type="button"
                  onClick={() => { void startVoiceConversation(); }}
                  className="w-9 h-9 rounded-full flex items-center justify-center text-primary-600 hover:bg-primary-50 transition-all flex-shrink-0"
                  aria-label={entryCopy.voiceCall}
                  title={entryCopy.voiceCall}
                >
                  <Phone className="w-5 h-5" />
                </button>
              )}
              <input
                type="text"
                maxLength={MAX_TEXT_LENGTH}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && sendTextMessage()}
                disabled={typing || voiceStatus === 'connecting'}
                placeholder={isArabic ? 'اكتب رسالة…' : 'Type a message...'}
                className="flex-1 px-3 py-2 text-sm rounded-full bg-neutral-100 border-0 focus:outline-none focus:ring-2 focus:ring-primary-300 transition-all"
              />
              <button
                onClick={sendTextMessage}
                disabled={!input.trim() || typing || voiceStatus === 'connecting'}
                className="w-9 h-9 rounded-full bg-primary-600 text-white flex items-center justify-center hover:bg-primary-700 transition-all flex-shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
                aria-label="Send message"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

function formatTime(seconds: number) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function MessageBubble({ message, isArabic }: { message: Message; isArabic: boolean }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [audioDuration, setAudioDuration] = useState(message.duration ?? 0);

  const isUser = message.role === 'user';

  const togglePlay = () => {
    if (!audioRef.current) return;
    if (playing) {
      audioRef.current.pause();
      setPlaying(false);
    } else {
      void audioRef.current.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    }
  };

  return (
    <div className={`flex items-end gap-2 ${isUser ? 'flex-row-reverse' : ''}`}>
      {/* Avatar */}
      {!isUser && (
        <div className="w-8 h-8 rounded-full bg-primary-100 flex items-center justify-center flex-shrink-0">
          <MessageCircle className="w-4 h-4 text-primary-600" strokeWidth={1.8} />
        </div>
      )}

      <div className={`max-w-[75%] ${isUser ? 'items-end' : ''}`}>
        {message.type === 'text' && (
          <div
            dir="auto"
            className={`px-4 py-2.5 text-sm leading-relaxed shadow-sm ${
              isUser
                ? 'bg-primary-600 text-white rounded-2xl rounded-br-md'
                : 'bg-white text-neutral-700 rounded-2xl rounded-bl-md border border-neutral-100'
            }`}
          >
            {message.text}
          </div>
        )}

        {message.type === 'booking' && (
          <div className="rounded-2xl rounded-bl-md border border-primary-100 bg-white p-4 shadow-sm" aria-label={isArabic ? 'بطاقة رقم الحجز' : 'Booking reference card'}>
            <p className="mb-2 text-xs font-medium text-neutral-500">{isArabic ? 'رقم الحجز' : 'Booking ID'}</p>
            <p dir="ltr" className="select-all font-mono text-lg font-bold tracking-wider text-neutral-900">{message.text}</p>
            <button
              type="button"
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(message.text);
                    setCopied(true);
                  } catch {
                    setCopied(false);
                  }
                })();
              }}
              className="mt-3 inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-1.5 text-sm text-neutral-700 hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? (isArabic ? 'تم النسخ' : 'Copied') : (isArabic ? 'نسخ' : 'Copy')}
            </button>
          </div>
        )}

        {message.type === 'image' && (
          <div className={`rounded-2xl overflow-hidden shadow-sm border border-neutral-100 ${isUser ? 'rounded-br-md' : 'rounded-bl-md'}`}>
            <img src={message.text} alt="Uploaded" className="max-w-full max-h-48 object-cover" />
          </div>
        )}

        {(message.type === 'voice' || (message.type === 'media' && message.mediaType?.startsWith('audio/'))) && (
          <div
            className={`flex items-center gap-2 px-4 py-3 shadow-sm ${
              isUser
                ? 'bg-primary-600 text-white rounded-2xl rounded-br-md'
                : 'bg-white text-neutral-700 rounded-2xl rounded-bl-md border border-neutral-100'
            }`}
          >
            <button onClick={togglePlay} className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center flex-shrink-0">
              {playing ? (
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              ) : (
                <svg className="w-4 h-4 ml-0.5" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
              )}
            </button>
            <div className="flex items-center gap-0.5 flex-1">
              {[...Array(20)].map((_, i) => (
                <span
                  key={i}
                  className={`w-0.5 rounded-full ${isUser ? 'bg-white/60' : 'bg-primary-300'}`}
                  style={{ height: `${8 + Math.sin(i * 0.5) * 8 + Math.random() * 6}px` }}
                />
              ))}
            </div>
            <span className={`text-xs ${isUser ? 'text-primary-100' : 'text-neutral-400'}`}>
              {audioDuration ? formatTime(audioDuration) : 'Audio'}
            </span>
            <audio
              ref={audioRef}
              src={message.text}
              preload="metadata"
              onLoadedMetadata={() => {
                if (!message.duration && Number.isFinite(audioRef.current?.duration)) {
                  setAudioDuration(Math.round(audioRef.current?.duration ?? 0));
                }
              }}
              onEnded={() => setPlaying(false)}
              className="hidden"
            />
          </div>
        )}

        {message.type === 'media' && message.mediaType?.startsWith('image/') && (
          <div className="rounded-2xl overflow-hidden shadow-sm border border-neutral-100">
            <img src={message.text} alt="Assistant attachment" className="max-w-full max-h-64 object-contain" />
          </div>
        )}

        {message.type === 'media' && message.mediaType?.startsWith('video/') && (
          <div className="rounded-2xl overflow-hidden shadow-sm border border-neutral-100">
          <video src={message.text} controls preload="metadata" className="max-w-full max-h-64" aria-label="Assistant video reply" />
          </div>
        )}

        <span className={`text-[10px] text-neutral-400 mt-1 block ${isUser ? 'text-right' : ''}`}>
          {new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </span>
      </div>
    </div>
  );
}
