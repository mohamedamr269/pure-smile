import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Conversation, type Conversation as ElevenConversation } from '@elevenlabs/client';
import { CalendarX, CalendarClock, Loader2, ListChecks, MessageCircle, Mic, MicOff, Save, Search, Send, Sparkles, Stethoscope, Tag } from 'lucide-react';
import { supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase';
import { bilingual, useLanguage } from '../lib/language-context';
import {
  createStaffWaitlistRequest,
  fetchClinicAnalytics,
  fetchClinicKpis,
  fetchFeedbackDashboard,
  fetchReceptionDashboard,
  fetchStaffWaitlist,
  updateStaffWaitlistStatus,
} from '../lib/clinicOperations';
import { adminFinanceSummaryText, adminKpiSummaryText } from '../lib/adminAnalyticsSummary';
import { parseDashboardFilterParameters } from '../lib/copilotDashboard';
import { defaultFeedbackFilters, feedbackDashboardSummaryText } from '../lib/feedbackDashboard';
import { receptionDashboardSummaryText } from '../lib/receptionDashboard';
import {
  mapWaitlistRows,
  parseWaitlistDraftParameters,
  parseWaitlistSearchParameters,
  type WaitlistSearchResult,
} from '../lib/copilotWaitlist';
import { fetchBookingCatalog, fetchBookingPriceQuote, fetchStaffSlots, type PriceQuoteItem } from '../lib/onlineBooking';
import {
  CATALOG_SLUG_PATTERN,
  catalogRowMatchesQuery,
  mapDoctorRows,
  mapEligibilityRows,
  mapServiceRows,
  parseDoctorDraftParameters,
  parseDoctorServiceDraftParameters,
  parsePriceText,
  parseServiceDraftParameters,
  type DoctorCatalogItem,
  type EligibilityItem,
  type ServiceCatalogItem,
} from '../lib/copilotAdminCatalog';
import {
  SCHEDULE_SLUG_PATTERN,
  SCHEDULE_WEEKDAY_NAMES,
  mapScheduleExceptionRows,
  mapWeeklyHoursRows,
  parseScheduleExceptionDraftParameters,
  parseWeeklyHoursDraftParameters,
  type ScheduleExceptionItem,
  type ScheduleExceptionsSelection,
  type WeeklyHoursItem,
  type WeeklyHoursSelection,
} from '../lib/copilotAdminSchedule';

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
type WaitlistDraft = {
  id: number;
  action: 'create' | 'update';
  patientId: string | null;
  patientCode: string | null;
  requestId: string | null;
  status: 'offered' | 'withdrawn' | null;
  doctor: string;
  services: string[];
  dateStart: string;
  dateEnd: string;
  timeOfDay: 'any' | 'morning' | 'afternoon' | 'evening';
  notes: string;
  offeredSlot: string;
};
type AppointmentSearchResult = {
  id: string;
  bookingReference: string;
  patientCode: string | null;
  patientName: string;
  doctor: string;
  services: string[];
  startsAt: string | null;
  status: 'pending' | 'confirmed' | 'reschedule_required' | 'cancelled' | 'completed';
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
type DoctorDraft = {
  id: number;
  action: 'create' | 'update';
  slug: string;
  slugText: string;
  nameAr: string;
  nameEn: string;
  specialtyAr: string;
  specialtyEn: string;
  bioAr: string;
  bioEn: string;
  yearsText: string;
  imageUrl: string;
  isActive: boolean;
};
type ServiceDraft = {
  id: number;
  action: 'create' | 'update';
  slug: string;
  slugText: string;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  durationText: string;
  bufferText: string;
  priceText: string;
  painLevel: string;
  isActive: boolean;
};
type EligibilityDraft = {
  id: number;
  action: 'create' | 'update';
  doctorSlug: string;
  serviceSlug: string;
  serviceNameEn: string | null;
  servicePriceEgp: number | null;
  currentOverride: number | null;
  priceText: string;
};
type EligibilitySelection = { doctorSlug: string; eligibility: EligibilityItem };
type WeeklyHoursDraft = {
  id: number;
  action: 'create' | 'delete';
  doctorSlug: string;
  doctorNameEn: string | null;
  weekday: number;
  startsText: string;
  endsText: string;
  removed: WeeklyHoursItem | null;
};
type ScheduleExceptionDraft = {
  id: number;
  action: 'set' | 'delete';
  doctorSlug: string;
  doctorNameEn: string | null;
  exceptionDateText: string;
  kind: 'closed' | 'hours';
  startsText: string;
  endsText: string;
  reasonAr: string;
  reasonEn: string;
  replaced: ScheduleExceptionItem | null;
};
type ScheduleExceptionImpactDraft = {
  previewId: string;
  expiresAt: string;
  doctorSlug: string;
  exceptionDate: string;
  affected: Array<{
    id: string;
    booking_reference: string | null;
    full_name: string;
    starts_at: string;
    services: Array<{ service: string }>;
  }>;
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

/** Administrator catalog RPC seam (issue #185). Every `admin_*` RPC is a
 *  SECURITY DEFINER function that rechecks `is_clinic_administrator()` on
 *  the server and stamps `clinic_admin_audit` with the caller's identity, so
 *  authorization and audit stay authoritative regardless of what the copilot
 *  requested. Receptionist tokens fail the internal check with
 *  `code: 'forbidden'`; anonymous callers are refused at PostgREST level. */
async function adminCatalogRpc(name: string, args: Record<string, unknown> = {}) {
  if (!supabase) throw new Error('backend_unavailable');
  const { data, error } = await supabase.rpc(name, args);
  if (error) {
    const status = (error as { code?: string }).code;
    if (status === '42501') throw new Error('admin_access_required');
    throw new Error('catalog_unavailable');
  }
  if (data && typeof data === 'object' && data.ok === false && data.code === 'forbidden') {
    throw new Error('admin_access_required');
  }
  return data as { ok: boolean; code?: string | null } & Record<string, unknown>;
}

/** Blank / non-numeric optional text falls back to "unset" (null); a valid
 *  non-negative integer string stays the configured value, so the draft
 *  never confuses unset with a configured zero. */
function parseCatalogNumberText(text: string, min: number): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new Error(min === 0 ? 'invalid_buffer' : 'invalid_duration');
  }
  return value;
}

function toAppointmentSearchResult(item: Record<string, unknown>): AppointmentSearchResult | null {
  if (typeof item.id !== 'string' || typeof item.booking_reference !== 'string'
      || typeof item.full_name !== 'string' || typeof item.doctor !== 'string'
      || !['pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'].includes(String(item.status))) return null;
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

/** Blank tool arguments fall back to the server defaults: the feedback
 *  dashboard uses its last-30-Cairo-days window, the reception dashboard
 *  starts today for a week on the Cairo clock. */
function cairoDateString(offsetDays = 0): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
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
  const [waitlistMatches, setWaitlistMatches] = useState<WaitlistSearchResult[]>([]);
  const [selectedWaitlist, setSelectedWaitlist] = useState<WaitlistSearchResult | null>(null);
  const [waitlistDraft, setWaitlistDraft] = useState<WaitlistDraft | null>(null);
  const [waitlistDraftBusy, setWaitlistDraftBusy] = useState(false);
  const [waitlistDraftError, setWaitlistDraftError] = useState('');
  const [waitlistDraftStatus, setWaitlistDraftStatus] = useState('');
  const [dashboardSummary, setDashboardSummary] = useState('');
  const [query, setQuery] = useState('');
  const conversationRef = useRef<ElevenConversation | null>(null);
  const selectedPatientRef = useRef<PatientSearchResult | null>(null);
  const selectedWaitlistRef = useRef<WaitlistSearchResult | null>(null);
  const lastWaitlistSearchRef = useRef<{ query: string; status: WaitlistSearchResult['status'] | 'all'; doctor: string; service: string } | null>(null);
  const [appointmentMatches, setAppointmentMatches] = useState<AppointmentSearchResult[]>([]);
  const [selectedAppointment, setSelectedAppointment] = useState<AppointmentSearchResult | null>(null);
  const [appointmentDraft, setAppointmentDraft] = useState<AppointmentDraft | null>(null);
  const [appointmentDraftBusy, setAppointmentDraftBusy] = useState(false);
  const [appointmentDraftError, setAppointmentDraftError] = useState('');
  const [appointmentDraftStatus, setAppointmentDraftStatus] = useState('');
  const [appointmentOptions, setAppointmentOptions] = useState<AppointmentOptions | null>(null);
  const selectedAppointmentRef = useRef<AppointmentSearchResult | null>(null);
  const appointmentOptionsRef = useRef<AppointmentOptions | null>(null);
  const [doctorMatches, setDoctorMatches] = useState<DoctorCatalogItem[]>([]);
  const [selectedDoctor, setSelectedDoctor] = useState<DoctorCatalogItem | null>(null);
  const [doctorDraft, setDoctorDraft] = useState<DoctorDraft | null>(null);
  const [doctorDraftBusy, setDoctorDraftBusy] = useState(false);
  const [doctorDraftError, setDoctorDraftError] = useState('');
  const [doctorDraftStatus, setDoctorDraftStatus] = useState('');
  const [serviceMatches, setServiceMatches] = useState<ServiceCatalogItem[]>([]);
  const [selectedService, setSelectedService] = useState<ServiceCatalogItem | null>(null);
  const [serviceDraft, setServiceDraft] = useState<ServiceDraft | null>(null);
  const [serviceDraftBusy, setServiceDraftBusy] = useState(false);
  const [serviceDraftError, setServiceDraftError] = useState('');
  const [serviceDraftStatus, setServiceDraftStatus] = useState('');
  const [eligibilityMatches, setEligibilityMatches] = useState<EligibilitySelection[]>([]);
  const [selectedEligibility, setSelectedEligibility] = useState<EligibilitySelection | null>(null);
  const [eligibilityDraft, setEligibilityDraft] = useState<EligibilityDraft | null>(null);
  const [eligibilityDraftBusy, setEligibilityDraftBusy] = useState(false);
  const [eligibilityDraftError, setEligibilityDraftError] = useState('');
  const [eligibilityDraftStatus, setEligibilityDraftStatus] = useState('');
  const [weeklyHoursSelection, setWeeklyHoursSelection] = useState<WeeklyHoursSelection | null>(null);
  const [weeklyHoursDraft, setWeeklyHoursDraft] = useState<WeeklyHoursDraft | null>(null);
  const [weeklyHoursDraftBusy, setWeeklyHoursDraftBusy] = useState(false);
  const [weeklyHoursDraftError, setWeeklyHoursDraftError] = useState('');
  const [weeklyHoursDraftStatus, setWeeklyHoursDraftStatus] = useState('');
  const [scheduleExceptionSelection, setScheduleExceptionSelection] = useState<ScheduleExceptionsSelection | null>(null);
  const [scheduleExceptionDraft, setScheduleExceptionDraft] = useState<ScheduleExceptionDraft | null>(null);
  const [scheduleExceptionImpactDraft, setScheduleExceptionImpactDraft] = useState<ScheduleExceptionImpactDraft | null>(null);
  const [scheduleExceptionDraftBusy, setScheduleExceptionDraftBusy] = useState(false);
  const [scheduleExceptionDraftError, setScheduleExceptionDraftError] = useState('');
  const [scheduleExceptionDraftStatus, setScheduleExceptionDraftStatus] = useState('');
  const selectedDoctorRef = useRef<DoctorCatalogItem | null>(null);
  const selectedServiceRef = useRef<ServiceCatalogItem | null>(null);
  const selectedEligibilityRef = useRef<EligibilitySelection | null>(null);
  const selectedWeeklyHoursRef = useRef<WeeklyHoursSelection | null>(null);
  const selectedScheduleExceptionRef = useRef<ScheduleExceptionsSelection | null>(null);
  const lastDoctorSearchRef = useRef<string | null>(null);
  const lastServiceSearchRef = useRef<string | null>(null);
  const lastEligibilitySearchRef = useRef<string | null>(null);
  const lastWeeklyHoursSearchRef = useRef<string | null>(null);
  const lastScheduleExceptionSearchRef = useRef<string | null>(null);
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

  const selectWaitlistEntry = (entry: WaitlistSearchResult) => {
    selectedWaitlistRef.current = entry;
    setSelectedWaitlist(entry);
    setWaitlistDraftStatus(copy(
      `تم اختيار طلب قائمة الانتظار للمريض ${entry.patient_name} (${entry.patient_code}).`,
      `Waitlist request for ${entry.patient_name} (${entry.patient_code}) selected.`,
    ));
  };

  const refreshWaitlistMatches = async () => {
    const filters = lastWaitlistSearchRef.current;
    if (!filters) return;
    const result = await fetchStaffWaitlist({
      status: filters.status, doctor: filters.doctor, service: filters.service, query: filters.query, page: 0, pageSize: 20,
    });
    if (!result.ok) return;
    const entries = mapWaitlistRows(result.value.rows);
    setWaitlistMatches(entries);
    const refreshedSelected = selectedWaitlistRef.current
      ? entries.find((entry) => entry.id === selectedWaitlistRef.current?.id) ?? null
      : null;
    selectedWaitlistRef.current = refreshedSelected;
    setSelectedWaitlist(refreshedSelected);
  };

  const searchWaitlistEntries = async (parameters: Record<string, unknown>) => {
    const parsed = parseWaitlistSearchParameters(parameters);
    if (!parsed.ok) throw new Error(parsed.code);
    const result = await fetchStaffWaitlist({
      status: parsed.value.status, doctor: parsed.value.doctor, service: parsed.value.service, query: parsed.value.query, page: 0, pageSize: 20,
    });
    if (!result.ok) {
      throw new Error(result.code === 'forbidden' ? 'staff_access_expired' : 'waitlist_unavailable');
    }
    lastWaitlistSearchRef.current = {
      query: parsed.value.query, status: parsed.value.status, doctor: parsed.value.doctor, service: parsed.value.service,
    };
    const entries = mapWaitlistRows(result.value.rows);
    setWaitlistMatches(entries);
    return JSON.stringify({
      total: result.value.total,
      items: entries,
      note: 'Entries are read-only here. Use prepare_waitlist_draft for a new request or a permitted status change; staff must confirm it in the page.',
    });
  };

  const prepareWaitlistDraft = async (parameters: Record<string, unknown>) => {
    let freshEntry: WaitlistSearchResult | null = null;
    if (parameters?.action === 'update') {
      if (typeof parameters.request_id !== 'string') throw new Error('select_waitlist_first');
      const lookup = await fetchStaffWaitlist({
        status: 'all', doctor: '', service: '', query: parameters.request_id, page: 0, pageSize: 10,
      });
      if (!lookup.ok) throw new Error(lookup.code === 'forbidden' ? 'staff_access_expired' : 'waitlist_unavailable');
      freshEntry = mapWaitlistRows(lookup.value.rows)
        .find((entry) => entry.id === parameters.request_id) ?? null;
      if (!freshEntry) throw new Error('waitlist_unavailable');
    }
    const parsed = parseWaitlistDraftParameters(parameters, selectedPatientRef.current, freshEntry);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const nextDraft: WaitlistDraft = spec.action === 'create'
      ? {
          id: ++draftId.current,
          action: 'create',
          patientId: spec.patientId,
          patientCode: selectedPatientRef.current?.patient_code ?? null,
          requestId: null,
          status: null,
          doctor: spec.doctor,
          services: spec.services,
          dateStart: spec.dateStart ?? '',
          dateEnd: spec.dateEnd ?? '',
          timeOfDay: spec.timeOfDay,
          notes: spec.notes,
          offeredSlot: '',
        }
      : {
          id: ++draftId.current,
          action: 'update',
          patientId: null,
          patientCode: null,
          requestId: spec.requestId,
          status: spec.status,
          doctor: '',
          services: [],
          dateStart: '',
          dateEnd: '',
          timeOfDay: 'any',
          notes: '',
          offeredSlot: spec.offeredSlot ?? '',
        };
    setWaitlistDraft(nextDraft);
    setWaitlistDraftError('');
    setWaitlistDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      target: spec.action === 'create'
        ? { patient_id: spec.patientId, patient_code: selectedPatientRef.current?.patient_code ?? null }
        : { request_id: spec.requestId, proposed_status: spec.status, offered_slot: spec.offeredSlot ?? null },
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardWaitlistDraft = () => {
    setWaitlistDraft(null);
    setWaitlistDraftError('');
    setWaitlistDraftStatus(copy('تم تجاهل مسودة قائمة الانتظار دون حفظ أي تغيير.', 'Waitlist draft discarded without saving changes.'));
  };

  const confirmWaitlistDraft = async () => {
    if (!waitlistDraft || waitlistDraftBusy) return;
    setWaitlistDraftBusy(true);
    setWaitlistDraftError('');
    setWaitlistDraftStatus('');
    try {
      const result = waitlistDraft.action === 'create'
        ? await createStaffWaitlistRequest({
            patientId: waitlistDraft.patientId ?? '',
            doctor: waitlistDraft.doctor.trim(),
            services: waitlistDraft.services,
            dateStart: waitlistDraft.dateStart.trim() || null,
            dateEnd: waitlistDraft.dateEnd.trim() || null,
            timeOfDay: waitlistDraft.timeOfDay,
            notes: waitlistDraft.notes.trim(),
          })
        : await updateStaffWaitlistStatus({
            requestId: waitlistDraft.requestId ?? '',
            status: waitlistDraft.status ?? 'offered',
            offeredSlot: waitlistDraft.offeredSlot.trim() || null,
            contactSummary: waitlistDraft.status === 'offered'
              ? copy('عرض تم حجزه بمساعدة المساعد بعد تأكيد الموظف.', 'Waitlist offer confirmed by staff from the copilot.')
              : undefined,
          });
      if (!result.ok) {
        if (result.code === 'forbidden') throw new Error('staff_access_expired');
        throw new Error(result.code ?? 'save_failed');
      }
      await refreshWaitlistMatches();
      setWaitlistDraft(null);
      setWaitlistDraftStatus(waitlistDraft.action === 'create'
        ? copy('تم إضافة الطلب إلى قائمة الانتظار بعد تأكيدك.', 'Waitlist request added after your confirmation.')
        : copy('تم تحديث حالة الطلب بعد تأكيدك.', 'Waitlist status updated after your confirmation.'));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setWaitlistDraftError(code === 'staff_access_expired' || code === 'session_expired'
        ? copy('انتهت صلاحية جلسة الموظف. سجّل الدخول مجددًا قبل الحفظ.', 'The staff session expired. Sign in again before saving.')
        : copy('تعذر حفظ التغيير. تحقق من البيانات وحاول مجددًا.', 'Could not save the change. Check the details and retry.'));
    } finally {
      setWaitlistDraftBusy(false);
    }
  };

  const summarizeFeedbackDashboard = async (parameters: Record<string, unknown>) => {
    const parsed = parseDashboardFilterParameters(parameters, { allowStatus: false });
    if (!parsed.ok) throw new Error(parsed.code);
    const defaults = defaultFeedbackFilters();
    const result = await fetchFeedbackDashboard({
      fromDate: parsed.value.date_from ?? defaults.fromDate,
      toDate: parsed.value.date_to ?? defaults.toDate,
      service: parsed.value.service ?? '',
      doctor: parsed.value.doctor ?? '',
      rating: '',
      label: '',
    });
    if (!result.ok) throw new Error(result.code === 'forbidden' ? 'staff_access_expired' : 'dashboard_unavailable');
    const value = result.value;
    const summaryText = feedbackDashboardSummaryText(value, language);
    setDashboardSummary(summaryText);
    return JSON.stringify({
      source: 'feedback_dashboard',
      date_range: value.date_range,
      overview: value.overview,
      per_doctor: value.per_doctor.map((row) => ({ doctor: row.doctor_slug, submissions: row.submissions, average_rating: row.average_rating })),
      per_service: value.per_service.map((row) => ({ service: row.service_slug, submissions: row.submissions, average_rating: row.average_rating })),
      top_issue_categories: value.issues.category_counts.slice(0, 5),
      recent_negative_count: value.recent_negative.length,
      recent_negative_awaiting_reply: value.recent_negative.filter((row) => row.contact_requested).length,
      summary: summaryText,
      note: 'Aggregate feedback metrics only. Read the recent-negative list with patient details in the feedback tab.',
    });
  };

  const summarizeReceptionDashboard = async (parameters: Record<string, unknown>) => {
    const parsed = parseDashboardFilterParameters(parameters, { allowStatus: true });
    if (!parsed.ok) throw new Error(parsed.code);
    const result = await fetchReceptionDashboard({
      fromDate: parsed.value.date_from ?? cairoDateString(),
      toDate: parsed.value.date_to ?? cairoDateString(7),
      service: parsed.value.service ?? '',
      doctor: parsed.value.doctor ?? '',
      status: (parsed.value.status ?? '') as import('../lib/receptionDashboard').ReceptionDashboardStatus | '',
    });
    if (!result.ok) throw new Error(result.code === 'forbidden' ? 'staff_access_expired' : 'dashboard_unavailable');
    const value = result.value;
    setDashboardSummary(receptionDashboardSummaryText(value, language));
    return JSON.stringify({
      source: 'reception_operational_dashboard',
      date_range: value.date_range,
      cairo_today: value.cairo_today,
      summary: value.summary,
      doctor_workload: value.doctor_workload.map((row) => ({
        doctor: row.doctor_slug, total: row.total, confirmed: row.confirmed, completed: row.completed,
      })),
      patient_activity: {
        new_patients: value.patient_activity.new_patients,
        returning_patients: value.patient_activity.returning_patients,
      },
      kpi_strip: value.kpi_strip ?? null,
      summary_text: receptionDashboardSummaryText(value, language),
      note: 'Operational aggregates only. Finance and admin analytics are not part of this copilot.',
    });
  };

  // ---------------------------------------------------------------------
  // Administrator finance and analytics summaries (issue #187). Read-only:
  // every figure comes from the server-calculated `admin_clinic_analytics`
  // and `admin_kpi_analytics` SECURITY DEFINER RPCs, which recheck
  // `is_clinic_administrator()` per request, so receptionist, patient,
  // anonymous, and expired tokens are denied server-side. The payloads keep
  // the two amount families the RPCs return visibly separate — recorded
  // ledger entries (ADR-0005) versus booked appointment price snapshots
  // (#85) — include no patient-identifying details, and the copilot never
  // creates or modifies finance entries.
  // ---------------------------------------------------------------------

  const adminAnalyticsUnavailable = (code: string): Error =>
    new Error(code === 'forbidden' ? 'admin_access_required' : 'dashboard_unavailable');

  /** Shared read-only doctrine note for both admin summary payloads. */
  const adminSummaryNote = 'Amount families are reported separately: recorded ledger entries versus booked appointment values. No patient-identifying details are included. This copilot cannot create or modify finance entries.';

  /** Shared filter mapping for both admin analytics RPCs. */
  const parseAdminFilters = (parameters: Record<string, unknown>) => {
    const parsed = parseDashboardFilterParameters(parameters, { allowStatus: true });
    if (!parsed.ok) throw new Error(parsed.code);
    return {
      fromDate: parsed.value.date_from ?? cairoDateString(-30),
      toDate: parsed.value.date_to ?? cairoDateString(),
      doctor: parsed.value.doctor ?? '',
      service: parsed.value.service ?? '',
      status: parsed.value.status ?? '',
    };
  };

  const summarizeAdminFinance = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const result = await fetchClinicAnalytics(parseAdminFilters(parameters));
    if (!result.ok) throw adminAnalyticsUnavailable(result.code);
    const value = result.value;
    const summaryText = adminFinanceSummaryText(value, language);
    setDashboardSummary(summaryText);
    return JSON.stringify({
      source: 'admin_clinic_finance',
      date_range: value.date_range,
      filters: value.filters,
      money: {
        currency: value.finance.currency,
        total_revenue: value.finance.total_revenue,
        total_expenses: value.finance.total_expenses,
        net_income: value.finance.net_income,
        filter_note: value.finance.filter_note ?? null,
        ledger_note: 'recorded finance ledger entries (audited, date-range-only filters)',
      },
      booked_value: {
        currency: value.booked_value.currency,
        total_booked: value.booked_value.total_booked,
        unpriced_appointments: value.booked_value.unpriced_appointments,
        filter_note: value.booked_value.note ?? null,
        snapshots_note: 'booked appointment totals from saved price snapshots — separate from ledger amounts',
      },
      monthly_ledger: value.finance.monthly_ledger.slice(-6),
      daily_ledger: value.finance.daily_ledger.slice(-14),
      summary: {
        total_appointments: value.summary.total_appointments,
        unique_patients: value.summary.unique_patients,
        status_breakdown: value.summary.status_breakdown,
      },
      completed_visits_per_doctor: value.completed_visits_per_doctor.map((row) => ({
        doctor: row.doctor_slug, name_en: row.doctor_name_en, completed: row.completed_count,
      })),
      service_volumes: value.service_volumes.map((row) => ({
        service: row.service_slug, name_en: row.service_name_en, volume: row.volume,
      })),
      summary_text: summaryText,
      note: adminSummaryNote,
    });
  };

  const summarizeAdminKpis = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const result = await fetchClinicKpis(parseAdminFilters(parameters));
    if (!result.ok) throw adminAnalyticsUnavailable(result.code);
    const value = result.value;
    const k = value.kpis;
    const summaryText = adminKpiSummaryText(value, language);
    setDashboardSummary(summaryText);
    return JSON.stringify({
      source: 'admin_kpi_analytics',
      date_range: value.date_range,
      filters: value.filters,
      attendance: {
        counts: k.attendance.counts,
        resolved_visits: k.attendance.resolved_visits,
        pre_visit_cancellations: k.attendance.pre_visit_cancellations,
        no_show: k.attendance.no_show,
        attendance_rate: k.attendance.attendance_rate,
        no_show_rate: k.attendance.no_show_rate,
        per_doctor: k.attendance.per_doctor.map((row) => ({
          doctor: row.doctor_slug, completed: row.completed, no_show: row.no_show, attendance_rate: row.attendance_rate,
        })),
      },
      retention: k.retention,
      utilization: {
        published_minutes: k.utilization.published_minutes,
        booked_minutes: k.utilization.booked_minutes,
        closed_days: k.utilization.closed_days,
        utilization_rate: k.utilization.utilization_rate,
        per_doctor: k.utilization.per_doctor.map((row) => ({
          doctor: row.doctor_slug, utilization_rate: row.utilization_rate,
        })),
      },
      money: {
        snapshots: { ...k.money.snapshots, snapshots_note: 'booked appointment totals from saved price snapshots' },
        ledger: { ...k.money.ledger, ledger_note: 'recorded finance ledger entries (audited, date-range-only filters)' },
      },
      operations: {
        avg_lead_days: k.operations.lead.avg_lead_days,
        reschedule_count: k.operations.reschedule.count,
        busiest_weekday: k.operations.busiest_weekday,
        busiest_hour: k.operations.busiest_hour,
        notifications: k.operations.notifications,
      },
      summary: summaryText,
      note: adminSummaryNote,
    });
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
      if (selected.status !== 'confirmed' && selected.status !== 'pending' && selected.status !== 'reschedule_required') throw new Error('appointment_not_reschedulable');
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
      if (selected.status !== 'confirmed' && selected.status !== 'pending' && selected.status !== 'reschedule_required') throw new Error('appointment_not_reschedulable');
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

  // --- Administrator catalog (issue #185) -----------------------------------
  // Doctor, service, and eligibility drafts. Reads and writes go through the
  // admin_* SECURITY DEFINER RPCs, so the server rechecks the administrator
  // role on every call — a receptionist or patient token is denied even if
  // the assistant tries these tools. The client-side role guard below only
  // spares non-administrators a pointless round trip; it is never the
  // authorization boundary.

  const requireAdministrator = () => {
    if (role !== 'administrator') throw new Error('admin_access_required');
  };

  const catalogErrorCodeCopy: Record<string, [string, string]> = {
    duplicate: ['يوجد سجل بنفس المعرّف بالفعل.', 'A record with this identifier already exists.'],
    not_found: ['لم يُعد العنصر موجودًا؛ حدّث نتائج البحث وحاول مرة أخرى.', 'The record no longer exists; refresh the search and retry.'],
    invalid_slug: ['المعرّف يجب أن يكون أحرفًا إنجليزية صغيرة وأرقامًا وشرطات فقط.', 'The identifier must be lowercase letters, numbers, and dashes only.'],
    invalid_price: ['السعر غير صالح؛ استخدم رقمًا غير سالب.', 'The price is invalid; use a non-negative number.'],
    invalid_duration: ['المدة يجب أن تكون دقيقة واحدة على الأقل.', 'The duration must be at least one minute.'],
    invalid_buffer: ['الفاصل الزمني غير صالح.', 'The buffer time is invalid.'],
    invalid_bio_ar: ['النبذة العربية غير صالحة.', 'The Arabic bio is invalid.'],
    invalid_bio_en: ['النبذة الإنجليزية غير صالحة.', 'The English bio is invalid.'],
    invalid_years_experience: ['سنوات الخبرة يجب أن تكون رقمًا بين 0 و80.', 'Years of experience must be a number between 0 and 80.'],
    invalid_image_url: ['رابط الصورة يجب أن يكون رابط http(s) صالحًا.', 'The image URL must be a valid http(s) link.'],
    unsupported_doctor_field: ['أحد حقول الطبيب غير مسموح بها.', 'One of the doctor fields is not allowed.'],
    unsupported_service_field: ['أحد حقول الخدمة غير مسموح بها.', 'One of the service fields is not allowed.'],
    unsupported_eligibility_field: ['أحد حقول الأهلية غير مسموح بها.', 'One of the eligibility fields is not allowed.'],
    unknown_field: ['أحد الحقول غير مسموح بها.', 'One of the fields is not allowed.'],
    empty_update: ['لا يوجد أي تغيير للحفظ.', 'There is no change to save.'],
    no_doctor_changes: ['لا يوجد أي تغيير في بيانات الطبيب.', 'There is no change to the doctor profile.'],
    no_service_changes: ['لا يوجد أي تغيير في بيانات الخدمة.', 'There is no change to the service.'],
    missing_doctor_fields: ['أكمل اسمي الطبيب وتخصصيه قبل التأكيد.', 'Complete the doctor names and specialties before confirming.'],
    missing_service_fields: ['أكمل اسمي الخدمة قبل التأكيد.', 'Complete the service names before confirming.'],
    missing_price: ['أدخل سعر الأهلية أو اتركه فارغًا للوراثة.', 'Enter an eligibility price or leave it blank to inherit.'],
    select_doctor_first: ['اختر طبيبًا من نتائج البحث أولًا.', 'Select a doctor from the search results first.'],
    select_service_first: ['اختر خدمة من نتائج البحث أولًا.', 'Select a service from the search results first.'],
    select_eligibility_first: ['اختر زوج الطبيب والخدمة أولًا.', 'Select the doctor/service pair first.'],
    invalid_weekday: ['اليوم يجب أن يكون رقمًا من 0 (الأحد) إلى 6 (السبت).', 'The weekday must be a number from 0 (Sunday) through 6 (Saturday).'],
    invalid_time: ['الأوقات يجب أن تكون بصيغة ساعة:دقيقة مثل 09:30.', 'Times must be in hour:minute format such as 09:30.'],
    invalid_window: ['نهاية الفترة يجب أن تكون بعد بدايتها (وإغلاق اليوم لا يقبل فترة زمنية).', 'The end time must be after the start time (and a full-day closure takes no window).'],
    invalid_date: ['التاريخ يجب أن يكون بصيغة سنة-شهر-يوم مثل 2026-12-25.', 'The date must be in year-month-day format such as 2026-12-25.'],
    invalid_kind: ['نوع الاستثناء يجب أن يكون إغلاقًا كامل اليوم أو ساعات معدلة.', 'The exception kind must be a full-day closure or adjusted hours.'],
    invalid_reason: ['سبب الاستثناء أطول من المسموح (500 حرف).', 'The exception reason exceeds the 500-character limit.'],
    invalid_id: ['لم يُعثر على هذه الفترة في نتائج البحث؛ ابحث عن الطبيب وحاول مرة أخرى.', 'That window was not found in the search results; search the doctor and retry.'],
    overlapping_window: ['الفترة تتعارض مع فترة أخرى لنفس الطبيب في اليوم نفسه.', 'This window overlaps another window for the same doctor on that day.'],
    select_weekly_hours_first: ['ابحث عن ساعات هذا الطبيب الأسبوعية أولًا ثم أعد المحاولة.', "Search this doctor's weekly hours first, then retry."],
    unsupported_weekly_hours_field: ['أحد حقول الساعات الأسبوعية غير مسموح به.', 'One of the weekly-hours fields is not allowed.'],
    unsupported_schedule_exception_field: ['أحد حقول استثناء الجدولة غير مسموح به.', 'One of the schedule-exception fields is not allowed.'],
    admin_access_required: ['هذه العملية مخصصة لمدير العيادة بعد تسجيل الدخول.', 'This action requires a signed-in clinic administrator.'],
  };
  const catalogErrorText = (code: string) => {
    const entry = catalogErrorCodeCopy[code];
    if (entry) return copy(entry[0], entry[1]);
    return copy('تعذر حفظ التغيير. تحقق من البيانات وحاول مجددًا.', 'Could not save the change. Check the details and retry.');
  };

  const selectDoctor = (doctor: DoctorCatalogItem) => {
    selectedDoctorRef.current = doctor;
    setSelectedDoctor(doctor);
    setDoctorDraftStatus(copy(`تم اختيار الطبيب ${doctor.name_en} (${doctor.slug}).`, `Doctor ${doctor.name_en} (${doctor.slug}) selected.`));
  };

  const searchAdminDoctors = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    if (Object.keys(parameters).some((key) => key !== 'query')) throw new Error('unsupported_doctor_field');
    const search = typeof parameters.query === 'string' ? parameters.query.trim() : '';
    if (search.length > 100) throw new Error('invalid_query');
    const result = await adminCatalogRpc('admin_list_doctors');
    const rows = mapDoctorRows(Array.isArray(result.doctors) ? result.doctors : [])
      .filter((doctor) => catalogRowMatchesQuery(search, [
        { value: doctor.slug }, { value: doctor.name_ar }, { value: doctor.name_en }, { value: doctor.specialty_en },
      ]))
      .slice(0, 20);
    lastDoctorSearchRef.current = search;
    setDoctorMatches(rows);
    setSelectedDoctor(null);
    selectedDoctorRef.current = null;
    return JSON.stringify({
      total: rows.length,
      items: rows.map((doctor) => ({
        slug: doctor.slug, name_ar: doctor.name_ar, name_en: doctor.name_en,
        specialty_en: doctor.specialty_en, years_experience: doctor.years_experience, is_active: doctor.is_active,
      })),
      note: 'Administrator-only catalog read. Use prepare_doctor_draft to prepare a create or update draft; nothing saves until the administrator confirms in the page.',
    });
  };

  const prepareDoctorDraft = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const parsed = parseDoctorDraftParameters(parameters, selectedDoctorRef.current);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const patch = spec.patch;
    const nextDraft: DoctorDraft = {
      id: ++draftId.current,
      action: spec.action,
      slug: spec.slug,
      slugText: spec.slug,
      nameAr: String(patch.name_ar ?? ''),
      nameEn: String(patch.name_en ?? ''),
      specialtyAr: String(patch.specialty_ar ?? ''),
      specialtyEn: String(patch.specialty_en ?? ''),
      bioAr: typeof patch.bio_ar === 'string' ? patch.bio_ar : '',
      bioEn: typeof patch.bio_en === 'string' ? patch.bio_en : '',
      yearsText: patch.years_experience === null || patch.years_experience === undefined ? '' : String(patch.years_experience),
      imageUrl: typeof patch.image_url === 'string' ? patch.image_url : '',
      isActive: patch.is_active !== false,
    };
    setDoctorDraft(nextDraft);
    setDoctorDraftError('');
    setDoctorDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      doctor: { slug: spec.slug, ...(spec.action === 'update' ? { current: selectedDoctorRef.current?.name_en ?? null } : {}) },
      proposed_values: patch,
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardDoctorDraft = () => {
    setDoctorDraft(null);
    setDoctorDraftError('');
    setDoctorDraftStatus(copy('تم تجاهل مسودة الطبيب دون حفظ أي تغيير.', 'Doctor draft discarded without saving changes.'));
  };

  const confirmDoctorDraft = async () => {
    if (!doctorDraft || doctorDraftBusy) return;
    setDoctorDraftBusy(true);
    setDoctorDraftError('');
    setDoctorDraftStatus('');
    try {
      // Re-validate the edited draft through the same pure parser used at
      // prepare time; the server revalidates everything again authoritatively.
      const parsed = parseDoctorDraftParameters({
        action: doctorDraft.action,
        ...(doctorDraft.action === 'create'
          ? { slug: doctorDraft.slugText }
          : { slug: doctorDraft.slug }),
        name_ar: doctorDraft.nameAr,
        name_en: doctorDraft.nameEn,
        specialty_ar: doctorDraft.specialtyAr,
        specialty_en: doctorDraft.specialtyEn,
        bio_ar: doctorDraft.bioAr,
        bio_en: doctorDraft.bioEn,
        years_experience: doctorDraft.yearsText.trim() === '' ? null : Number(doctorDraft.yearsText.trim()),
        image_url: doctorDraft.imageUrl.trim() === '' ? null : doctorDraft.imageUrl.trim(),
        is_active: doctorDraft.isActive,
      }, selectedDoctorRef.current);
      if (!parsed.ok) throw new Error(parsed.code);
      const spec = parsed.value;
      const result = spec.action === 'create'
        ? await adminCatalogRpc('admin_create_doctor', { p_patch: { ...spec.patch, slug: spec.slug } })
        : await adminCatalogRpc('admin_update_doctor', { p_doctor: spec.slug, p_patch: spec.patch });
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      setDoctorDraft(null);
      setDoctorDraftStatus(spec.action === 'create'
        ? copy(`تم إنشاء ملف الطبيب ${spec.slug} بعد تأكيدك.`, `Doctor profile ${spec.slug} created after your confirmation.`)
        : copy(`تم تحديث ملف الطبيب ${spec.slug} بعد تأكيدك.`, `Doctor profile ${spec.slug} updated after your confirmation.`));
      if (lastDoctorSearchRef.current !== null) {
        const refreshed = await adminCatalogRpc('admin_list_doctors');
        setDoctorMatches(mapDoctorRows(Array.isArray(refreshed.doctors) ? refreshed.doctors : [])
          .filter((doctor) => catalogRowMatchesQuery(lastDoctorSearchRef.current ?? '', [
            { value: doctor.slug }, { value: doctor.name_ar }, { value: doctor.name_en }, { value: doctor.specialty_en },
          ])).slice(0, 20));
      }
    } catch (error) {
      setDoctorDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setDoctorDraftBusy(false);
    }
  };

  const selectService = (service: ServiceCatalogItem) => {
    selectedServiceRef.current = service;
    setSelectedService(service);
    setServiceDraftStatus(copy(`تم اختيار الخدمة ${service.name_en} (${service.slug}).`, `Service ${service.name_en} (${service.slug}) selected.`));
  };

  const searchAdminServices = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    if (Object.keys(parameters).some((key) => key !== 'query')) throw new Error('unsupported_service_field');
    const search = typeof parameters.query === 'string' ? parameters.query.trim() : '';
    if (search.length > 100) throw new Error('invalid_query');
    const result = await adminCatalogRpc('admin_list_services');
    const rows = mapServiceRows(Array.isArray(result.services) ? result.services : [])
      .filter((service) => catalogRowMatchesQuery(search, [
        { value: service.slug }, { value: service.name_ar }, { value: service.name_en },
      ]))
      .slice(0, 20);
    lastServiceSearchRef.current = search;
    setServiceMatches(rows);
    setSelectedService(null);
    selectedServiceRef.current = null;
    return JSON.stringify({
      total: rows.length,
      items: rows.map((service) => ({
        slug: service.slug, name_ar: service.name_ar, name_en: service.name_en,
        duration_minutes: service.duration_minutes, buffer_minutes: service.buffer_minutes,
        price_egp: service.price_egp, is_active: service.is_active,
      })),
      note: 'price_egp null means unpriced and zero means free. Use prepare_service_draft to prepare a create or update draft; nothing saves until the administrator confirms in the page.',
    });
  };

  const prepareServiceDraft = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const parsed = parseServiceDraftParameters(parameters, selectedServiceRef.current);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const patch = spec.patch;
    const nextDraft: ServiceDraft = {
      id: ++draftId.current,
      action: spec.action,
      slug: spec.slug,
      slugText: spec.slug,
      nameAr: String(patch.name_ar ?? ''),
      nameEn: String(patch.name_en ?? ''),
      descriptionAr: typeof patch.description_ar === 'string' ? patch.description_ar : '',
      descriptionEn: typeof patch.description_en === 'string' ? patch.description_en : '',
      durationText: patch.duration_minutes === null || patch.duration_minutes === undefined ? '' : String(patch.duration_minutes),
      bufferText: patch.buffer_minutes === null || patch.buffer_minutes === undefined ? '' : String(patch.buffer_minutes),
      priceText: patch.price_egp === null || patch.price_egp === undefined ? '' : String(patch.price_egp),
      painLevel: typeof patch.pain_level === 'string' ? patch.pain_level : '',
      isActive: patch.is_active !== false,
    };
    setServiceDraft(nextDraft);
    setServiceDraftError('');
    setServiceDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      service: { slug: spec.slug },
      proposed_values: patch,
      unset_vs_zero: 'duration/buffer/price text empty means unset (null); zero is a configured value such as a free price or no buffer.',
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardServiceDraft = () => {
    setServiceDraft(null);
    setServiceDraftError('');
    setServiceDraftStatus(copy('تم تجاهل مسودة الخدمة دون حفظ أي تغيير.', 'Service draft discarded without saving changes.'));
  };

  const confirmServiceDraft = async () => {
    if (!serviceDraft || serviceDraftBusy) return;
    setServiceDraftBusy(true);
    setServiceDraftError('');
    setServiceDraftStatus('');
    try {
      let duration: number | null;
      try {
        duration = parseCatalogNumberText(serviceDraft.durationText, 1);
      } catch {
        throw new Error('invalid_duration');
      }
      let buffer: number | null;
      try {
        buffer = parseCatalogNumberText(serviceDraft.bufferText, 0);
      } catch {
        throw new Error('invalid_buffer');
      }
      let price: number | null;
      try {
        price = parsePriceText(serviceDraft.priceText);
      } catch {
        throw new Error('invalid_price');
      }
      const parsed = parseServiceDraftParameters({
        action: serviceDraft.action,
        ...(serviceDraft.action === 'create'
          ? { slug: serviceDraft.slugText }
          : { slug: serviceDraft.slug }),
        name_ar: serviceDraft.nameAr,
        name_en: serviceDraft.nameEn,
        description_ar: serviceDraft.descriptionAr,
        description_en: serviceDraft.descriptionEn,
        duration_minutes: duration,
        buffer_minutes: buffer,
        price_egp: price,
        pain_level: serviceDraft.painLevel || null,
        is_active: serviceDraft.isActive,
      }, selectedServiceRef.current);
      if (!parsed.ok) throw new Error(parsed.code);
      const spec = parsed.value;
      const result = spec.action === 'create'
        ? await adminCatalogRpc('admin_create_service', { p_patch: { ...spec.patch, slug: spec.slug } })
        : await adminCatalogRpc('admin_update_service', { p_service: spec.slug, p_patch: spec.patch });
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      setServiceDraft(null);
      setServiceDraftStatus(spec.action === 'create'
        ? copy(`تم إنشاء الخدمة ${spec.slug} بعد تأكيدك.`, `Service ${spec.slug} created after your confirmation.`)
        : copy(`تم تحديث الخدمة ${spec.slug} بعد تأكيدك.`, `Service ${spec.slug} updated after your confirmation.`));
      if (lastServiceSearchRef.current !== null) {
        const refreshed = await adminCatalogRpc('admin_list_services');
        setServiceMatches(mapServiceRows(Array.isArray(refreshed.services) ? refreshed.services : [])
          .filter((service) => catalogRowMatchesQuery(lastServiceSearchRef.current ?? '', [
            { value: service.slug }, { value: service.name_ar }, { value: service.name_en },
          ])).slice(0, 20));
      }
    } catch (error) {
      setServiceDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setServiceDraftBusy(false);
    }
  };

  const selectEligibility = (entry: EligibilitySelection) => {
    selectedEligibilityRef.current = entry;
    setSelectedEligibility(entry);
    setEligibilityDraftStatus(copy(
      `تم اختيار أهلية الخدمة ${entry.eligibility.service_slug} للطبيب ${entry.doctorSlug}.`,
      `Eligibility for service ${entry.eligibility.service_slug} of doctor ${entry.doctorSlug} selected.`,
    ));
  };

  const searchDoctorServiceEligibility = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const allowed = new Set(['doctor_slug', 'query']);
    if (Object.keys(parameters).some((key) => !allowed.has(key))) throw new Error('unsupported_eligibility_field');
    const doctorSlug = typeof parameters.doctor_slug === 'string' ? parameters.doctor_slug.trim() : '';
    if (!CATALOG_SLUG_PATTERN.test(doctorSlug) || doctorSlug.length > 120) throw new Error('invalid_slug');
    const search = typeof parameters.query === 'string' ? parameters.query.trim() : '';
    if (search.length > 100) throw new Error('invalid_query');
    const result = await adminCatalogRpc('admin_list_doctor_services', { p_doctor: doctorSlug });
    if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
    const rows = mapEligibilityRows(Array.isArray(result.eligibility) ? result.eligibility : [])
      .filter((eligibility) => catalogRowMatchesQuery(search, [
        { value: eligibility.service_slug }, { value: eligibility.service_name_ar }, { value: eligibility.service_name_en },
      ]))
      .slice(0, 20);
    const selections = rows.map((eligibility) => ({ doctorSlug, eligibility }));
    lastEligibilitySearchRef.current = doctorSlug;
    setEligibilityMatches(selections);
    setSelectedEligibility(null);
    selectedEligibilityRef.current = null;
    return JSON.stringify({
      total: rows.length,
      items: rows.map((eligibility) => ({
        service_slug: eligibility.service_slug,
        service_name_en: eligibility.service_name_en,
        service_is_active: eligibility.service_is_active,
        effective_price_egp: eligibility.price_egp,
        price_source: eligibility.price_source,
      })),
      price_note: 'effective price is the per-doctor override when price_source is override, otherwise the inherited service price; unset means no price is configured.',
      note: 'Administrator-only read. Use prepare_doctor_service_draft to add a pair or change its override price; nothing saves until the administrator confirms in the page.',
    });
  };

  const prepareEligibilityDraft = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const parsed = parseDoctorServiceDraftParameters(parameters, selectedEligibilityRef.current);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const selected = selectedEligibilityRef.current?.eligibility ?? null;
    const selectedServiceForDraft = selectedServiceRef.current?.slug === spec.serviceSlug
      ? selectedServiceRef.current
      : null;
    const nextDraft: EligibilityDraft = {
      id: ++draftId.current,
      action: spec.action,
      doctorSlug: spec.doctorSlug,
      serviceSlug: spec.serviceSlug,
      serviceNameEn: selected?.service_name_en ?? selectedServiceForDraft?.name_en ?? null,
      servicePriceEgp: selected?.service_price_egp ?? selectedServiceForDraft?.price_egp ?? null,
      currentOverride: spec.action === 'update' ? selected?.override_price_egp ?? null : null,
      priceText: spec.overridePriceEgp === null ? '' : String(spec.overridePriceEgp),
    };
    setEligibilityDraft(nextDraft);
    setEligibilityDraftError('');
    setEligibilityDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      eligibility: {
        doctor: spec.doctorSlug,
        service: spec.serviceSlug,
        proposed_override_price_egp: spec.overridePriceEgp,
        proposed_effective_price_egp: spec.overridePriceEgp ?? selected?.service_price_egp ?? null,
      },
      unset_vs_zero: 'override null inherits the service price; zero is a configured free override.',
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardEligibilityDraft = () => {
    setEligibilityDraft(null);
    setEligibilityDraftError('');
    setEligibilityDraftStatus(copy('تم تجاهل مسودة الأهلية دون حفظ أي تغيير.', 'Eligibility draft discarded without saving changes.'));
  };

  const confirmEligibilityDraft = async () => {
    if (!eligibilityDraft || eligibilityDraftBusy) return;
    setEligibilityDraftBusy(true);
    setEligibilityDraftError('');
    setEligibilityDraftStatus('');
    try {
      let overridePrice: number | null;
      try {
        overridePrice = parsePriceText(eligibilityDraft.priceText);
      } catch {
        throw new Error('invalid_price');
      }
      const parsed = parseDoctorServiceDraftParameters({
        action: eligibilityDraft.action,
        doctor_slug: eligibilityDraft.doctorSlug,
        service_slug: eligibilityDraft.serviceSlug,
        price_egp: eligibilityDraft.action === 'create' && overridePrice === null ? undefined : overridePrice,
      }, selectedEligibilityRef.current);
      if (!parsed.ok) throw new Error(parsed.code);
      const spec = parsed.value;
      const result = spec.action === 'create'
        ? await adminCatalogRpc('admin_add_doctor_service', {
            p_doctor: spec.doctorSlug,
            p_service: spec.serviceSlug,
            ...(spec.overridePriceEgp !== null ? { p_price_egp: spec.overridePriceEgp } : {}),
          })
        : await adminCatalogRpc('admin_update_doctor_service', {
            p_doctor: spec.doctorSlug,
            p_service: spec.serviceSlug,
            p_patch: { price_egp: spec.overridePriceEgp },
          });
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      setEligibilityDraft(null);
      setEligibilityDraftStatus(spec.action === 'create'
        ? copy(`تم إتاحة الخدمة ${spec.serviceSlug} للطبيب ${spec.doctorSlug} بعد تأكيدك.`, `Service ${spec.serviceSlug} is now offered by doctor ${spec.doctorSlug} after your confirmation.`)
        : copy(`تم تحديث سعر ${spec.serviceSlug} للطبيب ${spec.doctorSlug} بعد تأكيدك.`, `The ${spec.serviceSlug} price for doctor ${spec.doctorSlug} was updated after your confirmation.`));
      if (lastEligibilitySearchRef.current !== null) {
        const refreshed = await adminCatalogRpc('admin_list_doctor_services', { p_doctor: lastEligibilitySearchRef.current });
        if (refreshed.ok) {
          setEligibilityMatches(mapEligibilityRows(Array.isArray(refreshed.eligibility) ? refreshed.eligibility : [])
            .map((eligibility) => ({ doctorSlug: lastEligibilitySearchRef.current ?? '', eligibility })));
        }
      }
    } catch (error) {
      setEligibilityDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setEligibilityDraftBusy(false);
    }
  };

  // ---------------------------------------------------------------------
  // Administrator schedule tools (issue #186): weekly hours + exceptions.
  // ---------------------------------------------------------------------

  const doctorDisplayName = (slug: string): string | null => {
    if (selectedDoctorRef.current?.slug === slug) return selectedDoctorRef.current.name_en;
    return doctorMatches.find((doctor) => doctor.slug === slug)?.name_en ?? null;
  };

  const searchAdminWeeklyHours = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    if (Object.keys(parameters).some((key) => key !== 'doctor_slug')) throw new Error('unsupported_weekly_hours_field');
    const slug = typeof parameters.doctor_slug === 'string' ? parameters.doctor_slug.trim() : '';
    if (!SCHEDULE_SLUG_PATTERN.test(slug) || slug.length > 120) throw new Error('invalid_slug');
    const result = await adminCatalogRpc('admin_list_weekly_hours', { p_doctor: slug });
    if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
    const selection: WeeklyHoursSelection = {
      doctorSlug: slug,
      weeklyHours: mapWeeklyHoursRows(Array.isArray(result.weekly_hours) ? result.weekly_hours : []),
    };
    lastWeeklyHoursSearchRef.current = slug;
    setWeeklyHoursSelection(selection);
    selectedWeeklyHoursRef.current = selection;
    return JSON.stringify({
      doctor: slug,
      doctor_name_en: doctorDisplayName(slug),
      weekly_hours: selection.weeklyHours,
      weekday_note: 'weekday 0 is Sunday through 6 Saturday; times are Cairo-local HH:MM.',
      note: 'Administrator-only read. Use prepare_weekly_hours_draft to prepare an add or remove draft; nothing saves until the administrator confirms in the page.',
    });
  };

  const prepareWeeklyHoursDraft = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const parsed = parseWeeklyHoursDraftParameters(parameters, selectedWeeklyHoursRef.current);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const nextDraft: WeeklyHoursDraft = spec.action === 'create'
      ? {
          id: ++draftId.current,
          action: 'create',
          doctorSlug: spec.doctorSlug,
          doctorNameEn: doctorDisplayName(spec.doctorSlug),
          weekday: spec.weekday,
          startsText: spec.startsAtLocal,
          endsText: spec.endsAtLocal,
          removed: null,
        }
      : {
          id: ++draftId.current,
          action: 'delete',
          doctorSlug: spec.doctorSlug,
          doctorNameEn: doctorDisplayName(spec.doctorSlug),
          weekday: spec.weeklyHours.weekday,
          startsText: spec.weeklyHours.starts_at_local,
          endsText: spec.weeklyHours.ends_at_local,
          removed: spec.weeklyHours,
        };
    setWeeklyHoursDraft(nextDraft);
    setWeeklyHoursDraftError('');
    setWeeklyHoursDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      doctor: { slug: spec.doctorSlug, name_en: doctorDisplayName(spec.doctorSlug) },
      proposed_values: spec.action === 'create'
        ? { weekday: spec.weekday, starts_at_local: spec.startsAtLocal, ends_at_local: spec.endsAtLocal }
        : { weekday: spec.weeklyHours.weekday, starts_at_local: spec.weeklyHours.starts_at_local, ends_at_local: spec.weeklyHours.ends_at_local, weekly_hours_id: spec.weeklyHours.id },
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardWeeklyHoursDraft = () => {
    setWeeklyHoursDraft(null);
    setWeeklyHoursDraftError('');
    setWeeklyHoursDraftStatus(copy('تم تجاهل مسودة الساعات دون حفظ أي تغيير.', 'Weekly-hours draft discarded without saving changes.'));
  };

  const confirmWeeklyHoursDraft = async () => {
    if (!weeklyHoursDraft || weeklyHoursDraftBusy) return;
    setWeeklyHoursDraftBusy(true);
    setWeeklyHoursDraftError('');
    setWeeklyHoursDraftStatus('');
    try {
      const parsed = parseWeeklyHoursDraftParameters(
        weeklyHoursDraft.action === 'create'
          ? {
              action: 'create',
              doctor_slug: weeklyHoursDraft.doctorSlug,
              weekday: weeklyHoursDraft.weekday,
              starts_at_local: weeklyHoursDraft.startsText.trim(),
              ends_at_local: weeklyHoursDraft.endsText.trim(),
            }
          : {
              action: 'delete',
              doctor_slug: weeklyHoursDraft.doctorSlug,
              weekly_hours_id: weeklyHoursDraft.removed?.id ?? '',
            },
        selectedWeeklyHoursRef.current,
      );
      if (!parsed.ok) throw new Error(parsed.code);
      const spec = parsed.value;
      const result = spec.action === 'create'
        ? await adminCatalogRpc('admin_add_weekly_hours', {
            p_doctor: spec.doctorSlug,
            p_patch: { weekday: spec.weekday, starts_at_local: spec.startsAtLocal, ends_at_local: spec.endsAtLocal },
          })
        : await adminCatalogRpc('admin_delete_weekly_hours', {
            p_doctor: spec.doctorSlug,
            p_id: spec.weeklyHours.id,
          });
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      setWeeklyHoursDraft(null);
      setWeeklyHoursDraftStatus(spec.action === 'create'
        ? copy(`تمت إضافة فترة العمل ${spec.startsAtLocal}–${spec.endsAtLocal} بعد تأكيدك.`, `The ${spec.startsAtLocal}–${spec.endsAtLocal} window was added after your confirmation.`)
        : copy(`تم حذف فترة العمل بعد تأكيدك.`, 'The recurring window was removed after your confirmation.'));
      if (lastWeeklyHoursSearchRef.current !== null) {
        const refreshed = await adminCatalogRpc('admin_list_weekly_hours', { p_doctor: spec.doctorSlug });
        if (refreshed.ok) {
          const selection: WeeklyHoursSelection = {
            doctorSlug: spec.doctorSlug,
            weeklyHours: mapWeeklyHoursRows(Array.isArray(refreshed.weekly_hours) ? refreshed.weekly_hours : []),
          };
          setWeeklyHoursSelection(selection);
          selectedWeeklyHoursRef.current = selection;
        }
      }
    } catch (error) {
      setWeeklyHoursDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setWeeklyHoursDraftBusy(false);
    }
  };

  const searchAdminScheduleExceptions = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    if (Object.keys(parameters).some((key) => key !== 'doctor_slug')) throw new Error('unsupported_schedule_exception_field');
    const slug = typeof parameters.doctor_slug === 'string' ? parameters.doctor_slug.trim() : '';
    if (!SCHEDULE_SLUG_PATTERN.test(slug) || slug.length > 120) throw new Error('invalid_slug');
    const result = await adminCatalogRpc('admin_list_schedule_exceptions', { p_doctor: slug });
    if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
    const selection: ScheduleExceptionsSelection = {
      doctorSlug: slug,
      exceptions: mapScheduleExceptionRows(Array.isArray(result.exceptions) ? result.exceptions : []),
    };
    lastScheduleExceptionSearchRef.current = slug;
    setScheduleExceptionSelection(selection);
    selectedScheduleExceptionRef.current = selection;
    return JSON.stringify({
      doctor: slug,
      doctor_name_en: doctorDisplayName(slug),
      exceptions: selection.exceptions,
      note: 'Administrator-only read, newest first. Use prepare_schedule_exception_draft to prepare a closure/adjusted-hours draft or a deletion; nothing saves until the administrator confirms in the page.',
    });
  };

  const prepareScheduleExceptionDraft = async (parameters: Record<string, unknown>) => {
    requireAdministrator();
    const parsed = parseScheduleExceptionDraftParameters(parameters);
    if (!parsed.ok) throw new Error(parsed.code);
    const spec = parsed.value;
    const replaced = selectedScheduleExceptionRef.current?.exceptions
      .find((row) => row.exception_date === spec.exceptionDate) ?? null;
    const nextDraft: ScheduleExceptionDraft = {
      id: ++draftId.current,
      action: spec.action,
      doctorSlug: spec.doctorSlug,
      doctorNameEn: doctorDisplayName(spec.doctorSlug),
      exceptionDateText: spec.exceptionDate,
      kind: spec.action === 'set' ? spec.kind : 'closed',
      startsText: spec.action === 'set' ? spec.startsAtLocal ?? '' : '',
      endsText: spec.action === 'set' ? spec.endsAtLocal ?? '' : '',
      reasonAr: spec.action === 'set' ? spec.reasonAr : replaced?.reason_ar ?? '',
      reasonEn: spec.action === 'set' ? spec.reasonEn : replaced?.reason_en ?? '',
      replaced,
    };
    setScheduleExceptionDraft(nextDraft);
    setScheduleExceptionDraftError('');
    setScheduleExceptionDraftStatus('');
    return JSON.stringify({
      status: 'draft_prepared',
      action: spec.action,
      doctor: { slug: spec.doctorSlug, name_en: doctorDisplayName(spec.doctorSlug) },
      exception_date: spec.exceptionDate,
      proposed_values: spec.action === 'set'
        ? { kind: spec.kind, starts_at_local: spec.startsAtLocal, ends_at_local: spec.endsAtLocal, reason_ar: spec.reasonAr, reason_en: spec.reasonEn }
        : { exception_date: spec.exceptionDate },
      replaces_existing: replaced !== null,
      saved: false,
      requires_explicit_staff_confirmation_in_the_page: true,
    });
  };

  const discardScheduleExceptionDraft = () => {
    setScheduleExceptionDraft(null);
    setScheduleExceptionImpactDraft(null);
    setScheduleExceptionDraftError('');
    setScheduleExceptionDraftStatus(copy('تم تجاهل مسودة الاستثناء دون حفظ أي تغيير.', 'Schedule-exception draft discarded without saving changes.'));
  };

  const confirmScheduleExceptionDraft = async () => {
    if (!scheduleExceptionDraft || scheduleExceptionDraftBusy) return;
    setScheduleExceptionDraftBusy(true);
    setScheduleExceptionDraftError('');
    setScheduleExceptionDraftStatus('');
    try {
      const parsed = parseScheduleExceptionDraftParameters(
        scheduleExceptionDraft.action === 'set'
          ? {
              action: 'set',
              doctor_slug: scheduleExceptionDraft.doctorSlug,
              exception_date: scheduleExceptionDraft.exceptionDateText.trim(),
              kind: scheduleExceptionDraft.kind,
              ...(scheduleExceptionDraft.kind === 'hours'
                ? { starts_at_local: scheduleExceptionDraft.startsText.trim(), ends_at_local: scheduleExceptionDraft.endsText.trim() }
                : {}),
              reason_ar: scheduleExceptionDraft.reasonAr,
              reason_en: scheduleExceptionDraft.reasonEn,
            }
          : {
              action: 'delete',
              doctor_slug: scheduleExceptionDraft.doctorSlug,
              exception_date: scheduleExceptionDraft.exceptionDateText.trim(),
            },
      );
      if (!parsed.ok) throw new Error(parsed.code);
      const spec = parsed.value;
      const result = spec.action === 'set'
        ? await adminCatalogRpc('admin_prepare_schedule_exception', {
            p_doctor: spec.doctorSlug,
            p_date: spec.exceptionDate,
            p_patch: spec.kind === 'hours'
              ? { kind: spec.kind, starts_at_local: spec.startsAtLocal, ends_at_local: spec.endsAtLocal, reason_ar: spec.reasonAr, reason_en: spec.reasonEn }
              : { kind: spec.kind, reason_ar: spec.reasonAr, reason_en: spec.reasonEn },
          })
        : await adminCatalogRpc('admin_delete_schedule_exception', {
            p_doctor: spec.doctorSlug,
            p_date: spec.exceptionDate,
          });
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      if (spec.action === 'set') {
        if (typeof result.preview_id !== 'string' || !Array.isArray(result.affected)) {
          throw new Error('catalog_unavailable');
        }
        setScheduleExceptionImpactDraft({
          previewId: result.preview_id,
          expiresAt: typeof result.expires_at === 'string' ? result.expires_at : '',
          doctorSlug: spec.doctorSlug,
          exceptionDate: spec.exceptionDate,
          affected: result.affected.filter((row): row is ScheduleExceptionImpactDraft['affected'][number] =>
            row && typeof row === 'object'
              && typeof row.id === 'string'
              && typeof row.full_name === 'string'
              && typeof row.starts_at === 'string'
              && Array.isArray(row.services)),
        });
        setScheduleExceptionDraftStatus(copy(
          'راجع الحجوزات المتأثرة في اللوحة ثم أكّد الاستثناء من بطاقة المعاينة.',
          'Review the affected appointments below, then confirm the exception from the impact card.',
        ));
        return;
      }
      setScheduleExceptionDraft(null);
      setScheduleExceptionDraftStatus(
        copy(`تم حذف استثناء ${spec.exceptionDate} للطبيب ${spec.doctorSlug} بعد تأكيدك.`, `The ${spec.exceptionDate} exception for doctor ${spec.doctorSlug} was removed after your confirmation.`)
      );
      if (lastScheduleExceptionSearchRef.current !== null) {
        const refreshed = await adminCatalogRpc('admin_list_schedule_exceptions', { p_doctor: spec.doctorSlug });
        if (refreshed.ok) {
          const selection: ScheduleExceptionsSelection = {
            doctorSlug: spec.doctorSlug,
            exceptions: mapScheduleExceptionRows(Array.isArray(refreshed.exceptions) ? refreshed.exceptions : []),
          };
          setScheduleExceptionSelection(selection);
          selectedScheduleExceptionRef.current = selection;
        }
      }
    } catch (error) {
      setScheduleExceptionDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setScheduleExceptionDraftBusy(false);
    }
  };

  const confirmScheduleExceptionImpact = async () => {
    if (!scheduleExceptionImpactDraft || scheduleExceptionDraftBusy) return;
    setScheduleExceptionDraftBusy(true);
    setScheduleExceptionDraftError('');
    try {
      const result = await adminCatalogRpc('admin_confirm_schedule_exception', {
        p_doctor: scheduleExceptionImpactDraft.doctorSlug,
        p_date: scheduleExceptionImpactDraft.exceptionDate,
        p_preview_id: scheduleExceptionImpactDraft.previewId,
      });
      if (result.code === 'stale_preview' && typeof result.preview_id === 'string' && Array.isArray(result.affected)) {
        setScheduleExceptionImpactDraft((current) => current ? {
          ...current,
          previewId: result.preview_id as string,
          expiresAt: typeof result.expires_at === 'string' ? result.expires_at : '',
          affected: result.affected as ScheduleExceptionImpactDraft['affected'],
        } : current);
        setScheduleExceptionDraftStatus(copy(
          'تغيّرت الحجوزات. راجع المعاينة المحدّثة وأكّد مرة أخرى.',
          'Appointments changed. Review the refreshed preview and confirm again.',
        ));
        return;
      }
      if (!result.ok) throw new Error(typeof result.code === 'string' ? result.code : 'catalog_unavailable');
      setScheduleExceptionImpactDraft(null);
      setScheduleExceptionDraft(null);
      setScheduleExceptionDraftStatus(copy(
        `تم حفظ الاستثناء ووضع ${String(result.affected_count ?? 0)} حجزًا في قائمة إعادة الجدولة.`,
        `The exception was saved; ${String(result.affected_count ?? 0)} appointment(s) now require rescheduling.`,
      ));
    } catch (error) {
      setScheduleExceptionDraftError(catalogErrorText(error instanceof Error ? error.message : 'catalog_unavailable'));
    } finally {
      setScheduleExceptionDraftBusy(false);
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
          search_waitlist_entries: async (parameters: Record<string, unknown>) => searchWaitlistEntries(parameters),
          prepare_waitlist_draft: async (parameters: Record<string, unknown>) => prepareWaitlistDraft(parameters),
          summarize_feedback_dashboard: async (parameters: Record<string, unknown>) => summarizeFeedbackDashboard(parameters),
          summarize_reception_dashboard: async (parameters: Record<string, unknown>) => summarizeReceptionDashboard(parameters),
          summarize_admin_finance: async (parameters: Record<string, unknown>) => summarizeAdminFinance(parameters),
          summarize_admin_kpis: async (parameters: Record<string, unknown>) => summarizeAdminKpis(parameters),
          search_staff_appointments: async (parameters: Record<string, unknown>) => searchStaffAppointments(parameters),
          search_appointment_slots: async (parameters: Record<string, unknown>) => searchAppointmentSlots(parameters),
          prepare_appointment_draft: async (parameters: Record<string, unknown>) => prepareAppointmentDraft(parameters),
          search_admin_doctors: async (parameters: Record<string, unknown>) => searchAdminDoctors(parameters),
          prepare_doctor_draft: async (parameters: Record<string, unknown>) => prepareDoctorDraft(parameters),
          search_admin_services: async (parameters: Record<string, unknown>) => searchAdminServices(parameters),
          prepare_service_draft: async (parameters: Record<string, unknown>) => prepareServiceDraft(parameters),
          search_doctor_service_eligibility: async (parameters: Record<string, unknown>) => searchDoctorServiceEligibility(parameters),
          prepare_doctor_service_draft: async (parameters: Record<string, unknown>) => prepareEligibilityDraft(parameters),
          search_admin_weekly_hours: async (parameters: Record<string, unknown>) => searchAdminWeeklyHours(parameters),
          prepare_weekly_hours_draft: async (parameters: Record<string, unknown>) => prepareWeeklyHoursDraft(parameters),
          search_admin_schedule_exceptions: async (parameters: Record<string, unknown>) => searchAdminScheduleExceptions(parameters),
          prepare_schedule_exception_draft: async (parameters: Record<string, unknown>) => prepareScheduleExceptionDraft(parameters),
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
            {messages.length === 0 && <p className="text-sm text-neutral-500">{copy('يمكنك البحث عن سجل مريض أو طلبات قائمة الانتظار، وتجهيز مسودة تغيير، ومراجعة ملخص الملاحظات أو لوحة الاستقبال. يمكن لمدير العيادة أيضًا تجهيز مسودات الأطباء والخدمات وأسعار الأهلية. لا يُحفظ أي تغيير قبل تأكيدك من داخل الصفحة.', 'Search patient records or waitlist requests, prepare a change draft, and review feedback or reception summaries. Administrators can also prepare doctor, service, eligibility price, and schedule drafts. Changes are not saved until you confirm them here.')}</p>}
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
          {dashboardSummary && <p role="status" className="rounded-lg bg-neutral-50 px-3 py-2 text-sm text-neutral-700">{dashboardSummary}</p>}
          {waitlistMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><ListChecks className="h-4 w-4" />{copy('طلبات قائمة الانتظار — اختر طلبًا لتحديث حالته', 'Waitlist requests — select one to update its status')}</h4>
              <ul className="space-y-2">
                {waitlistMatches.map((entry) => <li key={entry.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectWaitlistEntry(entry)} aria-pressed={selectedWaitlist?.id === entry.id}>
                    <strong>{entry.patient_name}</strong><span className="ms-2 text-xs text-neutral-500">{entry.patient_code} · {copy('الحالة', 'status')}: {entry.status}</span>
                    <p className="text-neutral-600">{entry.doctor_name_en ?? entry.doctor_slug} · {entry.service_names_en.join(', ') || entry.services.join(', ')}</p>
                    <p className="text-xs text-neutral-500">{copy('الهاتف', 'Phone')}: {entry.phone}</p>
                    {selectedWaitlist?.id === entry.id && <span className="text-xs font-medium text-primary-700">{copy('الطلب المحدد', 'Selected request')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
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
          {selectedWaitlist && !waitlistDraft && <p className="text-xs text-neutral-600" role="status">{copy('الطلب المحدد للتحديث', 'Selected for update')}: <strong>{selectedWaitlist.patient_name}</strong> · {selectedWaitlist.status}</p>}
          {waitlistDraftStatus && <p role="status" className="text-sm text-emerald-700">{waitlistDraftStatus}</p>}
          {waitlistDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{waitlistDraftError}</p>}
          {waitlistDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة قائمة الانتظار', 'Waitlist draft')} data-testid="staff-copilot-waitlist-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{waitlistDraft.action === 'create'
                    ? copy('مسودة إضافة طلب لقائمة الانتظار', 'New waitlist request draft')
                    : copy('مسودة تحديث حالة قائمة الانتظار', 'Waitlist status update draft')}</h4>
                  {waitlistDraft.patientCode && <p className="text-xs text-neutral-600">{copy('رقم المريض', 'Patient ID')}: <code>{waitlistDraft.patientCode}</code></p>}
                  {waitlistDraft.requestId && <p className="text-xs text-neutral-600">{copy('الطلب', 'Request')}: <code className="break-all">{waitlistDraft.requestId}</code></p>}
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. راجع التفاصيل وأكد الحفظ.', 'Nothing has been saved yet. Review the details and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardWaitlistDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              {waitlistDraft.action === 'create' ? (
                <div className="space-y-3">
                  <p className="text-sm text-neutral-700">{copy('الطبيب', 'Doctor')}: <strong>{waitlistDraft.doctor}</strong></p>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-neutral-600">{copy('الخدمات', 'Services')}:</span>
                    {waitlistDraft.services.map((slug) => (
                      <span key={slug} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-1 text-xs text-neutral-700 shadow-sm">
                        {slug}
                        <button type="button" className="text-neutral-400 hover:text-neutral-700" aria-label={`${copy('إزالة', 'Remove')} ${slug}`}
                          onClick={() => setWaitlistDraft((current) => current ? { ...current, services: current.services.filter((item) => item !== slug) } : current)}>×</button>
                      </span>
                    ))}
                  </div>
                  <div className="grid sm:grid-cols-3 gap-3">
                    <label className="text-xs text-neutral-600">{copy('من تاريخ', 'Preferred from')}<input className="input-field mt-1" type="date" value={waitlistDraft.dateStart} onChange={(event) => setWaitlistDraft((current) => current ? { ...current, dateStart: event.target.value } : current)} /></label>
                    <label className="text-xs text-neutral-600">{copy('إلى تاريخ', 'Preferred until')}<input className="input-field mt-1" type="date" value={waitlistDraft.dateEnd} onChange={(event) => setWaitlistDraft((current) => current ? { ...current, dateEnd: event.target.value } : current)} /></label>
                    <label className="text-xs text-neutral-600">{copy('وقت مفضل', 'Preferred time')}
                      <select className="input-field mt-1" value={waitlistDraft.timeOfDay} onChange={(event) => setWaitlistDraft((current) => current ? { ...current, timeOfDay: event.target.value as WaitlistDraft['timeOfDay'] } : current)}>
                        <option value="any">{copy('أي وقت', 'Any time')}</option>
                        <option value="morning">{copy('صباحًا', 'Morning')}</option>
                        <option value="afternoon">{copy('بعد الظهر', 'Afternoon')}</option>
                        <option value="evening">{copy('مساءً', 'Evening')}</option>
                      </select>
                    </label>
                  </div>
                  <label className="block text-xs text-neutral-600">{copy('ملاحظات (اختياري)', 'Notes (optional)')}<textarea className="input-field mt-1" maxLength={1000} rows={2} value={waitlistDraft.notes} onChange={(event) => setWaitlistDraft((current) => current ? { ...current, notes: event.target.value } : current)} /></label>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-sm text-neutral-700">{copy('الحالة المقترحة', 'Proposed status')}: <strong>{waitlistDraft.status}</strong></p>
                  {waitlistDraft.status === 'offered' && (
                    <label className="block text-xs text-neutral-600">{copy('الموعد المعروض (ISO)', 'Offered slot (ISO timestamp)')}
                      <input className="input-field mt-1" type="text" value={waitlistDraft.offeredSlot} placeholder="2026-12-01T09:00:00Z" onChange={(event) => setWaitlistDraft((current) => current ? { ...current, offeredSlot: event.target.value } : current)} />
                    </label>
                  )}
                  {waitlistDraft.status === 'withdrawn' && <p className="text-xs text-neutral-600">{copy('سيُسجل الطلب كمسحوب بعد تأكيدك.', 'The request will be marked withdrawn after your confirmation.')}</p>}
                </div>
              )}
              {waitlistDraft.action === 'create' && waitlistDraft.services.length === 0 && (
                <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">{copy('اختر خدمة واحدة على الأقل قبل التأكيد.', 'Keep at least one service before confirming.')}</p>
              )}
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmWaitlistDraft()}
                disabled={waitlistDraftBusy
                  || (waitlistDraft.action === 'create' && (waitlistDraft.services.length === 0 || waitlistDraft.doctor.trim().length < 2))
                  || (waitlistDraft.action === 'update' && waitlistDraft.status === 'offered' && !waitlistDraft.offeredSlot.trim())}>
                {waitlistDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {waitlistDraft.action === 'create' ? copy('تأكيد إضافة الطلب', 'Confirm adding to waitlist') : copy('تأكيد تحديث الحالة', 'Confirm status update')}
                </button>
              </section>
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
          {doctorMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-doctor-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><Stethoscope className="h-4 w-4" />{copy('ملفات الأطباء — اختر طبيبًا لتحديثه', 'Doctor profiles — select one to update')}</h4>
              <ul className="space-y-2">
                {doctorMatches.map((doctor) => <li key={doctor.slug} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectDoctor(doctor)} aria-pressed={selectedDoctor?.slug === doctor.slug}>
                    <strong>{doctor.name_en}</strong><span className="ms-2 text-xs text-neutral-500">{doctor.slug} · {doctor.is_active ? copy('مُتاح', 'active') : copy('موقوف', 'inactive')}</span>
                    <p className="text-neutral-600">{doctor.specialty_en || doctor.specialty_ar}</p>
                    {selectedDoctor?.slug === doctor.slug && <span className="text-xs font-medium text-primary-700">{copy('الطبيب المحدد', 'Selected doctor')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
          )}
          {doctorDraftStatus && <p role="status" className="text-sm text-emerald-700">{doctorDraftStatus}</p>}
          {doctorDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{doctorDraftError}</p>}
          {doctorDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة ملف الطبيب', 'Doctor profile draft')} data-testid="staff-copilot-doctor-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{doctorDraft.action === 'create' ? copy('مسودة إضافة طبيب', 'New doctor draft') : copy('مسودة تعديل ملف الطبيب', 'Doctor profile update draft')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. راجع الحقول وأكد الحفظ.', 'Nothing has been saved yet. Review the fields and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardDoctorDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                {doctorDraft.action === 'create'
                  ? <label className="text-xs text-neutral-600">{copy('المعرّف (بالإنجليزية، شرطات فقط)', 'Slug (English, dashes)')}<input className="input-field mt-1" value={doctorDraft.slugText} maxLength={120} onChange={(event) => setDoctorDraft((current) => current ? { ...current, slugText: event.target.value } : current)} /></label>
                  : <p className="text-xs text-neutral-600 self-end">{copy('الطبيب', 'Doctor')}: <strong>{doctorDraft.slug}</strong></p>}
                <label className="flex items-center gap-2 text-xs text-neutral-600 self-end">
                  <input type="checkbox" checked={doctorDraft.isActive} onChange={(event) => setDoctorDraft((current) => current ? { ...current, isActive: event.target.checked } : current)} />
                  {copy('مُتاح للحجز', 'Active for booking')}
                </label>
                <label className="text-xs text-neutral-600">{copy('الاسم بالعربية', 'Arabic name')}<input className="input-field mt-1" value={doctorDraft.nameAr} maxLength={200} onChange={(event) => setDoctorDraft((current) => current ? { ...current, nameAr: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('الاسم بالإنجليزية', 'English name')}<input className="input-field mt-1" value={doctorDraft.nameEn} maxLength={200} onChange={(event) => setDoctorDraft((current) => current ? { ...current, nameEn: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('التخصص بالعربية', 'Arabic specialty')}<input className="input-field mt-1" value={doctorDraft.specialtyAr} maxLength={500} onChange={(event) => setDoctorDraft((current) => current ? { ...current, specialtyAr: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('التخصص بالإنجليزية', 'English specialty')}<input className="input-field mt-1" value={doctorDraft.specialtyEn} maxLength={500} onChange={(event) => setDoctorDraft((current) => current ? { ...current, specialtyEn: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('سنوات الخبرة (اتركه فارغًا = غير محدد)', 'Years of experience (blank = unset)')}<input className="input-field mt-1" type="number" min={0} max={80} value={doctorDraft.yearsText} onChange={(event) => setDoctorDraft((current) => current ? { ...current, yearsText: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('رابط الصورة (اختياري)', 'Image URL (optional)')}<input className="input-field mt-1" value={doctorDraft.imageUrl} maxLength={500} onChange={(event) => setDoctorDraft((current) => current ? { ...current, imageUrl: event.target.value } : current)} /></label>
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                <label className="text-xs text-neutral-600">{copy('نبذة بالعربية', 'Arabic bio')}<textarea className="input-field mt-1" rows={2} maxLength={1000} value={doctorDraft.bioAr} onChange={(event) => setDoctorDraft((current) => current ? { ...current, bioAr: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('نبذة بالإنجليزية', 'English bio')}<textarea className="input-field mt-1" rows={2} maxLength={1000} value={doctorDraft.bioEn} onChange={(event) => setDoctorDraft((current) => current ? { ...current, bioEn: event.target.value } : current)} /></label>
              </div>
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmDoctorDraft()} disabled={doctorDraftBusy || doctorDraft.nameAr.trim().length === 0 || doctorDraft.nameEn.trim().length === 0 || (doctorDraft.action === 'create' && !CATALOG_SLUG_PATTERN.test(doctorDraft.slugText.trim()))}>
                {doctorDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {doctorDraft.action === 'create' ? copy('تأكيد إضافة الطبيب', 'Confirm doctor creation') : copy('تأكيد تحديث ملف الطبيب', 'Confirm doctor update')}
              </button>
            </section>
          )}
          {serviceMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-service-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><Tag className="h-4 w-4" />{copy('الخدمات — اختر خدمة لتحديثها', 'Services — select one to update')}</h4>
              <ul className="space-y-2">
                {serviceMatches.map((service) => <li key={service.slug} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectService(service)} aria-pressed={selectedService?.slug === service.slug}>
                    <strong>{service.name_en}</strong><span className="ms-2 text-xs text-neutral-500">{service.slug} · {service.is_active ? copy('مُتاحة', 'active') : copy('موقوفة', 'inactive')}</span>
                    <p className="text-neutral-600">{copy('المدة', 'Duration')}: {service.duration_minutes === null ? copy('غير محددة', 'Not set') : `${service.duration_minutes} ${copy('دقيقة', 'min')}`} · {copy('الفاصل', 'Buffer')}: {service.buffer_minutes === null ? copy('غير محدد', 'Not set') : `${service.buffer_minutes} ${copy('دقيقة', 'min')}`} · {copy('السعر', 'Price')}: {service.price_egp === null ? copy('غير محدد', 'Not set') : `${service.price_egp} EGP`}</p>
                    {selectedService?.slug === service.slug && <span className="text-xs font-medium text-primary-700">{copy('الخدمة المحددة', 'Selected service')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
          )}
          {serviceDraftStatus && <p role="status" className="text-sm text-emerald-700">{serviceDraftStatus}</p>}
          {serviceDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{serviceDraftError}</p>}
          {serviceDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة الخدمة', 'Service draft')} data-testid="staff-copilot-service-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{serviceDraft.action === 'create' ? copy('مسودة إضافة خدمة', 'New service draft') : copy('مسودة تعديل الخدمة', 'Service update draft')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. الفراغ يعني قيمة غير محددة، والصفر قيمة مضبوطة (مثل سعر مجاني).', 'Nothing has been saved yet. Blank means unset; zero is a configured value (such as a free price).')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardServiceDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                {serviceDraft.action === 'create'
                  ? <label className="text-xs text-neutral-600">{copy('المعرّف (بالإنجليزية، شرطات فقط)', 'Slug (English, dashes)')}<input className="input-field mt-1" value={serviceDraft.slugText} maxLength={120} onChange={(event) => setServiceDraft((current) => current ? { ...current, slugText: event.target.value } : current)} /></label>
                  : <p className="text-xs text-neutral-600 self-end">{copy('الخدمة', 'Service')}: <strong>{serviceDraft.slug}</strong></p>}
                <label className="flex items-center gap-2 text-xs text-neutral-600 self-end">
                  <input type="checkbox" checked={serviceDraft.isActive} onChange={(event) => setServiceDraft((current) => current ? { ...current, isActive: event.target.checked } : current)} />
                  {copy('مُتاحة للحجز', 'Active for booking')}
                </label>
                <label className="text-xs text-neutral-600">{copy('الاسم بالعربية', 'Arabic name')}<input className="input-field mt-1" value={serviceDraft.nameAr} maxLength={200} onChange={(event) => setServiceDraft((current) => current ? { ...current, nameAr: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('الاسم بالإنجليزية', 'English name')}<input className="input-field mt-1" value={serviceDraft.nameEn} maxLength={200} onChange={(event) => setServiceDraft((current) => current ? { ...current, nameEn: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('المدة بالدقائق (فراغ = غير قابلة للحجز)', 'Duration in minutes (blank = unbookable)')}<input className="input-field mt-1" type="number" min={1} max={1440} value={serviceDraft.durationText} onChange={(event) => setServiceDraft((current) => current ? { ...current, durationText: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('الفاصل بالدقائق (0 = بلا فاصل)', 'Buffer in minutes (0 = no buffer)')}<input className="input-field mt-1" type="number" min={0} max={1440} value={serviceDraft.bufferText} onChange={(event) => setServiceDraft((current) => current ? { ...current, bufferText: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('السعر بالجنيه (فراغ = غير مسعّر، 0 = مجاني)', 'Price in EGP (blank = unpriced, 0 = free)')}<input className="input-field mt-1" type="number" min={0} step="any" value={serviceDraft.priceText} onChange={(event) => setServiceDraft((current) => current ? { ...current, priceText: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('مستوى الألم', 'Pain level')}
                  <select className="input-field mt-1" value={serviceDraft.painLevel} onChange={(event) => setServiceDraft((current) => current ? { ...current, painLevel: event.target.value } : current)}>
                    <option value="">{copy('غير محدد', 'Not set')}</option>
                    <option value="painless">{copy('بدون ألم', 'Painless')}</option>
                    <option value="mild">{copy('خفيف', 'Mild')}</option>
                    <option value="moderate">{copy('متوسط', 'Moderate')}</option>
                  </select>
                </label>
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                <label className="text-xs text-neutral-600">{copy('الوصف بالعربية', 'Arabic description')}<textarea className="input-field mt-1" rows={2} maxLength={2000} value={serviceDraft.descriptionAr} onChange={(event) => setServiceDraft((current) => current ? { ...current, descriptionAr: event.target.value } : current)} /></label>
                <label className="text-xs text-neutral-600">{copy('الوصف بالإنجليزية', 'English description')}<textarea className="input-field mt-1" rows={2} maxLength={2000} value={serviceDraft.descriptionEn} onChange={(event) => setServiceDraft((current) => current ? { ...current, descriptionEn: event.target.value } : current)} /></label>
              </div>
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmServiceDraft()} disabled={serviceDraftBusy || serviceDraft.nameAr.trim().length === 0 || serviceDraft.nameEn.trim().length === 0 || (serviceDraft.action === 'create' && !CATALOG_SLUG_PATTERN.test(serviceDraft.slugText.trim()))}>
                {serviceDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {serviceDraft.action === 'create' ? copy('تأكيد إضافة الخدمة', 'Confirm service creation') : copy('تأكيد تحديث الخدمة', 'Confirm service update')}
              </button>
            </section>
          )}
          {eligibilityMatches.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-eligibility-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><ListChecks className="h-4 w-4" />{copy('أهلية الطبيب للخدمات — اختر زوجًا لتحديث سعره', 'Doctor-service eligibility — select a pair to update its price')}</h4>
              <ul className="space-y-2">
                {eligibilityMatches.map((entry) => <li key={entry.eligibility.service_slug} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                  <button type="button" className="w-full text-start" onClick={() => selectEligibility(entry)} aria-pressed={selectedEligibility?.eligibility.service_slug === entry.eligibility.service_slug && selectedEligibility?.doctorSlug === entry.doctorSlug}>
                    <strong>{entry.eligibility.service_name_en ?? entry.eligibility.service_slug}</strong><span className="ms-2 text-xs text-neutral-500">{entry.eligibility.service_slug} · {entry.doctorSlug}</span>
                    <p className="text-neutral-600">
                      {copy('السعر الفعلي', 'Effective price')}: {entry.eligibility.price_egp === null
                        ? copy('غير محدد', 'Not set')
                        : `${entry.eligibility.price_egp} EGP`}
                      {' · '}
                      {entry.eligibility.price_source === 'override'
                        ? copy('سعر مخصص لهذا الطبيب', 'per-doctor override')
                        : entry.eligibility.price_source === 'inherited'
                          ? copy('موروث من سعر الخدمة', 'inherited from the service price')
                          : copy('لا يوجد سعر مضبوط', 'no price configured')}
                    </p>
                    {selectedEligibility?.eligibility.service_slug === entry.eligibility.service_slug && selectedEligibility?.doctorSlug === entry.doctorSlug && <span className="text-xs font-medium text-primary-700">{copy('الزوج المحدد', 'Selected pair')}</span>}
                  </button>
                </li>)}
              </ul>
            </div>
          )}
          {eligibilityDraftStatus && <p role="status" className="text-sm text-emerald-700">{eligibilityDraftStatus}</p>}
          {eligibilityDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{eligibilityDraftError}</p>}
          {eligibilityDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة أهلية الطبيب', 'Doctor-service eligibility draft')} data-testid="staff-copilot-eligibility-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{eligibilityDraft.action === 'create' ? copy('مسودة إتاحة خدمة لطبيب', 'New eligibility draft') : copy('مسودة تحديث سعر الأهلية', 'Eligibility price update draft')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. راجع القيم وأكد الحفظ.', 'Nothing has been saved yet. Review the values and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardEligibilityDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <p className="text-sm text-neutral-700">{copy('الطبيب', 'Doctor')}: <strong>{eligibilityDraft.doctorSlug}</strong> · {copy('الخدمة', 'Service')}: <strong>{eligibilityDraft.serviceSlug}</strong></p>
              {eligibilityDraft.action === 'update' && (
                <p className="text-xs text-neutral-600">
                  {copy('سعر الخدمة', 'Service price')}: {eligibilityDraft.servicePriceEgp === null ? copy('غير محدد', 'Not set') : `${eligibilityDraft.servicePriceEgp} EGP`}
                  {' · '}
                  {copy('السعر المخصص الحالي', 'Current override')}: {eligibilityDraft.currentOverride === null ? copy('لا يوجد (موروث)', 'None (inherited)') : `${eligibilityDraft.currentOverride} EGP`}
                </p>
              )}
              <label className="block text-xs text-neutral-600">
                {copy('السعر المخصص بالجنيه (فراغ = وراثة سعر الخدمة، 0 = مجاني)', 'Override price in EGP (blank = inherit the service price, 0 = free)')}
                <input className="input-field mt-1 max-w-xs" type="number" min={0} step="any" value={eligibilityDraft.priceText} onChange={(event) => setEligibilityDraft((current) => current ? { ...current, priceText: event.target.value } : current)} />
              </label>
              <p className="text-xs text-neutral-600">
                {copy('السعر الفعلي بعد الحفظ', 'Effective price after saving')}: {eligibilityDraft.priceText.trim() === ''
                  ? (eligibilityDraft.servicePriceEgp === null ? copy('غير محدد', 'Not set') : `${eligibilityDraft.servicePriceEgp} EGP (${copy('موروث', 'inherited')})`)
                  : `${eligibilityDraft.priceText.trim()} EGP (${copy('مخصص', 'override')})`}
              </p>
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmEligibilityDraft()} disabled={eligibilityDraftBusy}>
                {eligibilityDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {eligibilityDraft.action === 'create' ? copy('تأكيد إتاحة الخدمة', 'Confirm eligibility') : copy('تأكيد تحديث السعر', 'Confirm price update')}
              </button>
            </section>
          )}
          {weeklyHoursSelection && weeklyHoursSelection.weeklyHours.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-weekly-hours-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><CalendarClock className="h-4 w-4" />{copy('ساعات العمل الأسبوعية', 'Recurring weekly hours')} — <span className="text-xs text-neutral-500">{weeklyHoursSelection.doctorSlug}</span></h4>
              <ul className="space-y-2">
                {weeklyHoursSelection.weeklyHours.map((row) => {
                  const weekdayNames = SCHEDULE_WEEKDAY_NAMES[row.weekday] ?? ['', ''];
                  return (
                    <li key={row.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                      <strong>{copy(weekdayNames[0], weekdayNames[1])}</strong>
                      <span className="ms-2 text-neutral-600">{row.starts_at_local} – {row.ends_at_local}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {weeklyHoursDraftStatus && <p role="status" className="text-sm text-emerald-700">{weeklyHoursDraftStatus}</p>}
          {weeklyHoursDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{weeklyHoursDraftError}</p>}
          {weeklyHoursDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة الساعات الأسبوعية', 'Weekly-hours draft')} data-testid="staff-copilot-weekly-hours-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{weeklyHoursDraft.action === 'create' ? copy('مسودة إضافة فترة عمل', 'New recurring window draft') : copy('مسودة حذف فترة عمل', 'Remove recurring window draft')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. راجع اليوم والأوقات وأكد الحفظ.', 'Nothing has been saved yet. Review the day and times and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardWeeklyHoursDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <p className="text-sm text-neutral-700">{copy('الطبيب', 'Doctor')}: <strong>{weeklyHoursDraft.doctorNameEn ?? weeklyHoursDraft.doctorSlug}</strong><span className="ms-2 text-xs text-neutral-500">{weeklyHoursDraft.doctorSlug}</span></p>
              {weeklyHoursDraft.action === 'create' ? (
                <div className="grid sm:grid-cols-3 gap-3">
                  <label className="text-xs text-neutral-600">{copy('اليوم', 'Weekday')}
                    <select className="input-field mt-1" value={weeklyHoursDraft.weekday} onChange={(event) => setWeeklyHoursDraft((current) => current ? { ...current, weekday: Number(event.target.value) } : current)}>
                      {SCHEDULE_WEEKDAY_NAMES.map(([nameAr, nameEn], index) => (
                        <option key={index} value={index}>{copy(nameAr, nameEn)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs text-neutral-600">{copy('من (وقت محلي)', 'Starts (local time)')}<input className="input-field mt-1" type="time" value={weeklyHoursDraft.startsText} onChange={(event) => setWeeklyHoursDraft((current) => current ? { ...current, startsText: event.target.value } : current)} /></label>
                  <label className="text-xs text-neutral-600">{copy('إلى (وقت محلي)', 'Ends (local time)')}<input className="input-field mt-1" type="time" value={weeklyHoursDraft.endsText} onChange={(event) => setWeeklyHoursDraft((current) => current ? { ...current, endsText: event.target.value } : current)} /></label>
                </div>
              ) : (
                weeklyHoursDraft.removed && (
                  <p className="text-sm text-neutral-700">
                    {copy('الفترة التي ستُحذف', 'Window to remove')}:
                    {' '}<strong>{copy(SCHEDULE_WEEKDAY_NAMES[weeklyHoursDraft.removed.weekday]?.[0] ?? '', SCHEDULE_WEEKDAY_NAMES[weeklyHoursDraft.removed.weekday]?.[1] ?? '')}</strong>
                    {' '}{weeklyHoursDraft.removed.starts_at_local} – {weeklyHoursDraft.removed.ends_at_local}
                  </p>
                )
              )}
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmWeeklyHoursDraft()} disabled={weeklyHoursDraftBusy}>
                {weeklyHoursDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {weeklyHoursDraft.action === 'create' ? copy('تأكيد إضافة الفترة', 'Confirm window') : copy('تأكيد حذف الفترة', 'Confirm window removal')}
              </button>
            </section>
          )}
          {scheduleExceptionSelection && scheduleExceptionSelection.exceptions.length > 0 && (
            <div className="rounded-xl border border-neutral-200 p-3" data-testid="staff-copilot-schedule-exception-matches">
              <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-neutral-800"><CalendarX className="h-4 w-4" />{copy('استثناءات الجدولة', 'Schedule exceptions')} — <span className="text-xs text-neutral-500">{scheduleExceptionSelection.doctorSlug}</span></h4>
              <ul className="space-y-2">
                {scheduleExceptionSelection.exceptions.map((row) => (
                  <li key={row.id} className="rounded-lg bg-neutral-50 px-3 py-2 text-sm">
                    <strong>{row.exception_date}</strong>
                    <span className="ms-2 text-xs text-neutral-500">{row.kind === 'closed' ? copy('إغلاق كامل اليوم', 'Full-day closure') : copy('ساعات معدلة', 'Adjusted hours')}</span>
                    <p className="text-neutral-600">
                      {row.kind === 'hours' ? `${row.starts_at_local} – ${row.ends_at_local} · ` : ''}
                      {row.reason_en || row.reason_ar || copy('بدون سبب مدوّن', 'No recorded reason')}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {scheduleExceptionDraftStatus && <p role="status" className="text-sm text-emerald-700">{scheduleExceptionDraftStatus}</p>}
          {scheduleExceptionDraftError && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{scheduleExceptionDraftError}</p>}
          {scheduleExceptionDraft && (
            <section className="rounded-xl border border-primary-200 bg-primary-50/40 p-4 space-y-3" aria-label={copy('مسودة استثناء الجدولة', 'Schedule-exception draft')} data-testid="staff-copilot-schedule-exception-draft">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="font-semibold text-sm">{scheduleExceptionDraft.action === 'set'
                    ? (scheduleExceptionDraft.replaced ? copy('مسودة تعديل استثناء', 'Exception update draft') : copy('مسودة إضافة استثناء', 'New exception draft'))
                    : copy('مسودة حذف استثناء', 'Exception removal draft')}</h4>
                  <p className="text-xs text-neutral-600">{copy('لم يُحفظ أي تغيير بعد. راجع التاريخ والأوقات والسبب وأكد الحفظ.', 'Nothing has been saved yet. Review the date, times, and reason and confirm to save.')}</p>
                </div>
                <button type="button" className="btn-outline py-1.5 px-2 text-xs" onClick={discardScheduleExceptionDraft}>{copy('تجاهل المسودة', 'Discard draft')}</button>
              </div>
              <p className="text-sm text-neutral-700">{copy('الطبيب', 'Doctor')}: <strong>{scheduleExceptionDraft.doctorNameEn ?? scheduleExceptionDraft.doctorSlug}</strong><span className="ms-2 text-xs text-neutral-500">{scheduleExceptionDraft.doctorSlug}</span></p>
              {scheduleExceptionDraft.action === 'delete' ? (
                <p className="text-sm text-neutral-700">
                  {copy('الاستثناء الذي سيُحذف', 'Exception to remove')}: <strong>{scheduleExceptionDraft.exceptionDateText}</strong>
                  {scheduleExceptionDraft.replaced && (
                    <span className="ms-2 text-xs text-neutral-500">
                      {scheduleExceptionDraft.replaced.kind === 'closed' ? copy('إغلاق كامل اليوم', 'Full-day closure') : `${scheduleExceptionDraft.replaced.starts_at_local} – ${scheduleExceptionDraft.replaced.ends_at_local}`}
                    </span>
                  )}
                </p>
              ) : (
                <>
                  {scheduleExceptionDraft.replaced && (
                    <p className="text-xs text-neutral-600">
                      {copy('استثناء موجود بنفس التاريخ سيُستبدل', 'An existing exception on this date will be replaced')}: {scheduleExceptionDraft.replaced.kind === 'closed'
                        ? copy('إغلاق كامل اليوم', 'Full-day closure')
                        : `${scheduleExceptionDraft.replaced.starts_at_local} – ${scheduleExceptionDraft.replaced.ends_at_local}`}
                    </p>
                  )}
                  <div className="grid sm:grid-cols-2 gap-3">
                    <label className="text-xs text-neutral-600">{copy('التاريخ', 'Date')}<input className="input-field mt-1" type="date" value={scheduleExceptionDraft.exceptionDateText} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, exceptionDateText: event.target.value } : current)} /></label>
                    <label className="text-xs text-neutral-600">{copy('النوع', 'Kind')}
                      <select className="input-field mt-1" value={scheduleExceptionDraft.kind} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, kind: event.target.value as 'closed' | 'hours' } : current)}>
                        <option value="closed">{copy('إغلاق كامل اليوم (عطلة/مرض)', 'Full-day closure (leave/sick)')}</option>
                        <option value="hours">{copy('ساعات معدلة', 'Adjusted hours')}</option>
                      </select>
                    </label>
                    {scheduleExceptionDraft.kind === 'hours' && (
                      <>
                        <label className="text-xs text-neutral-600">{copy('من (وقت محلي)', 'Starts (local time)')}<input className="input-field mt-1" type="time" value={scheduleExceptionDraft.startsText} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, startsText: event.target.value } : current)} /></label>
                        <label className="text-xs text-neutral-600">{copy('إلى (وقت محلي)', 'Ends (local time)')}<input className="input-field mt-1" type="time" value={scheduleExceptionDraft.endsText} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, endsText: event.target.value } : current)} /></label>
                      </>
                    )}
                  </div>
                  <div className="grid sm:grid-cols-2 gap-3">
                    <label className="text-xs text-neutral-600">{copy('السبب بالعربية (حتى 500 حرف)', 'Arabic reason (up to 500 chars)')}<input className="input-field mt-1" maxLength={500} value={scheduleExceptionDraft.reasonAr} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, reasonAr: event.target.value } : current)} /></label>
                    <label className="text-xs text-neutral-600">{copy('السبب بالإنجليزية (حتى 500 حرف)', 'English reason (up to 500 chars)')}<input className="input-field mt-1" maxLength={500} value={scheduleExceptionDraft.reasonEn} disabled={Boolean(scheduleExceptionImpactDraft) || scheduleExceptionDraftBusy} onChange={(event) => setScheduleExceptionDraft((current) => current ? { ...current, reasonEn: event.target.value } : current)} /></label>
                  </div>
                </>
              )}
              {(!scheduleExceptionImpactDraft || scheduleExceptionDraft.action === 'delete') && (
                <button type="button" className="btn-primary text-sm" onClick={() => void confirmScheduleExceptionDraft()} disabled={scheduleExceptionDraftBusy}>
                  {scheduleExceptionDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                  {scheduleExceptionDraft.action === 'set' ? copy('معاينة الحجوزات المتأثرة', 'Preview affected appointments') : copy('تأكيد حذف الاستثناء', 'Confirm exception removal')}
                </button>
              )}
            </section>
          )}
          {scheduleExceptionImpactDraft && (
            <section className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3" data-testid="staff-copilot-schedule-exception-impact">
              <h4 className="font-semibold text-sm">{copy('معاينة أثر الاستثناء', 'Schedule impact preview')} · {scheduleExceptionImpactDraft.exceptionDate}</h4>
              <p className="text-xs">{copy(`الحجوزات المتأثرة: ${scheduleExceptionImpactDraft.affected.length}. لن يُنقل أي حجز تلقائيًا.`, `Affected appointments: ${scheduleExceptionImpactDraft.affected.length}. No appointment will be moved automatically.`)}</p>
              {scheduleExceptionImpactDraft.affected.length > 0 ? (
                <ul className="space-y-2 max-h-56 overflow-y-auto">
                  {scheduleExceptionImpactDraft.affected.map((item) => (
                    <li key={item.id} className="rounded-lg bg-white border border-amber-200 p-2 text-xs">
                      <strong>{item.booking_reference || item.id.slice(0, 8)} · {item.full_name}</strong>
                      <p>{formatAppointmentStart(item.starts_at, language)} · {item.services.map((service) => service.service).join(', ')}</p>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs">{copy('لا توجد حجوزات نشطة متأثرة.', 'No active appointments are affected.')}</p>}
              <button type="button" className="btn-primary text-sm" onClick={() => void confirmScheduleExceptionImpact()} disabled={scheduleExceptionDraftBusy}>
                {scheduleExceptionDraftBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {copy('تأكيد الاستثناء بعد المعاينة', 'Confirm exception after review')}
              </button>
              <p className="text-[11px] text-neutral-600">{copy('تنتهي المعاينة خلال 15 دقيقة؛ ستحتاج لمراجعة قائمة جديدة إذا تغيّرت البيانات.', 'Preview expires in 15 minutes; changed data requires review of a refreshed list.')}</p>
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
