import { useState, useRef, useEffect, useCallback } from 'react';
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
} from 'lucide-react';
import { useLanguage } from '../lib/language';

type Message = {
  id: string;
  sender: 'user' | 'bot';
  type: 'text' | 'image' | 'voice';
  content: string;
  duration?: number;
  timestamp: number;
};

const welcomeMessage: Message = {
  id: 'welcome',
  sender: 'bot',
  type: 'text',
  content: "Hi! I'm your virtual dental assistant. I can help you book an appointment or answer questions about our services. How can I help?",
  timestamp: Date.now(),
};

const quickReplies = [
  { label: 'Book an appointment', icon: Calendar, action: 'booking' },
  { label: 'See our services', icon: Stethoscope, action: 'services' },
  { label: 'Clinic hours', icon: Clock, action: 'hours' },
];

const botResponses: Record<string, string> = {
  booking: "I'd be happy to help you book an appointment! You can reserve a slot right here on our booking page. Just tap the button below to get started.",
  services: "We offer a full range of dental treatments: Teeth Cleaning, Teeth Whitening, Dental Implants, Orthodontics, Root Canal Treatment, and Cosmetic Dentistry (Hollywood Smile). Would you like to book one of these?",
  hours: "We're open Monday to Friday from 8:00 AM to 7:00 PM, and Saturdays from 9:00 AM to 5:00 PM. We're closed on Sundays. Would you like to book an appointment?",
  hello: "Hello! How can I help you with your dental care today?",
  hi: "Hi there! What can I do for you today? You can ask me about our services, book an appointment, or check our opening hours.",
  price: "Our pricing varies by treatment. For specific pricing, I'd recommend booking a consultation where our doctors can assess your needs and give you a personalized quote. Would you like to book?",
  pain: "We understand dental anxiety! All our procedures use gentle, modern techniques designed to be as comfortable as possible. Most patients are surprised at how pain-free their visits are.",
  whitening: "Our professional teeth whitening is completely safe and takes 60–90 minutes. You can see results up to 5 shades brighter in a single visit! Would you like to book?",
  implants: "Dental implants are a permanent solution for missing teeth. The process typically takes 2–3 visits, and they're built to last a lifetime. Would you like to consult with Dr. Chen about implants?",
  braces: "We offer both traditional braces and clear aligners (Invisalign). Treatment usually takes 6–18 months depending on your case. Dr. Rodriguez specializes in this — would you like to book a consult?",
  default: "That's a great question! For detailed information, I'd recommend booking a consultation with one of our specialists. They'll be able to give you personalized advice. Would you like to book an appointment?",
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
    content: isArabic
      ? 'أهلًا بك! أنا مساعد العيادة، أقدر أساعدك في حجز موعد أو الإجابة عن أسئلتك حول خدماتنا. كيف أقدر أساعدك؟'
      : welcomeMessage.content,
  }]);
  const [input, setInput] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [typing, setTyping] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [showNotification, setShowNotification] = useState(true);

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

  const addMessage = (msg: Message) => {
    setMessages((prev) => [...prev, msg]);
  };

  const sendTextMessage = () => {
    const text = input.trim();
    if (!text) return;
    const userMsg: Message = {
      id: `u-${Date.now()}`,
      sender: 'user',
      type: 'text',
      content: text,
      timestamp: Date.now(),
    };
    addMessage(userMsg);
    setInput('');
    setTyping(true);
    setTimeout(() => {
      const response = getBotResponse(text);
      const botMsg: Message = {
        id: `b-${Date.now()}`,
        sender: 'bot',
        type: 'text',
        content: response,
        timestamp: Date.now(),
      };
      addMessage(botMsg);
      setTyping(false);
      if (!isOpen) setUnreadCount((c) => c + 1);
    }, 1200);
  };

  const handleQuickReply = (action: string) => {
    const userMsg: Message = {
      id: `u-${Date.now()}`,
      sender: 'user',
      type: 'text',
      content: quickReplies.find((q) => q.action === action)?.label ?? action,
      timestamp: Date.now(),
    };
    addMessage(userMsg);
    setTyping(true);
    setTimeout(() => {
      const botMsg: Message = {
        id: `b-${Date.now()}`,
        sender: 'bot',
        type: 'text',
        content: botResponses[action] ?? botResponses.default,
        timestamp: Date.now(),
      };
      addMessage(botMsg);
      setTyping(false);
    }, 1000);
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const userMsg: Message = {
        id: `u-${Date.now()}`,
        sender: 'user',
        type: 'image',
        content: reader.result as string,
        timestamp: Date.now(),
      };
      addMessage(userMsg);
      setTyping(true);
      setTimeout(() => {
        const botMsg: Message = {
          id: `b-${Date.now()}`,
          sender: 'bot',
          type: 'text',
          content: "Thanks for sharing that image! I can see you've uploaded a photo. For a proper assessment, our doctors would need to examine you in person. Would you like to book a consultation so they can take a closer look?",
          timestamp: Date.now(),
        };
        addMessage(botMsg);
        setTyping(false);
      }, 1500);
    };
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
        const blob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onload = () => {
          const userMsg: Message = {
            id: `u-${Date.now()}`,
            sender: 'user',
            type: 'voice',
            content: reader.result as string,
            duration: recordingTime,
            timestamp: Date.now(),
          };
          addMessage(userMsg);
          setTyping(true);
          setTimeout(() => {
            const botMsg: Message = {
              id: `b-${Date.now()}`,
              sender: 'bot',
              type: 'text',
              content: "Thanks for your voice message! I've received it. For now, I can best help you through text — but our team will review your message. Is there anything specific I can help you with?",
              timestamp: Date.now(),
            };
            addMessage(botMsg);
            setTyping(false);
          }, 1500);
        };
        reader.readAsDataURL(blob);
        stream.getTracks().forEach((t) => t.stop());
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
    return () => {
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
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
          aria-label={isArabic ? 'افتح المساعد' : 'Open chat assistant'}
        >
          {/* Simple clinic-branded chat icon */}
          {isOpen ? (
            <X className="w-7 h-7 text-white" />
          ) : (
            <svg viewBox="0 0 48 48" aria-hidden="true" className="w-10 h-10 group-hover:scale-105 transition-transform">
              <path d="M24 7v4" stroke="white" strokeWidth="2.5" strokeLinecap="round" />
              <circle cx="24" cy="6" r="2.5" fill="#B8F2E6" />
              <rect x="10" y="12" width="28" height="25" rx="10" fill="white" />
              <circle cx="19" cy="23" r="2.1" fill="#087FB8" />
              <circle cx="29" cy="23" r="2.1" fill="#087FB8" />
              <path d="M19 29c1.3 1.7 3 2.5 5 2.5s3.7-.8 5-2.5" fill="none" stroke="#087FB8" strokeWidth="2" strokeLinecap="round" />
              <path d="M9 21H6m36 0h-3" stroke="white" strokeWidth="2" strokeLinecap="round" />
              <circle cx="6" cy="21" r="1.5" fill="#B8F2E6" />
              <circle cx="42" cy="21" r="1.5" fill="#B8F2E6" />
            </svg>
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
            <button onClick={() => setIsOpen(false)} className="w-8 h-8 rounded-lg hover:bg-white/10 flex items-center justify-center transition-colors">
              <X className="w-5 h-5 text-white" />
            </button>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-neutral-50">
            {messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} />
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

            {/* Quick replies (only show after welcome) */}
            {messages.length === 1 && !typing && (
              <div className="flex flex-col gap-2 pt-2">
                {quickReplies.map((qr) => (
                  <button
                    key={qr.action}
                    onClick={() => handleQuickReply(qr.action)}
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
                accept="image/*"
                onChange={handleImageUpload}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary-600 hover:bg-primary-50 transition-all flex-shrink-0"
                aria-label="Upload image"
              >
                <ImagePlus className="w-5 h-5" />
              </button>
              <button
                onClick={startRecording}
                className="w-9 h-9 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary-600 hover:bg-primary-50 transition-all flex-shrink-0"
                aria-label="Record voice message"
              >
                <Mic className="w-5 h-5" />
              </button>
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && sendTextMessage()}
                placeholder="Type a message..."
                className="flex-1 px-3 py-2 text-sm rounded-full bg-neutral-100 border-0 focus:outline-none focus:ring-2 focus:ring-primary-300 transition-all"
              />
              <button
                onClick={sendTextMessage}
                disabled={!input.trim()}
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

function MessageBubble({ message }: { message: Message }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  const isUser = message.sender === 'user';

  const togglePlay = () => {
    if (!audioRef.current) return;
    if (playing) {
      audioRef.current.pause();
      setPlaying(false);
    } else {
      audioRef.current.play();
      setPlaying(true);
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
            className={`px-4 py-2.5 text-sm leading-relaxed shadow-sm ${
              isUser
                ? 'bg-primary-600 text-white rounded-2xl rounded-br-md'
                : 'bg-white text-neutral-700 rounded-2xl rounded-bl-md border border-neutral-100'
            }`}
          >
            {message.content}
          </div>
        )}

        {message.type === 'image' && (
          <div className={`rounded-2xl overflow-hidden shadow-sm border border-neutral-100 ${isUser ? 'rounded-br-md' : 'rounded-bl-md'}`}>
            <img src={message.content} alt="Uploaded" className="max-w-full max-h-48 object-cover" />
          </div>
        )}

        {message.type === 'voice' && (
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
              {message.duration ? formatTime(message.duration) : '0:00'}
            </span>
            <audio
              ref={audioRef}
              src={message.content}
              onEnded={() => setPlaying(false)}
              className="hidden"
            />
          </div>
        )}

        <span className={`text-[10px] text-neutral-400 mt-1 block ${isUser ? 'text-right' : ''}`}>
          {new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </span>
      </div>
    </div>
  );
}
