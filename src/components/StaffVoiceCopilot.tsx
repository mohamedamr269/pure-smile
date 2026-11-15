import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Conversation, type Conversation as ElevenConversation } from '@elevenlabs/client';
import { Loader2, MessageCircle, Mic, MicOff, Search, Send, Sparkles } from 'lucide-react';
import { supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase';
import { bilingual, useLanguage } from '../lib/language-context';

type StaffRole = 'receptionist' | 'administrator';
type PatientSearchResult = {
  id: string;
  patient_code: string;
  full_name: string;
  phone: string;
  email: string | null;
};
type Message = { id: number; role: 'user' | 'agent'; text: string };

const STAFF_TABS = new Set([
  'dashboard', 'feedback', 'appointments', 'patients', 'waitlist',
  'doctors', 'weekly', 'exceptions', 'services', 'finance', 'analytics',
]);

async function fetchPatientMatches(query: string): Promise<{ total: number; items: PatientSearchResult[] }> {
  const normalized = query.trim();
  if (normalized.length < 2 || normalized.length > 100) {
    throw new Error('invalid_query');
  }
  if (!supabase || !supabaseUrl || !supabaseAnonKey) throw new Error('backend_unavailable');
  const { data } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (!accessToken) throw new Error('session_expired');

  const url = new URL(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/staff-patient-api/v1/staff/patients`);
  url.searchParams.set('query', normalized);
  const response = await fetch(url, {
    headers: { apikey: supabaseAnonKey, authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'staff_access_expired' : 'search_unavailable');
  const source = Array.isArray(body?.data?.items) ? body.data.items : [];
  return {
    total: Number(body?.data?.total ?? source.length),
    items: source.flatMap((item: Record<string, unknown>) => {
      if (typeof item.id !== 'string' || typeof item.full_name !== 'string'
          || typeof item.patient_code !== 'string' || typeof item.phone !== 'string') return [];
      return [{
        id: item.id,
        patient_code: item.patient_code,
        full_name: item.full_name,
        phone: item.phone,
        email: typeof item.email === 'string' ? item.email : null,
      }];
    }),
  };
}

export default function StaffVoiceCopilot({ role, activeTab }: { role: StaffRole; activeTab: string }) {
  const { language } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [patientMatches, setPatientMatches] = useState<PatientSearchResult[]>([]);
  const [query, setQuery] = useState('');
  const conversationRef = useRef<ElevenConversation | null>(null);
  const messageId = useRef(0);

  const copy = (ar: string, en: string) => bilingual(language, ar, en);

  const stopConversation = useCallback(async () => {
    const conversation = conversationRef.current;
    conversationRef.current = null;
    setConnected(false);
    if (conversation) await conversation.endSession().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') void stopConversation();
    });
    return () => {
      data.subscription.unsubscribe();
      void stopConversation();
    };
  }, [stopConversation]);

  useEffect(() => {
    const conversation = conversationRef.current;
    if (conversation && STAFF_TABS.has(activeTab)) {
      const tabContext = `${role}; current staff tab: ${activeTab}. Treat this as UI context only; authorization is enforced by the staff APIs.`;
      conversation.sendContextualUpdate(tabContext);
    }
  }, [activeTab, role]);

  const connect = async () => {
    if (!supabase || !supabaseUrl || !supabaseAnonKey) {
      setErrorMessage(copy('إعداد المساعد غير مكتمل. يمكنك متابعة عملك من هذه الصفحة.', 'The copilot is not configured. Continue using this page.'));
      return;
    }
    setConnecting(true);
    setErrorMessage('');
    setStatusMessage(copy('جارٍ الاتصال بالمساعد…', 'Connecting to the assistant…'));
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (sessionError || !accessToken) throw new Error('session_expired');
      const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/staff-agent-api/v1/staff/agent/session`, {
        method: 'POST',
        headers: { apikey: supabaseAnonKey, authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || typeof body?.data?.conversation_token !== 'string') {
        throw new Error(body?.error?.code ?? 'copilot_unavailable');
      }
      const trustedRole = body.data.role;
      if (trustedRole !== 'receptionist' && trustedRole !== 'administrator') throw new Error('forbidden');
      const tab = STAFF_TABS.has(activeTab) ? activeTab : 'appointments';
      const conversation = await Conversation.startSession({
        conversationToken: body.data.conversation_token,
        dynamicVariables: { staff_role: trustedRole, active_staff_tab: tab },
        clientTools: {
          search_patient_records: async (parameters: { query?: unknown }) => {
            const result = await fetchPatientMatches(typeof parameters?.query === 'string' ? parameters.query : '');
            setPatientMatches(result.items);
            return JSON.stringify({ total: result.total, items: result.items });
          },
        },
        onConnect: () => {
          setConnected(true);
          setStatusMessage(copy('المساعد متصل. يمكنك التحدث أو الكتابة.', 'Assistant connected. You can speak or type.'));
        },
        onDisconnect: () => {
          setConnected(false);
          setStatusMessage(copy('انتهت جلسة المساعد. ابدأ جلسة جديدة للمتابعة.', 'The assistant session ended. Start a new session to continue.'));
        },
        onError: () => {
          setErrorMessage(copy('تعذر إكمال جلسة المساعد. يمكنك إعادة الاتصال أو متابعة العمل من الصفحة.', 'The assistant session could not continue. Reconnect or continue working on this page.'));
        },
        onMessage: ({ role: messageRole, message }) => {
          const text = message.trim();
          if (!text || (messageRole !== 'user' && messageRole !== 'agent')) return;
          const next = { id: ++messageId.current, role: messageRole, text };
          setMessages((current) => [...current.slice(-39), next]);
        },
      });
      conversationRef.current = conversation;
    } catch (error) {
      await stopConversation();
      const code = error instanceof Error ? error.message : '';
      if (code === 'session_expired' || code === 'unauthorized') {
        setErrorMessage(copy('انتهت جلسة الدخول. سجّل الدخول مجددًا ثم أعد المحاولة.', 'Your sign-in session expired. Sign in again and retry.'));
      } else if (code === 'forbidden') {
        setErrorMessage(copy('هذا الحساب غير مصرح له باستخدام مساعد الموظفين.', 'This account is not authorized to use the staff copilot.'));
      } else {
        setErrorMessage(copy('المساعد غير متاح الآن. يمكنك متابعة عملك من الصفحة.', 'The copilot is unavailable right now. Continue using this page.'));
      }
      setStatusMessage('');
    } finally {
      setConnecting(false);
    }
  };

  const submitMessage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = query.trim();
    if (!message || !conversationRef.current || message.length > 1000) return;
    conversationRef.current.sendUserMessage(message);
    setQuery('');
  };

  return (
    <section className="relative mb-5 rounded-2xl border border-primary-200 bg-white shadow-sm" aria-label={copy('مساعد الموظفين الصوتي', 'Staff voice copilot')}>
      <div className="flex items-center justify-between gap-3 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-50 text-primary-700"><Sparkles className="h-5 w-5" /></span>
          <div>
            <h3 className="font-semibold text-neutral-900">{copy('مساعد الموظفين', 'Staff Copilot')}</h3>
            <p className="text-xs text-neutral-500">{copy('متاح داخل كل تبويبات لوحة الموظفين', 'Available across the staff panel tabs')}</p>
          </div>
        </div>
        <button type="button" className="btn-outline py-2 px-3 text-sm" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
          <MessageCircle className="h-4 w-4" />
          {expanded ? copy('إخفاء المساعد', 'Hide copilot') : copy('فتح المساعد', 'Open copilot')}
        </button>
      </div>
      {expanded && (
        <div className="border-t border-neutral-100 p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {!connected ? (
              <button type="button" className="btn-primary py-2 px-3 text-sm" disabled={connecting} onClick={() => void connect()}>
                {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
                {connecting ? copy('جارٍ الاتصال…', 'Connecting…') : copy('ابدأ المساعد الصوتي', 'Start voice assistant')}
              </button>
            ) : (
              <button type="button" className="btn-outline py-2 px-3 text-sm" onClick={() => void stopConversation()}>
                <MicOff className="h-4 w-4" />{copy('إنهاء الجلسة', 'End session')}
              </button>
            )}
            <span role="status" className="text-sm text-neutral-600">{statusMessage || (connected ? copy('متصل', 'Connected') : copy('لم يبدأ الاتصال', 'Not connected'))}</span>
          </div>
          {!connected && <p className="text-xs text-neutral-500">{copy('يتطلب بدء المساعد السماح باستخدام الميكروفون. الجلسة الصوتية خاصة بحساب الموظف الحالي.', 'Starting the assistant requests microphone access. The voice session is issued for the signed-in staff account.')}</p>}
          {errorMessage && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{errorMessage}</p>}
          <div className="max-h-64 space-y-2 overflow-y-auto rounded-xl bg-neutral-50 p-3" aria-live="polite">
            {messages.length === 0 && <p className="text-sm text-neutral-500">{copy('يمكنك طلب البحث عن سجل مريض. نتائج البحث تظهر لك هنا.', 'Ask the assistant to search patient records. Search results appear here.')}</p>}
            {messages.map((message) => <p key={message.id} className={`max-w-[90%] rounded-xl px-3 py-2 text-sm ${message.role === 'user' ? 'ms-auto bg-primary-100 text-primary-950' : 'me-auto bg-white text-neutral-800 shadow-sm'}`}>{message.text}</p>)}
          </div>
          <form className="flex gap-2" onSubmit={submitMessage}>
            <input className="input-field min-w-0 flex-1" value={query} onChange={(event) => setQuery(event.target.value)} maxLength={1000} placeholder={copy('اكتب للمساعد…', 'Message the assistant…')} aria-label={copy('رسالة للمساعد', 'Message the assistant')} disabled={!connected} />
            <button type="submit" className="btn-primary px-3" disabled={!connected || !query.trim()} aria-label={copy('إرسال الرسالة', 'Send message')}><Send className="h-4 w-4" /></button>
          </form>
          {patientMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><Search className="h-4 w-4" />{copy('نتائج بحث المرضى', 'Patient search results')}</h4>
              <ul className="space-y-2">
                {patientMatches.map((patient) => <li key={patient.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <strong>{patient.full_name}</strong><span className="ms-2 text-xs text-neutral-500">{patient.patient_code}</span>
                  <p className="text-neutral-600">{patient.phone}{patient.email ? ` · ${patient.email}` : ''}</p>
                </li>)}
              </ul>
            </div>
          )}
          {connected && <p className="text-xs text-neutral-500">{copy('المساعد يعرض معلومات التواصل اللازمة للموعد فقط. كل عملية بحث تتحقق من صلاحية حساب الموظف على الخادم.', 'The assistant receives only scheduling/contact fields. Every search rechecks the staff account on the server.')}</p>}
          {!connected && !errorMessage && !connecting && <p className="text-xs text-neutral-500">{copy('إذا لم يكن المساعد مضبوطًا أو انتهت الجلسة، تظل بقية لوحة الموظفين متاحة.', 'If the copilot is unconfigured or its session expires, the rest of the staff panel remains available.')}</p>}
          {connected && patientMatches.length === 0 && <span className="sr-only">{copy('لا توجد نتائج بحث بعد.', 'No patient search results yet.')}</span>}
        </div>
      )}
    </section>
  );
}
