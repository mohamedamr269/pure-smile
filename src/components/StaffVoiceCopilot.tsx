import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Conversation, type Conversation as ElevenConversation } from '@elevenlabs/client';
import { Loader2, MessageCircle, Mic, MicOff, Save, Search, Send, Sparkles } from 'lucide-react';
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
type PatientDraft = {
  id: number;
  action: 'create' | 'update';
  patientId: string | null;
  patientCode: string | null;
  fullName: string;
  phone: string;
  email: string;
  matches: PatientSearchResult[];
  checkContacts: boolean;
};
type Message = { id: number; role: 'user' | 'agent'; text: string };

const STAFF_TABS = new Set([
  'dashboard', 'feedback', 'appointments', 'patients', 'waitlist',
  'doctors', 'weekly', 'exceptions', 'services', 'finance', 'analytics',
]);

async function staffPatientRequest(path: string, init: RequestInit = {}) {
  if (!supabase || !supabaseUrl || !supabaseAnonKey) throw new Error('backend_unavailable');
  const { data, error } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (error || !accessToken) throw new Error('session_expired');
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/staff-patient-api/v1/staff/patients${path}`, {
    ...init,
    headers: {
      apikey: supabaseAnonKey,
      authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    cache: 'no-store',
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

function toPatientSearchResult(item: Record<string, unknown>): PatientSearchResult | null {
  if (typeof item.id !== 'string' || typeof item.full_name !== 'string'
      || typeof item.patient_code !== 'string' || typeof item.phone !== 'string') return null;
  return {
    id: item.id,
    patient_code: item.patient_code,
    full_name: item.full_name,
    phone: item.phone,
    email: typeof item.email === 'string' ? item.email : null,
  };
}

async function fetchPatientMatches(query: string): Promise<{ total: number; items: PatientSearchResult[] }> {
  const normalized = query.trim();
  if (normalized.length < 2 || normalized.length > 100) {
    throw new Error('invalid_query');
  }
  const params = new URLSearchParams({ query: normalized });
  const { response, body } = await staffPatientRequest(`?${params.toString()}`);
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'staff_access_expired' : 'search_unavailable');
  const source = Array.isArray(body?.data?.items) ? body.data.items : [];
  return {
    total: Number(body?.data?.total ?? source.length),
    items: source.flatMap((item: Record<string, unknown>) => {
      const patient = toPatientSearchResult(item);
      return patient ? [patient] : [];
    }),
  };
}

async function fetchPatientContactMatches(phone: string, email: string, excludeId: string | null): Promise<PatientSearchResult[]> {
  const params = new URLSearchParams();
  if (phone.trim()) params.set('phone', phone.trim());
  if (email.trim()) params.set('email', email.trim());
  if (excludeId) params.set('exclude_patient_id', excludeId);
  const { response, body } = await staffPatientRequest(`/contact-matches?${params.toString()}`);
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'staff_access_expired' : body?.error?.code ?? 'search_unavailable');
  const matches = Array.isArray(body?.data?.matches) ? body.data.matches : [];
  return matches.flatMap((item: Record<string, unknown>) => {
    const patient = toPatientSearchResult(item);
    return patient ? [patient] : [];
  });
}

async function fetchPatientRecord(patientId: string): Promise<PatientSearchResult> {
  const { response, body } = await staffPatientRequest(`/${encodeURIComponent(patientId)}`);
  const patient = body?.data?.patient && toPatientSearchResult(body.data.patient as Record<string, unknown>);
  if (!response.ok || !patient) throw new Error(response.status === 401 || response.status === 403 ? 'staff_access_expired' : 'patient_unavailable');
  return patient;
}

function normalizedPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.startsWith('20') ? `0${digits.slice(2)}` : digits;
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
  const [selectedPatient, setSelectedPatient] = useState<PatientSearchResult | null>(null);
  const [patientDraft, setPatientDraft] = useState<PatientDraft | null>(null);
  const [patientDraftBusy, setPatientDraftBusy] = useState(false);
  const [patientDraftError, setPatientDraftError] = useState('');
  const [patientDraftStatus, setPatientDraftStatus] = useState('');
  const [query, setQuery] = useState('');
  const conversationRef = useRef<ElevenConversation | null>(null);
  const selectedPatientRef = useRef<PatientSearchResult | null>(null);
  const draftId = useRef(0);
  const messageId = useRef(0);

  const copy = (ar: string, en: string) => bilingual(language, ar, en);

  const selectPatient = (patient: PatientSearchResult) => {
    selectedPatientRef.current = patient;
    setSelectedPatient(patient);
    setPatientDraftStatus(copy(`تم اختيار ${patient.full_name} (${patient.patient_code}).`, `${patient.full_name} (${patient.patient_code}) selected.`));
  };

  const preparePatientDraft = async (parameters: Record<string, unknown>) => {
    const allowed = new Set(['action', 'patient_id', 'full_name', 'phone', 'email']);
    if (Object.keys(parameters).some((key) => !allowed.has(key))) throw new Error('unsupported_patient_field');
    if (parameters.action !== 'create' && parameters.action !== 'update') throw new Error('invalid_action');
    const action = parameters.action;
    const hasName = Object.prototype.hasOwnProperty.call(parameters, 'full_name');
    const hasPhone = Object.prototype.hasOwnProperty.call(parameters, 'phone');
    const hasEmail = Object.prototype.hasOwnProperty.call(parameters, 'email');
    if ((hasName && typeof parameters.full_name !== 'string') || (hasPhone && typeof parameters.phone !== 'string')
        || (hasEmail && parameters.email !== null && typeof parameters.email !== 'string')) throw new Error('invalid_patient_fields');

    let target: PatientSearchResult | null = null;
    if (action === 'update') {
      if (typeof parameters.patient_id !== 'string' || selectedPatientRef.current?.id !== parameters.patient_id) {
        throw new Error('select_patient_first');
      }
      target = await fetchPatientRecord(parameters.patient_id);
    } else if (Object.prototype.hasOwnProperty.call(parameters, 'patient_id')) {
      throw new Error('invalid_patient_target');
    }

    const fullName = hasName ? (parameters.full_name as string).trim() : target?.full_name ?? '';
    const phone = hasPhone ? (parameters.phone as string).trim() : target?.phone ?? '';
    const email = hasEmail
      ? (parameters.email as string | null)?.trim() ?? ''
      : target?.email ?? '';
    if (fullName.length < 2 || fullName.length > 200 || phone.length < 6 || phone.length > 32) throw new Error('invalid_patient_fields');
    if (action === 'create' && (!hasName || !hasPhone)) throw new Error('missing_patient_fields');
    if (action === 'update' && !hasName && !hasPhone && !hasEmail) throw new Error('no_patient_changes');

    const checkContacts = action === 'create'
      || normalizedPhone(phone) !== normalizedPhone(target?.phone ?? '')
      || email.toLowerCase() !== (target?.email ?? '').trim().toLowerCase();
    const matches = checkContacts ? await fetchPatientContactMatches(phone, email, target?.id ?? null) : [];
    const nextDraft: PatientDraft = {
      id: ++draftId.current,
      action,
      patientId: target?.id ?? null,
      patientCode: target?.patient_code ?? null,
      fullName,
      phone,
      email,
      matches,
      checkContacts,
    };
    setPatientDraft(nextDraft);
    setPatientDraftError('');
    setPatientDraftStatus('');
    setSelectedPatient(target);
    selectedPatientRef.current = target;
    return JSON.stringify({
      status: 'draft_prepared',
      action,
      patient: target ? { patient_id: target.id, patient_code: target.patient_code } : null,
      proposed_values: { full_name: fullName, phone, email: email || null },
      matching_records: matches,
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardPatientDraft = () => {
    setPatientDraft(null);
    setPatientDraftError('');
    setPatientDraftStatus(copy('تم تجاهل المسودة دون حفظ أي تغيير.', 'Draft discarded without saving changes.'));
  };

  const confirmPatientDraft = async () => {
    if (!patientDraft || patientDraftBusy) return;
    setPatientDraftBusy(true);
    setPatientDraftError('');
    setPatientDraftStatus('');
    try {
      const freshMatches = patientDraft.checkContacts
        ? await fetchPatientContactMatches(patientDraft.phone, patientDraft.email, patientDraft.patientId)
        : [];
      if (freshMatches.length > 0) {
        setPatientDraft((current) => current ? { ...current, matches: freshMatches } : current);
        setPatientDraftError(copy('تطابقت بيانات الهاتف أو البريد مع سجل موجود. راجع السجلات قبل التأكيد.', 'The phone or email matches an existing record. Review the matches before confirming.'));
        return;
      }
      const payload = { full_name: patientDraft.fullName, phone: patientDraft.phone, email: patientDraft.email || null };
      const path = patientDraft.action === 'create' ? '' : `/${encodeURIComponent(patientDraft.patientId ?? '')}`;
      const { response, body } = await staffPatientRequest(path, {
        method: patientDraft.action === 'create' ? 'POST' : 'PATCH',
        body: JSON.stringify(payload),
      });
      if (response.status === 409 && body?.error?.code === 'duplicate_contact') {
        const matches = (Array.isArray(body.error.matches) ? body.error.matches : [])
          .flatMap((item: Record<string, unknown>) => {
            const patient = toPatientSearchResult(item);
            return patient ? [patient] : [];
          });
        setPatientDraft((current) => current ? { ...current, matches } : current);
        setPatientDraftError(copy('ظهرت مطابقة أثناء الحفظ. لم تُحفظ التغييرات؛ راجع السجل المطابق.', 'A duplicate appeared during confirmation. Nothing was saved; review the matching record.'));
        return;
      }
      if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'staff_access_expired' : body?.error?.code ?? 'save_failed');
      const patient = body?.data?.patient && toPatientSearchResult(body.data.patient as Record<string, unknown>);
      if (!patient) throw new Error('save_failed');
      selectPatient(patient);
      setPatientMatches([patient]);
      setPatientDraft(null);
      setPatientDraftStatus(copy('تم حفظ سجل المريض بعد تأكيدك.', 'Patient record saved after your confirmation.'));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setPatientDraftError(code === 'staff_access_expired' || code === 'session_expired'
        ? copy('انتهت صلاحية جلسة الموظف. سجّل الدخول مجددًا قبل الحفظ.', 'The staff session expired. Sign in again before saving.')
        : copy('تعذر حفظ السجل. تحقق من البيانات وحاول مجددًا.', 'Could not save the patient record. Check the fields and retry.'));
    } finally {
      setPatientDraftBusy(false);
    }
  };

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
          prepare_patient_record_draft: async (parameters: Record<string, unknown>) => preparePatientDraft(parameters),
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
            {messages.length === 0 && <p className="text-sm text-neutral-500">{copy('يمكنك البحث عن سجل مريض أو تجهيز مسودة بيانات. لا يُحفظ أي تغيير قبل تأكيدك من داخل الصفحة.', 'Search patient records or prepare a profile draft. Changes are not saved until you confirm them here.')}</p>}
            {messages.map((message) => <p key={message.id} className={`max-w-[90%] rounded-xl px-3 py-2 text-sm ${message.role === 'user' ? 'ms-auto bg-primary-100 text-primary-950' : 'me-auto bg-white text-neutral-800 shadow-sm'}`}>{message.text}</p>)}
          </div>
          <form className="flex gap-2" onSubmit={submitMessage}>
            <input className="input-field min-w-0 flex-1" value={query} onChange={(event) => setQuery(event.target.value)} maxLength={1000} placeholder={copy('اكتب للمساعد…', 'Message the assistant…')} aria-label={copy('رسالة للمساعد', 'Message the assistant')} disabled={!connected} />
            <button type="submit" className="btn-primary px-3" disabled={!connected || !query.trim()} aria-label={copy('إرسال الرسالة', 'Send message')}><Send className="h-4 w-4" /></button>
          </form>
          {patientMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><Search className="h-4 w-4" />{copy('نتائج بحث المرضى — اختر سجلًا للتعديل', 'Patient matches — select a record to update')}</h4>
              <ul className="space-y-2">
                {patientMatches.map((patient) => <li key={patient.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectPatient(patient)} aria-pressed={selectedPatient?.id === patient.id}>
                    <strong>{patient.full_name}</strong><span className="ms-2 text-xs text-neutral-500">{patient.patient_code}</span>
                    <p className="text-neutral-600">{patient.phone}{patient.email ? ` · ${patient.email}` : ''}</p>
                    {selectedPatient?.id === patient.id && <span className="text-xs font-medium text-primary-700">{copy('السجل المحدد', 'Selected record')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
          )}
          {selectedPatient && <p className="text-xs text-neutral-600" role="status">{copy('السجل المحدد للتعديل', 'Selected for update')}: <strong>{selectedPatient.full_name}</strong> · {selectedPatient.patient_code}</p>}
          {patientDraftStatus && <p role="status" className="text-sm text-emerald-700">{patientDraftStatus}</p>}
          {patientDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{patientDraftError}</p>}
          {patientDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة سجل المريض', 'Patient record draft')} data-testid="staff-copilot-patient-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{patientDraft.action === 'create' ? copy('مسودة سجل مريض جديد', 'New patient record draft') : copy('مسودة تعديل سجل المريض', 'Patient record update draft')}</h4>
                  {patientDraft.patientCode && <p className="text-xs text-neutral-600">{copy('رقم المريض', 'Patient ID')}: <code>{patientDraft.patientCode}</code></p>}
                  <p className="text-xs text-neutral-600">{copy('لم تُحفظ أي تغييرات بعد. راجع الحقول وأكد الحفظ.', 'Nothing has been saved yet. Review the fields and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardPatientDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <div className="grid sm:grid-cols-3 gap-3">
                <label className="text-xs text-neutral-600">{copy('الاسم الكامل', 'Full name')}<input className="input-field mt-1" value={patientDraft.fullName} minLength={2} maxLength={200} onChange={(event) => setPatientDraft((current) => current ? { ...current, fullName: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('رقم الهاتف', 'Phone number')}<input className="input-field mt-1" type="tel" value={patientDraft.phone} maxLength={32} onChange={(event) => setPatientDraft((current) => current ? { ...current, phone: event.target.value, matches: [], checkContacts: true } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('البريد الإلكتروني (اختياري)', 'Email (optional)')}<input className="input-field mt-1" type="email" value={patientDraft.email} maxLength={200} onChange={(event) => setPatientDraft((current) => current ? { ...current, email: event.target.value, matches: [], checkContacts: true } : current)} /></label>
              </div>
              {patientDraft.matches.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3" role="alert">
                  <p className="text-sm font-medium text-amber-900">{copy('تطابق هاتف أو بريد إلكتروني. لا يمكن إنشاء سجل مكرر؛ اختر سجلًا موجودًا أو صحح البيانات.', 'A phone or email match exists. Duplicate creation is blocked; select an existing record or correct the contact details.')}</p>
                  <ul className="mt-2 space-y-2">{patientDraft.matches.map((patient) => <li key={patient.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span><strong>{patient.full_name}</strong> · {patient.patient_code} · {patient.phone}{patient.email ? ` · ${patient.email}` : ''}</span>
                    <button type="button" className="btn-outline py-1 px-2 text-xs" onClick={() => { selectPatient(patient); setPatientDraft(null); setPatientDraftError(''); }}>{copy('اختيار هذا السجل للتعديل', 'Select this record to update')}</button>
                  </li>)}</ul>
                </div>
              )}
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmPatientDraft()} disabled={patientDraftBusy || patientDraft.matches.length > 0 || patientDraft.fullName.trim().length < 2 || patientDraft.phone.trim().length < 6}>
                {patientDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {patientDraft.action === 'create' ? copy('تأكيد إنشاء السجل', 'Confirm patient creation') : copy('تأكيد تحديث السجل', 'Confirm patient update')}
              </button>
            </section>
          )}
          {connected && <p className="text-xs text-neutral-500">{copy('المساعد يعرض معلومات التواصل اللازمة للموعد فقط. كل عملية بحث تتحقق من صلاحية حساب الموظف على الخادم.', 'The assistant receives only scheduling/contact fields. Every search rechecks the staff account on the server.')}</p>}
          {!connected && !errorMessage && !connecting && <p className="text-xs text-neutral-500">{copy('إذا لم يكن المساعد مضبوطًا أو انتهت الجلسة، تظل بقية لوحة الموظفين متاحة.', 'If the copilot is unconfigured or its session expires, the rest of the staff panel remains available.')}</p>}
          {connected && patientMatches.length === 0 && <span className="sr-only">{copy('لا توجد نتائج بحث بعد.', 'No patient search results yet.')}</span>}
        </div>
      )}
    </section>
  );
}
