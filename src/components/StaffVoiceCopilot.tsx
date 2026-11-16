import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Conversation, type Conversation as ElevenConversation } from '@elevenlabs/client';
import { Loader2, MessageCircle, Mic, MicOff, Save, Search, Send, Sparkles } from 'lucide-react';
import { supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, fetchBookingPriceQuote, fetchStaffSlots, type PriceQuoteItem } from '../lib/onlineBooking';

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
type AppointmentSearchResult = {
  id: string;
  bookingReference: string;
  patientCode: string | null;
  patientName: string;
  doctor: string;
  services: string[];
  startsAt: string | null;
  status: 'pending' | 'confirmed' | 'cancelled' | 'completed';
  totalPriceEgp: number | null;
};
type AppointmentDraft = {
  id: number;
  action: 'create' | 'reschedule' | 'cancel' | 'status';
  appointmentId: string | null;
  patient: PatientSearchResult | null;
  target: AppointmentSearchResult | null;
  doctor: string;
  doctorLabel: string;
  services: string[];
  serviceLabels: string[];
  start: string | null;
  label: string | null;
  quoteItems: PriceQuoteItem[];
  totalPriceEgp: number | null;
  nextStatus: 'confirmed' | 'completed' | null;
  idempotencyKey: string;
  priceChangedNeedsReview: boolean;
};
type AppointmentOptions = {
  mode: 'create' | 'reschedule';
  targetId: string | null;
  doctor: string;
  services: string[];
  date: string;
  slots: { start: string; label: string }[];
  quoteItems: PriceQuoteItem[];
  totalPriceEgp: number | null;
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

async function staffAppointmentRequest(path: string, init: RequestInit = {}, idempotencyKey?: string) {
  if (!supabase || !supabaseUrl || !supabaseAnonKey) throw new Error('backend_unavailable');
  const { data, error } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (error || !accessToken) throw new Error('session_expired');
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/staff-appointment-api/v1/staff/appointments${path}`, {
    ...init,
    headers: {
      apikey: supabaseAnonKey,
      authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      ...init.headers,
    },
    cache: 'no-store',
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

function toAppointmentSearchResult(item: Record<string, unknown>): AppointmentSearchResult | null {
  if (typeof item.id !== 'string' || typeof item.booking_reference !== 'string'
      || typeof item.full_name !== 'string' || typeof item.doctor !== 'string'
      || !['pending', 'confirmed', 'cancelled', 'completed'].includes(String(item.status))) return null;
  const services = Array.isArray(item.services) ? item.services.flatMap((service) => {
    if (typeof service === 'string') return [service];
    if (service && typeof service === 'object' && typeof (service as Record<string, unknown>).service === 'string') return [(service as Record<string, unknown>).service as string];
    return [];
  }) : (typeof item.service === 'string' ? [item.service] : []);
  return {
    id: item.id,
    bookingReference: item.booking_reference,
    patientCode: typeof item.patient_code === 'string' ? item.patient_code : null,
    patientName: item.full_name,
    doctor: item.doctor,
    services,
    startsAt: typeof item.starts_at === 'string' ? item.starts_at : null,
    status: item.status as AppointmentSearchResult['status'],
    totalPriceEgp: typeof item.total_price_egp === 'number' ? item.total_price_egp : null,
  };
}

function formatAppointmentStart(value: string | null, locale: string): string {
  if (!value || Number.isNaN(Date.parse(value))) return locale === 'ar' ? 'وقت غير متاح' : 'Time unavailable';
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value));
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
  const [appointmentMatches, setAppointmentMatches] = useState<AppointmentSearchResult[]>([]);
  const [selectedAppointment, setSelectedAppointment] = useState<AppointmentSearchResult | null>(null);
  const [appointmentDraft, setAppointmentDraft] = useState<AppointmentDraft | null>(null);
  const [appointmentDraftBusy, setAppointmentDraftBusy] = useState(false);
  const [appointmentDraftError, setAppointmentDraftError] = useState('');
  const [appointmentDraftStatus, setAppointmentDraftStatus] = useState('');
  const [appointmentOptions, setAppointmentOptions] = useState<AppointmentOptions | null>(null);
  const [query, setQuery] = useState('');
  const conversationRef = useRef<ElevenConversation | null>(null);
  const selectedPatientRef = useRef<PatientSearchResult | null>(null);
  const selectedAppointmentRef = useRef<AppointmentSearchResult | null>(null);
  const appointmentOptionsRef = useRef<AppointmentOptions | null>(null);
  const draftId = useRef(0);
  const messageId = useRef(0);

  const copy = (ar: string, en: string) => bilingual(language, ar, en);

  const selectPatient = (patient: PatientSearchResult) => {
    selectedPatientRef.current = patient;
    setSelectedPatient(patient);
    setPatientDraftStatus(copy(`تم اختيار ${patient.full_name} (${patient.patient_code}).`, `${patient.full_name} (${patient.patient_code}) selected.`));
    conversationRef.current?.sendContextualUpdate(
      `Staff explicitly selected patient record ${patient.patient_code} (patient_id: ${patient.id}) in the panel. Use this selected record for the current task; do not ask staff to repeat or speak the patient code. This is UI context, not authorization.`,
    );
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

  const selectAppointment = (appointment: AppointmentSearchResult) => {
    selectedAppointmentRef.current = appointment;
    setSelectedAppointment(appointment);
    setAppointmentDraftStatus(copy(
      `تم اختيار الحجز ${appointment.bookingReference}.`,
      `Appointment ${appointment.bookingReference} selected.`,
    ));
    conversationRef.current?.sendContextualUpdate(
      `Staff explicitly selected appointment ${appointment.bookingReference} (appointment_id: ${appointment.id}) in the panel. Use this selected appointment for the current task; do not ask staff to repeat its identifier. This is UI context, not authorization.`,
    );
  };

  const searchStaffAppointments = async (parameters: Record<string, unknown>) => {
    const search = typeof parameters.query === 'string' ? parameters.query.trim() : '';
    if (search.length < 2 || search.length > 100) throw new Error('invalid_query');
    selectedAppointmentRef.current = null;
    setSelectedAppointment(null);
    appointmentOptionsRef.current = null;
    setAppointmentOptions(null);
    const params = new URLSearchParams({ all_dates: 'true', query: search, limit: '10', offset: '0' });
    const { response, body } = await staffAppointmentRequest(`?${params.toString()}`);
    if (!response.ok) throw new Error(body?.error?.code ?? 'search_unavailable');
    const matches = Array.isArray(body?.data?.items)
      ? body.data.items.flatMap((item: Record<string, unknown>) => {
        const appointment = toAppointmentSearchResult(item);
        return appointment ? [appointment] : [];
      })
      : [];
    setAppointmentMatches(matches);
    return JSON.stringify({ total: Number(body?.data?.total ?? matches.length), items: matches });
  };

  const searchAppointmentSlots = async (parameters: Record<string, unknown>) => {
    const date = typeof parameters.date === 'string' ? parameters.date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)
        || Number.isNaN(Date.parse(`${date}T00:00:00Z`))
        || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new Error('invalid_date');

    const appointmentId = typeof parameters.appointment_id === 'string' ? parameters.appointment_id : null;
    let mode: AppointmentOptions['mode'] = 'create';
    let doctor = typeof parameters.doctor === 'string' ? parameters.doctor.trim() : '';
    let services = Array.isArray(parameters.services) ? parameters.services.filter((value): value is string => typeof value === 'string').map((value) => value.trim()) : [];
    let excludeId: string | undefined;
    if (appointmentId) {
      const selected = selectedAppointmentRef.current;
      if (!selected || selected.id !== appointmentId) throw new Error('select_appointment_first');
      if (selected.status !== 'confirmed' && selected.status !== 'pending') throw new Error('appointment_not_reschedulable');
      mode = 'reschedule';
      doctor = selected.doctor;
      services = selected.services;
      excludeId = selected.id;
    } else if (!selectedPatientRef.current) {
      throw new Error('select_patient_first');
    }
    if (!doctor || doctor.length > 100 || services.length < 1 || services.length > 10
        || services.some((service) => !service || service.length > 100)) throw new Error('invalid_services');

    const catalog = await fetchBookingCatalog();
    if (!catalog) throw new Error('catalog_unavailable');
    const doctorRow = catalog.doctors.find((entry) => entry.slug === doctor);
    const offered = catalog.eligibility.services_by_doctor[doctor] ?? [];
    if (!doctorRow || services.some((service) => !offered.includes(service))) throw new Error('not_offered');
    const serviceRows = services.map((slug) => catalog.services.find((entry) => entry.slug === slug));
    if (serviceRows.some((service) => !service)) throw new Error('not_offered');
    const doctorLabel = language === 'ar' ? doctorRow.name_ar : doctorRow.name_en;
    const serviceLabels = serviceRows.map((service) => language === 'ar' ? service!.name_ar : service!.name_en);

    const [slots, quote] = await Promise.all([
      fetchStaffSlots(doctor, services, date, excludeId),
      mode === 'create' ? fetchBookingPriceQuote(doctor, services) : Promise.resolve(null),
    ]);
    if (!slots.ok) throw new Error(slots.code ?? 'availability_unavailable');
    if (quote && !quote.ok) throw new Error(quote.code ?? 'quote_unavailable');
    const next: AppointmentOptions = {
      mode,
      targetId: excludeId ?? null,
      doctor,
      services,
      date,
      slots: slots.slots,
      quoteItems: quote?.items ?? [],
      totalPriceEgp: mode === 'create' ? quote?.total_price_egp ?? null : selectedAppointmentRef.current?.totalPriceEgp ?? null,
    };
    appointmentOptionsRef.current = next;
    setAppointmentOptions(next);
    setAppointmentDraft(null);
    setAppointmentDraftError('');
    const result = {
      doctor: { slug: doctor, name: doctorLabel },
      services: services.map((slug, index) => ({ slug, name: serviceLabels[index] })),
      date,
      time_zone: 'Africa/Cairo',
      slots: slots.slots,
      ...(quote ? { quote: { items: quote.items ?? [], total_price_egp: quote.total_price_egp ?? null, currency: 'EGP' } } : {}),
      appointment_id: excludeId,
      instruction: 'Offer only the returned slots; pass the chosen start string verbatim to prepare_appointment_draft.',
    };
    return JSON.stringify(result);
  };

  const prepareAppointmentDraft = async (parameters: Record<string, unknown>) => {
    const allowed = new Set(['action', 'patient_id', 'appointment_id', 'doctor', 'services', 'start', 'status']);
    if (Object.keys(parameters).some((key) => !allowed.has(key))) throw new Error('unknown_field');
    if (!['create', 'reschedule', 'cancel', 'status'].includes(String(parameters.action))) throw new Error('invalid_action');
    const action = parameters.action as AppointmentDraft['action'];
    const patient = selectedPatientRef.current;
    const selected = selectedAppointmentRef.current;
    const base: Omit<AppointmentDraft, 'id'> = {
      action,
      appointmentId: null,
      patient: null,
      target: null,
      doctor: '',
      doctorLabel: '',
      services: [],
      serviceLabels: [],
      start: null,
      label: null,
      quoteItems: [],
      totalPriceEgp: null,
      nextStatus: null,
      idempotencyKey: globalThis.crypto?.randomUUID?.() ?? `copilot-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      priceChangedNeedsReview: false,
    };

    if (action === 'create' || action === 'reschedule') {
      const options = appointmentOptionsRef.current;
      const expectedMode = action;
      if (!options || options.mode !== expectedMode) throw new Error('check_availability_first');
      const start = typeof parameters.start === 'string' ? parameters.start : '';
      const slot = options.slots.find((candidate) => candidate.start === start);
      if (!slot) throw new Error('stale_slot');
      if (action === 'create') {
        if (!patient || parameters.patient_id !== patient.id) throw new Error('select_patient_first');
        const catalog = await fetchBookingCatalog();
        if (!catalog) throw new Error('catalog_unavailable');
        const doctor = catalog.doctors.find((entry) => entry.slug === options.doctor);
        const serviceRows = options.services.map((slug) => catalog.services.find((entry) => entry.slug === slug));
        if (!doctor || serviceRows.some((service) => !service)) throw new Error('not_offered');
        const [liveSlots, quote] = await Promise.all([
          fetchStaffSlots(options.doctor, options.services, options.date),
          fetchBookingPriceQuote(options.doctor, options.services),
        ]);
        if (!liveSlots.ok || !liveSlots.slots.some((candidate) => candidate.start === start)) throw new Error('stale_slot');
        if (!quote.ok) throw new Error(quote.code ?? 'quote_unavailable');
        const serviceLabels = serviceRows.map((service) => language === 'ar' ? service!.name_ar : service!.name_en);
        const draft = {
          ...base,
          appointmentId: null,
          patient,
          doctor: options.doctor,
          doctorLabel: language === 'ar' ? doctor.name_ar : doctor.name_en,
          services: options.services,
          serviceLabels,
          start,
          label: slot.label,
          quoteItems: quote.items ?? [],
          totalPriceEgp: quote.total_price_egp ?? null,
        };
        const next = { ...draft, id: ++draftId.current };
        setAppointmentDraft(next);
        setAppointmentDraftError('');
        setAppointmentDraftStatus('');
        return JSON.stringify({ status: 'draft_prepared', action, appointment: { patient_code: patient.patient_code, patient_name: patient.full_name, doctor: draft.doctor, services: draft.services, start, label: slot.label, time_zone: 'Africa/Cairo', quote_items: draft.quoteItems, total_price_egp: draft.totalPriceEgp, currency: 'EGP' }, saved: false, requires_explicit_staff_confirmation_in_the_page: true });
      }
      if (!selected || parameters.appointment_id !== selected.id || options.targetId !== selected.id) throw new Error('select_appointment_first');
      if (selected.status !== 'confirmed' && selected.status !== 'pending') throw new Error('appointment_not_reschedulable');
      const liveSlots = await fetchStaffSlots(options.doctor, options.services, options.date, selected.id);
      if (!liveSlots.ok || !liveSlots.slots.some((candidate) => candidate.start === start)) throw new Error('stale_slot');
      const catalog = await fetchBookingCatalog();
      const doctor = catalog?.doctors.find((entry) => entry.slug === selected.doctor);
      const serviceLabels = selected.services.map((slug) => {
        const service = catalog?.services.find((entry) => entry.slug === slug);
        return service ? (language === 'ar' ? service.name_ar : service.name_en) : slug;
      });
      const draft = {
        ...base,
        appointmentId: selected.id,
        target: selected,
        doctor: selected.doctor,
        doctorLabel: doctor ? (language === 'ar' ? doctor.name_ar : doctor.name_en) : selected.doctor,
        services: selected.services,
        serviceLabels,
        start,
        label: slot.label,
        totalPriceEgp: selected.totalPriceEgp,
      };
      const next = { ...draft, id: ++draftId.current };
      setAppointmentDraft(next);
      setAppointmentDraftError('');
      setAppointmentDraftStatus('');
      return JSON.stringify({ status: 'draft_prepared', action, appointment: { booking_reference: selected.bookingReference, patient_name: selected.patientName, doctor: selected.doctor, services: selected.services, from: selected.startsAt, to: start, label: slot.label, total_price_egp: selected.totalPriceEgp }, saved: false, requires_explicit_staff_confirmation_in_the_page: true });
    }

    if (!selected || parameters.appointment_id !== selected.id) throw new Error('select_appointment_first');
    if (selected.status === 'completed'
        || (selected.status === 'cancelled' && !(action === 'status' && parameters.status === 'confirmed'))) {
      throw new Error('appointment_not_active');
    }
    const doctorCatalog = await fetchBookingCatalog();
    const doctorRow = doctorCatalog?.doctors.find((entry) => entry.slug === selected.doctor);
    const services = selected.services;
    const serviceLabels = services.map((slug) => {
      const service = doctorCatalog?.services.find((entry) => entry.slug === slug);
      return service ? (language === 'ar' ? service.name_ar : service.name_en) : slug;
    });
    const nextStatus: AppointmentDraft['nextStatus'] = action === 'status' && (parameters.status === 'confirmed' || parameters.status === 'completed') ? parameters.status : null;
    if (action === 'status' && !nextStatus) throw new Error('invalid_status');
    const next = {
      ...base,
      id: ++draftId.current,
      appointmentId: selected.id,
      target: selected,
      doctor: selected.doctor,
      doctorLabel: doctorRow ? (language === 'ar' ? doctorRow.name_ar : doctorRow.name_en) : selected.doctor,
      services,
      serviceLabels,
      totalPriceEgp: selected.totalPriceEgp,
      nextStatus,
    };
    setAppointmentDraft(next);
    setAppointmentDraftError('');
    setAppointmentDraftStatus('');
    return JSON.stringify({ status: 'draft_prepared', action, appointment: { booking_reference: selected.bookingReference, patient_name: selected.patientName, doctor: selected.doctor, services, starts_at: selected.startsAt, current_status: selected.status, next_status: nextStatus }, saved: false, requires_explicit_staff_confirmation_in_the_page: true });
  };

  const discardAppointmentDraft = () => {
    setAppointmentDraft(null);
    setAppointmentDraftError('');
    setAppointmentDraftStatus(copy('تم تجاهل مسودة الموعد دون حفظ أي تغيير.', 'Appointment draft discarded without saving changes.'));
  };

  const prepareAppointmentFromSlot = async (options: AppointmentOptions, start: string) => {
    try {
      await prepareAppointmentDraft({
        action: options.mode,
        ...(options.mode === 'create'
          ? { patient_id: selectedPatientRef.current?.id, doctor: options.doctor, services: options.services }
          : { appointment_id: options.targetId }),
        start,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const messages: Record<string, [string, string]> = {
        stale_slot: ['الموعد لم يعد متاحًا. افحص التوفر مرة أخرى.', 'The slot is stale. Check availability again.'],
        select_patient_first: ['اختر سجل المريض أولًا.', 'Select a patient record first.'],
        select_appointment_first: ['ابحث عن الحجز واختره أولًا.', 'Search for and select an appointment first.'],
        check_availability_first: ['افحص المواعيد المتاحة أولًا.', 'Check available times first.'],
      };
      const message = messages[code];
      setAppointmentDraftError(message ? copy(message[0], message[1]) : copy('تعذر تجهيز مسودة الموعد. تحقق من بياناته وحاول مرة أخرى.', 'Could not prepare the appointment draft. Check its details and retry.'));
    }
  };

  const confirmAppointmentDraft = async () => {
    if (!appointmentDraft || appointmentDraftBusy || !appointmentDraft.appointmentId && appointmentDraft.action !== 'create') return;
    setAppointmentDraftBusy(true);
    setAppointmentDraftError('');
    setAppointmentDraftStatus('');
    try {
      let response: Response;
      let body: {
        data?: { appointment?: { booking_reference?: string } };
        error?: { code?: string; quote?: { items?: PriceQuoteItem[]; total_price_egp?: number | null } };
      };
      if (appointmentDraft.action === 'create') {
        const result = await staffAppointmentRequest('', {
          method: 'POST',
          body: JSON.stringify({
            patient_id: appointmentDraft.patient?.id,
            doctor: appointmentDraft.doctor,
            services: appointmentDraft.services,
            start: appointmentDraft.start,
            quote_confirmed: true,
            expected_total_price_egp: appointmentDraft.totalPriceEgp,
          }),
        }, appointmentDraft.idempotencyKey);
        response = result.response;
        body = result.body ?? {};
      } else if (appointmentDraft.action === 'reschedule') {
        const result = await staffAppointmentRequest(`/${encodeURIComponent(appointmentDraft.appointmentId!)}/reschedule`, {
          method: 'POST', body: JSON.stringify({ start: appointmentDraft.start }),
        });
        response = result.response;
        body = result.body ?? {};
      } else if (appointmentDraft.action === 'cancel') {
        const result = await staffAppointmentRequest(`/${encodeURIComponent(appointmentDraft.appointmentId!)}/cancel`, { method: 'POST' });
        response = result.response;
        body = result.body ?? {};
      } else {
        const result = await staffAppointmentRequest(`/${encodeURIComponent(appointmentDraft.appointmentId!)}/status`, {
          method: 'PATCH', body: JSON.stringify({ status: appointmentDraft.nextStatus }),
        });
        response = result.response;
        body = result.body ?? {};
      }
      if (response.status === 409 && body?.error?.code === 'price_changed') {
        const quote = body.error.quote;
        setAppointmentDraft((current) => current ? {
          ...current,
          quoteItems: Array.isArray(quote?.items) ? quote.items : current.quoteItems,
          totalPriceEgp: typeof quote?.total_price_egp === 'number' ? quote.total_price_egp : null,
          priceChangedNeedsReview: true,
        } : current);
        setAppointmentDraftError(copy('تغير السعر قبل الحفظ. راجع السعر الجديد وأكد مرة أخرى إذا وافق الموظف.', 'The price changed before saving. Review the updated quote and confirm again if approved.'));
        return;
      }
      if (!response.ok) {
        const code = body?.error?.code ?? 'save_failed';
        const messages: Record<string, [string, string]> = {
          conflict: ['الموعد لم يعد متاحًا. افحص الأوقات من جديد واختر موعدًا آخر.', 'That time is no longer available. Check availability again and choose another slot.'],
          unavailable: ['تعذر التحقق من الموعد الحالي. حدّث النتائج وحاول مرة أخرى.', 'The appointment could not be revalidated. Refresh the results and retry.'],
          outside_hours: ['الوقت المختار خارج ساعات العمل.', 'The selected time is outside working hours.'],
          closed: ['العيادة أو الطبيب مغلق في هذا الوقت.', 'The clinic or doctor is closed at this time.'],
          too_soon: ['الوقت قريب جدًا ولا يمكن الحجز فيه.', 'The requested time is too soon to book.'],
          session_expired: ['انتهت جلسة الموظف. سجّل الدخول مجددًا.', 'The staff session expired. Sign in again.'],
          unauthorized: ['انتهت جلسة الموظف. سجّل الدخول مجددًا.', 'The staff session expired. Sign in again.'],
          forbidden: ['هذا الحساب غير مصرح له بإدارة المواعيد.', 'This account is not authorized to manage appointments.'],
        };
        const message = messages[code];
        setAppointmentDraftError(message ? copy(message[0], message[1]) : copy('تعذر حفظ الموعد. لم يؤكد النظام نجاح العملية؛ تحقق من القائمة قبل إعادة المحاولة.', 'The appointment could not be saved. The API did not confirm success; check the roster before retrying.'));
        return;
      }
      const reference = body?.data?.appointment?.booking_reference;
      setAppointmentDraft(null);
      setAppointmentDraftStatus(appointmentDraft.action === 'create'
        ? copy(`تم إنشاء الموعد بعد التأكيد. رقم الحجز ${reference ?? ''}.`, `Appointment created after confirmation. Booking ID ${reference ?? ''}.`)
        : appointmentDraft.action === 'reschedule'
          ? copy(`تم تعديل موعد ${appointmentDraft.target?.bookingReference ?? ''}.`, `Appointment ${appointmentDraft.target?.bookingReference ?? ''} rescheduled.`)
          : appointmentDraft.action === 'cancel'
            ? copy(`تم إلغاء موعد ${appointmentDraft.target?.bookingReference ?? ''}.`, `Appointment ${appointmentDraft.target?.bookingReference ?? ''} cancelled.`)
            : copy(`تم تحديث حالة موعد ${appointmentDraft.target?.bookingReference ?? ''}.`, `Appointment ${appointmentDraft.target?.bookingReference ?? ''} status updated.`));
      setAppointmentOptions(null);
      appointmentOptionsRef.current = null;
      setAppointmentMatches([]);
      setSelectedAppointment(null);
      selectedAppointmentRef.current = null;
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setAppointmentDraftError(code === 'session_expired'
        ? copy('انتهت جلسة الموظف. سجّل الدخول مجددًا قبل الحفظ.', 'The staff session expired. Sign in again before saving.')
        : copy('تعذر حفظ الموعد. تحقق من الاتصال ثم راجع قائمة المواعيد قبل إعادة المحاولة.', 'Could not save the appointment. Check the connection and review the roster before retrying.'));
    } finally {
      setAppointmentDraftBusy(false);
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
          search_staff_appointments: async (parameters: Record<string, unknown>) => searchStaffAppointments(parameters),
          search_appointment_slots: async (parameters: Record<string, unknown>) => searchAppointmentSlots(parameters),
          prepare_appointment_draft: async (parameters: Record<string, unknown>) => prepareAppointmentDraft(parameters),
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
          {appointmentMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-appointment-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><Search className="h-4 w-4" />{copy('نتائج البحث عن المواعيد — اختر الموعد المطلوب', 'Appointment matches — select the target appointment')}</h4>
              <ul className="space-y-2">
                {appointmentMatches.map((appointment) => <li key={appointment.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectAppointment(appointment)} aria-pressed={selectedAppointment?.id === appointment.id}>
                    <strong>{appointment.bookingReference}</strong><span className="ms-2 text-xs text-neutral-500">{appointment.patientName}{appointment.patientCode ? ` · ${appointment.patientCode}` : ''}</span>
                    <p className="text-neutral-600">{appointment.doctor} · {appointment.services.join(', ')} · {formatAppointmentStart(appointment.startsAt, language)}</p>
                    <span className="text-xs text-neutral-500">{appointment.status}</span>
                    {selectedAppointment?.id === appointment.id && <span className="ms-2 text-xs font-medium text-primary-700">{copy('الموعد المحدد', 'Selected appointment')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
          )}
          {appointmentDraftStatus && <p role="status" className="text-sm text-emerald-700">{appointmentDraftStatus}</p>}
          {appointmentDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{appointmentDraftError}</p>}
          {appointmentOptions && (
            <section className="rounded-xl border border-neutral-200 bg-neutral-50 p-3 space-y-2" aria-label={copy('المواعيد المتاحة', 'Available appointment slots')} data-testid="staff-copilot-available-slots">
              <h4 className="text-sm font-semibold">{copy('المواعيد المتاحة فعليًا بتوقيت القاهرة', 'Currently available times in Cairo')}</h4>
              {appointmentOptions.slots.length === 0
                ? <p className="text-sm text-neutral-600">{copy('لا توجد مواعيد متاحة في هذا اليوم.', 'No available appointments on this day.')}</p>
                : <div className="flex flex-wrap gap-2">{appointmentOptions.slots.map((slot) => <button key={slot.start} type="button" className="btn-outline px-3 py-1.5 text-sm" onClick={() => void prepareAppointmentFromSlot(appointmentOptions, slot.start)}>{slot.label}</button>)}</div>}
              {appointmentOptions.mode === 'create' && <p className="text-xs text-neutral-500">{copy('السعر المقدر من النظام', 'System quote')}: {appointmentOptions.totalPriceEgp === null ? copy('غير محدد', 'Not set') : `${appointmentOptions.totalPriceEgp} EGP`}</p>}
            </section>
          )}
          {appointmentDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة الموعد', 'Appointment draft')} data-testid="staff-copilot-appointment-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{copy('راجع التغيير قبل التأكيد', 'Review the change before confirming')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير. لا يتم تنفيذ العملية إلا بعد تأكيد الموظف هنا.', 'Nothing has been saved. The action runs only after staff confirms here.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardAppointmentDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <dl className="grid sm:grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div><dt className="text-xs text-neutral-500">{copy('الإجراء', 'Action')}</dt><dd className="font-medium">{appointmentDraft.action === 'create' ? copy('إنشاء موعد', 'Create appointment') : appointmentDraft.action === 'reschedule' ? copy('تغيير الموعد', 'Reschedule') : appointmentDraft.action === 'cancel' ? copy('إلغاء الموعد', 'Cancel appointment') : copy('تغيير الحالة', 'Change status')}</dd></div>
                {appointmentDraft.patient && <div><dt className="text-xs text-neutral-500">{copy('المريض', 'Patient')}</dt><dd>{appointmentDraft.patient.full_name} · {appointmentDraft.patient.patient_code}</dd></div>}
                {appointmentDraft.target && <div><dt className="text-xs text-neutral-500">{copy('رقم الحجز والمريض', 'Booking ID and patient')}</dt><dd>{appointmentDraft.target.bookingReference} · {appointmentDraft.target.patientName}</dd></div>}
                {(appointmentDraft.action === 'create' || appointmentDraft.action === 'reschedule') && <>
                  <div><dt className="text-xs text-neutral-500">{copy('الطبيب', 'Doctor')}</dt><dd>{appointmentDraft.doctorLabel}</dd></div>
                  <div><dt className="text-xs text-neutral-500">{copy('الخدمات', 'Services')}</dt><dd>{appointmentDraft.serviceLabels.join('، ')}</dd></div>
                  {appointmentDraft.action === 'reschedule' && appointmentDraft.target && <div><dt className="text-xs text-neutral-500">{copy('الموعد الحالي', 'Current time')}</dt><dd>{formatAppointmentStart(appointmentDraft.target.startsAt, language)}</dd></div>}
                  <div><dt className="text-xs text-neutral-500">{copy('الموعد الجديد (القاهرة)', 'New time (Cairo)')}</dt><dd className="font-semibold">{formatAppointmentStart(appointmentDraft.start, language)} · {appointmentDraft.label}</dd></div>
                  {appointmentDraft.action === 'create' && <div><dt className="text-xs text-neutral-500">{copy('الأسعار', 'Price quote')}</dt><dd>{appointmentDraft.totalPriceEgp === null ? copy('غير محدد', 'Not set') : `${appointmentDraft.totalPriceEgp} EGP`}</dd></div>}
                  {appointmentDraft.action === 'reschedule' && <div><dt className="text-xs text-neutral-500">{copy('سعر الحجز المحفوظ', 'Saved appointment price')}</dt><dd>{appointmentDraft.totalPriceEgp === null ? copy('غير محدد', 'Not set') : `${appointmentDraft.totalPriceEgp} EGP`}</dd></div>}
                </>}
                {appointmentDraft.action === 'cancel' && appointmentDraft.target && <div><dt className="text-xs text-neutral-500">{copy('موعد الإلغاء', 'Appointment to cancel')}</dt><dd>{formatAppointmentStart(appointmentDraft.target.startsAt, language)} · {appointmentDraft.doctorLabel} · {appointmentDraft.serviceLabels.join('، ')}</dd></div>}
                {appointmentDraft.action === 'status' && appointmentDraft.target && <div><dt className="text-xs text-neutral-500">{copy('الحالة', 'Status')}</dt><dd>{appointmentDraft.target.status} → {appointmentDraft.nextStatus}</dd></div>}
              </dl>
              {appointmentDraft.priceChangedNeedsReview && <p className="rounded-lg border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">{copy('تم تحديث السعر من الخادم. يلزم تأكيدك مرة أخرى على المبلغ الجديد.', 'The server returned a new price. Your confirmation is required again for this amount.')}</p>}
              {appointmentDraft.action === 'create' && appointmentDraft.quoteItems.length > 0 && <ul className="border-t border-primary-100 pt-2 text-xs text-neutral-600">{appointmentDraft.quoteItems.map((item) => <li key={item.service}>{item.service}: {item.price_egp === null ? copy('غير محدد', 'Not set') : `${item.price_egp} EGP`}</li>)}</ul>}
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmAppointmentDraft()} disabled={appointmentDraftBusy}>
                {appointmentDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {appointmentDraft.action === 'create' ? copy('تأكيد إنشاء الموعد', 'Confirm appointment') : appointmentDraft.action === 'reschedule' ? copy('تأكيد تغيير الموعد', 'Confirm reschedule') : appointmentDraft.action === 'cancel' ? copy('تأكيد إلغاء الموعد', 'Confirm cancellation') : copy('تأكيد تحديث الحالة', 'Confirm status change')}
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
