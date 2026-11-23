// Client-side bindings for the online booking backend (issue #1).
//
// All booking behavior is server-authoritative through Supabase RPCs; the
// browser never supplies a booking status and can never read appointment
// rows directly. This module only marshals calls and shapes.

import { supabase } from './supabase';
import { bilingual } from './language-context';
import { validatePatientContact, STAFF_ROSTER_PAGE_SIZE } from './patientRecords';
import type { PatientRecord } from './patientRecords';

export { appointmentMatchesContactQuery, categorizeAppointments, emailsMatch, isAmbiguousMatch, normalizePhone, phonesMatch, validatePatientContact } from './patientRecords';
export type { PatientCandidateReview, PatientRecord } from './patientRecords';
export { clampRosterPage, isPatientIdCandidate, normalizeReadableIdQuery, rosterTotalPages, STAFF_ROSTER_PAGE_SIZE } from './patientRecords';

export type SlotDay = {
  ok: boolean;
  code: string | null;
  slots: { start: string; label: string }[];
};

export type BookResult = {
  ok: boolean;
  code: string | null;
  id?: string;
  /** Readable booking reference (issue #26), e.g. "7KQ2XH3M". */
  booking_reference?: string;
  /** Confirmed visit total in EGP (issue #85). Present on success. */
  total_price_egp?: number | null;
  status?: 'confirmed' | 'pending';
  deposit_payment_state?: string;
  deposit_amount_egp?: number | null;
  deposit_due_at?: string | null;
  payment_method_name?: string | null;
  payment_method_account?: string | null;
  payment_instructions_ar?: string | null;
  payment_instructions_en?: string | null;
  total_deposit_egp?: number | null;
  deposit_configured?: boolean;
  payment_method_configured?: boolean;
  /** Fresh server quote items on price_changed refusal (issue #85). */
  items?: PriceQuoteItem[];
};

export type Catalog = {
  doctors: { slug: string; name_ar: string; name_en: string; specialty_ar: string; specialty_en: string }[];
  services: {
    slug: string;
    name_ar: string;
    name_en: string;
    duration_minutes: number | null;
    buffer_minutes: number | null;
    /** Effective EGP price for this doctor/service (issue #85). Present after fetchBookingPriceQuote(). */
    price_egp?: number | null;
    /** Deposit percentage configured for the service (issue #218); null means unset. */
    deposit_percentage?: number | null;
  }[];
  eligibility: { doctors: string[]; services_by_doctor: Record<string, string[]> };
};

export type CatalogEntry = Catalog['services'][number];

/** One line item from the server-side price quote (issue #85). */
export type PriceQuoteItem = {
  service: string;
  position: number;
  duration_minutes: number;
  buffer_minutes: number;
  /** EGP effective price. null = unset (not bookable self-service). */
  price_egp: number | null;
  deposit_percentage?: number | null;
  deposit_amount_egp?: number | null;
};

/** Server-side price quote for a doctor/services selection (issue #85). */
export type PriceQuote = {
  ok: boolean;
  code: string | null;
  items?: PriceQuoteItem[];
  /** Total EGP. null = at least one service has an unset price. */
  total_price_egp?: number | null;
  deposit_configured?: boolean;
  total_deposit_egp?: number | null;
  payment_method_configured?: boolean;
  payment_method_name?: string | null;
  payment_method_account?: string | null;
  payment_instructions_ar?: string | null;
  payment_instructions_en?: string | null;
};

const toCatalog = (rows: {
  services: CatalogCatalogRow[];
  doctors: CatalogDoctorRow[];
  doctor_services: { doctor_slug: string; service_slug: string }[];
}): Catalog => {
  const services_by_doctor: Record<string, string[]> = {};
  for (const e of rows.doctor_services) {
    (services_by_doctor[e.doctor_slug] ??= []).push(e.service_slug);
  }
  return {
    doctors: rows.doctors.map((d) => ({
      slug: d.slug,
      name_ar: d.name_ar,
      name_en: d.name_en,
      specialty_ar: d.specialty_ar,
      specialty_en: d.specialty_en,
    })),
    services: rows.services.map((s) => ({
      slug: s.slug,
      name_ar: s.name_ar,
      name_en: s.name_en,
      duration_minutes: s.duration_minutes,
      buffer_minutes: s.buffer_minutes,
      price_egp: s.price_egp ?? null,
      deposit_percentage: s.deposit_percentage ?? null,
    })),
    eligibility: { doctors: Object.keys(services_by_doctor), services_by_doctor },
  };
};

type CatalogCatalogRow = {
  slug: string;
  name_ar: string;
  name_en: string;
  duration_minutes: number | null;
  buffer_minutes: number | null;
  price_egp?: number | null;
  deposit_percentage?: number | null;
};

type CatalogDoctorRow = {
  slug: string;
  name_ar: string;
  name_en: string;
  specialty_ar: string;
  specialty_en: string;
};

// Public catalogs used in the booking flow. Returns null when the backend is
// not configured (demo mode) or unreachable; callers fall back safely.
export async function fetchBookingCatalog(): Promise<Catalog | null> {
  if (!supabase) return null;
  const [servicesRes, doctorsRes, eligibilityRes] = await Promise.all([
    supabase
      .from('services')
      .select('slug, name_ar, name_en, duration_minutes, buffer_minutes, price_egp, deposit_percentage')
      .eq('is_active', true),
    supabase
      .from('doctors')
      .select('slug, name_ar, name_en, specialty_ar, specialty_en')
      .eq('is_active', true),
    supabase.from('doctor_services').select('doctor_slug, service_slug'),
  ]);
  for (const r of [servicesRes, doctorsRes, eligibilityRes]) {
    if (r.error) return null;
  }
  return toCatalog({
    services: servicesRes.data as CatalogCatalogRow[],
    doctors: doctorsRes.data as CatalogDoctorRow[],
    doctor_services: eligibilityRes.data as { doctor_slug: string; service_slug: string }[],
  });
}

/**
 * Public server-side price quote for the chosen doctor and services (issue #85).
 * Effective prices resolve doctor overrides first, then service base prices.
 * Returns null total_price_egp if any service has an unset price.
 */
export async function fetchBookingPriceQuote(
  doctor: string,
  services: string[],
): Promise<PriceQuote> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  if (!services.length) return { ok: false, code: 'invalid_services' };
  const { data, error } = await supabase.rpc('booking_price_quote', {
    p_doctor: doctor,
    p_services: services,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const parsed = data as PriceQuote;
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    items: Array.isArray(parsed.items) ? parsed.items : [],
    total_price_egp: parsed.total_price_egp !== undefined ? parsed.total_price_egp : null,
    deposit_configured: parsed.deposit_configured,
    total_deposit_egp: parsed.total_deposit_egp ?? null,
    payment_method_configured: parsed.payment_method_configured,
    payment_method_name: parsed.payment_method_name ?? null,
    payment_method_account: parsed.payment_method_account ?? null,
    payment_instructions_ar: parsed.payment_instructions_ar ?? null,
    payment_instructions_en: parsed.payment_instructions_en ?? null,
  };
}

export async function fetchSlots(doctor: string, service: string | string[], day: string): Promise<SlotDay> {
  if (!supabase) return { ok: false, code: 'unavailable', slots: [] };
  const services = Array.isArray(service) ? service : [service];
  // A multi-service visit books ONE contiguous interval; the server
  // generates slots for that full combined interval (issue #47).
  if (!services.length) return { ok: false, code: 'unavailable', slots: [] };
  const { data, error } = await supabase.rpc('available_slots', {
    p_doctor: doctor,
    p_services: services,
    p_day: day,
  });
  if (error || !data) return { ok: false, code: 'unavailable', slots: [] };
  const parsed = data as SlotDay;
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    slots: Array.isArray(parsed.slots) ? parsed.slots : [],
  };
}

export async function fetchStaffSlots(
  doctor: string,
  service: string | string[],
  day: string,
  excludeAppointmentId?: string,
): Promise<SlotDay> {
  if (!supabase) return { ok: false, code: 'unavailable', slots: [] };
  const services = Array.isArray(service) ? service : [service];
  if (!services.length) return { ok: false, code: 'unavailable', slots: [] };
  const { data, error } = await supabase.rpc('staff_available_slots', {
    p_doctor: doctor,
    p_services: services,
    p_day: day,
    p_exclude_appointment_id: excludeAppointmentId ?? null,
  });
  if (error || !data) return { ok: false, code: 'unavailable', slots: [] };
  const parsed = data as SlotDay;
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    slots: Array.isArray(parsed.slots) ? parsed.slots : [],
  };
}

export async function staffCreateAppointment(input: {
  doctor: string;
  service?: string | string[];
  services?: string[];
  start: string;
  patientRecordId?: string | null;
  fullName?: string;
  phone?: string;
  email?: string | null;
}): Promise<BookResult> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const services = input.services ?? (Array.isArray(input.service) ? input.service : input.service ? [input.service] : []);
  if (!services.length) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_create_appointment', {
    p_doctor: input.doctor,
    p_services: services,
    p_start: input.start,
    p_patient_record_id: input.patientRecordId ?? null,
    p_full_name: input.fullName ?? null,
    p_phone: input.phone ?? null,
    p_email: input.email || null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const parsed = data as BookResult;
  if (parsed.ok && parsed.id) {
    // The appointment is already committed; webhook delivery is best-effort
    // and must never delay the receptionist's booking confirmation.
    void sendBookingWebhook(parsed.id);
  }
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    id: parsed.id,
    booking_reference: parsed.booking_reference,
  };
}

export async function staffUpdateAppointment(input: {
  id: string;
  doctor: string;
  /** Omit/null to keep the current services; a non-empty array replaces them. */
  service?: string | string[] | null;
  services?: string[];
  start: string | null;
  fullName: string;
  phone: string;
  email?: string | null;
}): Promise<{ ok: boolean; code: string | null }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const services = input.services ?? (Array.isArray(input.service)
    ? input.service
    : input.service
      ? [input.service]
      : []);
  const { data, error } = await supabase.rpc('staff_update_appointment', {
    p_id: input.id,
    p_doctor: input.doctor,
    p_services: services,
    p_start: input.start,
    p_full_name: input.fullName,
    p_phone: input.phone,
    p_email: input.email || null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return { ok: Boolean(data.ok), code: data.code ?? null };
}

export async function staffCancelAppointment(id: string): Promise<{ ok: boolean; code: string | null }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_cancel_appointment', { p_id: id });
  if (error || !data) return { ok: false, code: 'unavailable' };
  if (data.ok) await dispatchAppointmentChangeWebhook({ appointmentId: id });
  return { ok: Boolean(data.ok), code: data.code ?? null };
}

export async function bookAppointment(input: {
  doctor: string;
  /** `service` keeps older app-level callers source-compatible. */
  service?: string | string[];
  services?: string[];
  start: string; // ISO instant (UTC)
  fullName: string;
  phone: string;
  email?: string | null;
  notes?: string | null;
  /** Accepted quote total (issue #85): the server revalidates this atomically. */
  acceptedTotalPriceEgp?: number | null;
  acceptedDepositEgp?: number | null;
  idempotencyKey: string;
}): Promise<BookResult> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const services = input.services ?? (Array.isArray(input.service) ? input.service : input.service ? [input.service] : []);
  if (!services.length) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('book_appointment_idempotent', {
    p_idempotency_key: input.idempotencyKey,
    p_doctor: input.doctor,
    p_services: services,
    p_start: input.start,
    p_full_name: input.fullName,
    p_phone: input.phone,
    p_email: input.email || null,
    p_notes: input.notes || null,
    p_total_price_egp: input.acceptedTotalPriceEgp !== undefined ? input.acceptedTotalPriceEgp : null,
    p_accepted_deposit_egp: input.acceptedDepositEgp !== undefined ? input.acceptedDepositEgp : null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const parsed = data as BookResult;
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    id: parsed.id,
    booking_reference: parsed.booking_reference,
    total_price_egp: parsed.total_price_egp !== undefined ? parsed.total_price_egp : null,
    status: parsed.status,
    deposit_payment_state: parsed.deposit_payment_state,
    deposit_amount_egp: parsed.deposit_amount_egp ?? null,
    deposit_due_at: parsed.deposit_due_at ?? null,
    payment_method_name: parsed.payment_method_name ?? null,
    payment_method_account: parsed.payment_method_account ?? null,
    payment_instructions_ar: parsed.payment_instructions_ar ?? null,
    payment_instructions_en: parsed.payment_instructions_en ?? null,
    total_deposit_egp: parsed.total_deposit_egp ?? parsed.deposit_amount_egp ?? null,
    deposit_configured: parsed.deposit_configured,
    payment_method_configured: parsed.payment_method_configured,
    items: Array.isArray(parsed.items) ? parsed.items : undefined,
  };
}

// Fire-and-forget booking webhook (optional, deployment-only). This must
// never affect the booking result: a `sent: false` means the patient simply
// contacts the clinic for changes.
export async function sendBookingWebhook(appointmentId: string): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { data: fn } = await supabase.functions.invoke('appointment-webhook', {
      body: { appointmentId },
    });
    return Boolean(fn && typeof fn === 'object' && 'sent' in fn && fn.sent);
  } catch {
    return false;
  }
}

// --- Self-service (secure webhook-delivered token only, issues #32/#7) ------
//
// A booking ID alone — readable reference or appointment UUID — is never a
// public self-service key; the server resolves callers exclusively through the
// SHA-256-hashed token stored in `appointment_access_tokens` and delivered
// only inside the booking webhook event. Booking-ID tracking lives in the
// authenticated staff roster (`fetchStaffRoster`).

export type SelectedServiceInfo = {
  service: string | null;
  service_l10n?: { ar: string | null; en: string | null };
  duration_minutes: number | null;
  buffer_minutes: number | null;
  price_egp?: number | null;
};

export type SelfServiceInfo = {
  ok: boolean;
  code: string | null;
  appointment: {
    id: string;
    /** Readable booking reference (issue #26); staff use it for roster search, not public lookup. */
    booking_reference?: string;
    status: string;
    patient_name: string;
    doctor_slug: string;
    /** All selected services of this visit (issue #47; single-entry for legacy rows). */
    services?: SelectedServiceInfo[];
    service_slug: string;
    service: string;
    service_l10n: { ar: string | null; en: string | null };
    doctor: string;
    doctor_l10n: { ar: string | null; en: string | null };
    starts_at: string;
    local_date: string;
    local_time: string;
    total_price_egp?: number | null;
    deposit_payment_state?: string;
    deposit_payment_cycle_id?: string | null;
    deposit_paused_due_at?: string | null;
    deposit_total_required_egp?: number | null;
    deposit_credit_applied_egp?: number | null;
    deposit_unapplied_credit_egp?: number | null;
    deposit_amount_egp?: number | null;
    deposit_due_at?: string | null;
    payment_method_name?: string | null;
    payment_method_account?: string | null;
    payment_instructions_ar?: string | null;
    payment_instructions_en?: string | null;
    /** Rescheduling is still possible through the link (confirmed, not started). */
    editable: boolean;
    /** Cancellation is still possible: strictly more than 3 hours remain (issue #33). */
    cancellable: boolean;
  } | null;
};

export async function selfServiceGet(token: string): Promise<SelfServiceInfo> {
  if (!supabase) return { ok: false, code: 'unavailable', appointment: null };
  const { data, error } = await supabase.rpc('self_service_get', { p_token: token });
  if (error || !data) return { ok: false, code: 'unavailable', appointment: null };
  return data as SelfServiceInfo;
}

export async function selfServiceCancel(token: string): Promise<{ ok: boolean; code: string | null }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('self_service_cancel', { p_token: token });
  if (error || !data) return { ok: false, code: 'unavailable' };
  if (data.ok) await dispatchAppointmentChangeWebhook({ token });
  return { ok: Boolean(data.ok), code: data.code ?? null };
}

export async function selfServiceReschedule(
  token: string,
  start: string,
): Promise<{ ok: boolean; code: string | null }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('self_service_reschedule', {
    p_token: token,
    p_start: start,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  if (data.ok) await dispatchAppointmentChangeWebhook({ token });
  return { ok: Boolean(data.ok), code: data.code ?? null };
}

export async function selfServiceAcceptDisruptedReplacement(
  token: string,
  doctor: string,
  start: string,
  acceptedTotalPriceEgp: number,
  acceptedDepositEgp: number,
): Promise<{
  ok: boolean;
  code: string | null;
  total_price_egp?: number;
  total_deposit_egp?: number;
  deposit_amount_egp?: number;
}> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('self_service_accept_disrupted_replacement', {
    p_token: token,
    p_doctor: doctor,
    p_start: start,
    p_accepted_total_price_egp: acceptedTotalPriceEgp,
    p_accepted_deposit_egp: acceptedDepositEgp,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  if (data.ok) await dispatchAppointmentChangeWebhook({ token });
  return {
    ok: Boolean(data.ok),
    code: data.code ?? null,
    total_price_egp: data.total_price_egp,
    total_deposit_egp: data.deposit_total_required_egp,
    deposit_amount_egp: data.deposit_amount_egp,
  };
}

// --- Staff panel helpers ---------------------------------------------------

export async function staffReschedule(
  id: string,
  start: string,
): Promise<{ ok: boolean; code: string | null }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_reschedule', {
    p_id: id,
    p_start: start,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  if (data.ok) await dispatchAppointmentChangeWebhook({ appointmentId: id });
  return { ok: Boolean(data.ok), code: data.code ?? null };
}

/** Notify the configured clinic webhook after the database transaction has
 *  queued a reschedule/cancellation snapshot. Delivery is best effort, never
 *  changes the committed appointment result, and the Edge Function verifies
 *  either the patient token or the authenticated staff actor. */
async function dispatchAppointmentChangeWebhook(input: { appointmentId?: string; token?: string }): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.functions.invoke('appointment-webhook', {
      body: { delivery: 'changes', ...input },
    });
  } catch {
    // Webhook delivery is separate from the successful appointment change.
  }
}

// --- Staff appointment roster (issue #28) ----------------------------------
//
// A single shared RPC seam for the receptionist and the administrator:
// server-side filtering (Cairo-default date window, date range, doctor,
// status) plus one live partial-search query (Booking ID, Patient ID, patient
// name, phone, e-mail), sorted by appointment date/time and returned as
// bounded server pages with the exact filtered total.

export type StaffRosterStatusFilter =
  | 'all'
  | 'pending'
  | 'confirmed'
  | 'reschedule_required'
  | 'cancelled'
  | 'completed';

export type StaffRosterSort = 'newest' | 'oldest';

export type StaffRosterFilters = {
  /** Cairo local dates (YYYY-MM-DD) when null; the server defaults to today. */
  dateFrom: string | null;
  dateTo: string | null;
  /** True when the call intentionally ignores the date window. */
  allDates: boolean;
  /** Doctor slug; empty string means every doctor. */
  doctor: string;
  status: StaffRosterStatusFilter;
  /** Live partial search fragment (trimmed by the server). */
  query: string;
  sort: StaffRosterSort;
};

export type StaffRosterRow = {
  id: string;
  /** Readable Booking ID (issue #26), e.g. "7KQ2XH3M". */
  booking_reference: string;
  /** Readable Patient ID (issue #25), or null for unlinked legacy rows. */
  patient_code: string | null;
  patient_record_id: string | null;
  doctor: string;
  doctor_l10n: { ar: string | null; en: string | null };
  /** All selected services (issue #47; falls back to the legacy single service). */
  services?: SelectedServiceInfo[];
  service: string;
  service_l10n: { ar: string | null; en: string | null };
  status: 'pending' | 'confirmed' | 'reschedule_required' | 'cancelled' | 'completed';
  full_name: string;
  phone: string;
  email: string | null;
  notes: string | null;
  appointment_date: string;
  appointment_time: string;
  starts_at: string | null;
  ends_at: string | null;
  duration_minutes: number | null;
  buffer_minutes: number | null;
  total_price_egp?: number | null;
  needs_reconciliation: boolean;
  created_at: string;
};

export type StaffRosterPage = {
  ok: boolean;
  code: string | null;
  rows: StaffRosterRow[];
  /** Exact count of appointments matching the filters, across all pages. */
  total: number;
};

export async function fetchStaffRoster(
  filters: StaffRosterFilters,
  page: number,
  pageSize: number = STAFF_ROSTER_PAGE_SIZE,
): Promise<StaffRosterPage> {
  const empty: StaffRosterPage = { ok: false, code: 'unavailable', rows: [], total: 0 };
  if (!supabase) return empty;
  const { data, error } = await supabase.rpc('staff_appointment_roster', {
    p_date_from: filters.allDates ? null : filters.dateFrom,
    p_date_to: filters.allDates ? null : filters.dateTo,
    p_doctor: filters.doctor || null,
    p_status: filters.status === 'all' ? null : filters.status,
    p_query: filters.query || null,
    p_sort: filters.sort,
    p_limit: pageSize,
    p_offset: Math.max(0, Math.floor(page)) * pageSize,
    p_all_dates: filters.allDates,
  });
  if (error || !data) return { ...empty, code: error?.code ?? 'unavailable' };
  const parsed = data as StaffRosterPage;
  return {
    ok: Boolean(parsed.ok),
    code: parsed.code ?? null,
    rows: Array.isArray(parsed.rows) ? parsed.rows : [],
    total: Number.isFinite(parsed.total) ? parsed.total : 0,
  };
}

// --- Small display helpers -------------------------------------------------

// Today's date in Africa/Cairo as YYYY-MM-DD (used by date pickers).
export function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function addCairoDays(days: number): string {
  // The clinic horizon is measured in Cairo days; building the boundary date
  // from Cairo's today keeps the picker aligned with the server.
  const [y, m, d] = cairoToday().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().split('T')[0];
}

// All appointment times are DISPLAYED as Cairo-local 12-hour clock times —
// the way patients actually say them ("1:00 م", "2:30 PM") — because the
// clinic does not speak in 24-hour times. The availability API and the
// booking logic keep speaking unambiguous 24-hour "HH:MM" under the hood;
// only this presentation seam converts, so data comparisons never see
// ambiguous 12-hour strings. Legacy rows may still carry 'HH12:MI AM' text.
export function formatSlotLabel(label: string, language: 'ar' | 'en' = 'en'): string {
  const match = label.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!match) return label;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const period = match[3]?.toUpperCase();
  if (minute > 59 || hour > (period ? 12 : 23) || (period && hour === 0)) return label;
  if (period === 'AM' && hour === 12) hour = 0;
  if (period === 'PM' && hour !== 12) hour += 12;
  const suffix = hour < 12 ? (language === 'ar' ? 'ص' : 'AM') : (language === 'ar' ? 'م' : 'PM');
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function formatInstantLabel(iso: string, language: 'ar' | 'en'): string {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone: 'Africa/Cairo',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(d);
  // 12-hour Cairo-local time ("1:00 م" / "1:00 PM"), matching formatSlotLabel.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(d);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '';
  const dayPeriod = (parts.find((p) => p.type === 'dayPeriod')?.value ?? '').toUpperCase();
  const suffix = dayPeriod === 'AM' ? (language === 'ar' ? 'ص' : 'AM') : (language === 'ar' ? 'م' : 'PM');
  return `${date}, ${hour}:${minute} ${suffix}`;
}

// --- Saved appointment prices (issue #86) ------------------------------------
//
// Patient and staff record views show ONLY the immutable booking-time
// snapshots (`appointment_services.price_egp`, `appointments.total_price_egp`,
// issue #85). A visit saved before pricing existed keeps NULL snapshots and is
// explicitly rendered as unpriced — no view re-quotes the current catalog, so
// a later admin price edit can never rewrite what a visit cost.

export function savedPriceEgpLabel(
  amount: number | string | null | undefined,
  language: 'ar' | 'en',
): string {
  if (amount === null || amount === undefined) {
    return bilingual(language, 'غير مسعّر — المبلغ غير متاح', 'Unpriced — amount unavailable');
  }
  return `${Number(amount).toFixed(2)} ${bilingual(language, 'ج.م', 'EGP')}`;
}

// Localized message for the server's availability codes (bilingual).
export function bookingCodeMessage(
  code: string | null,
  language: 'ar' | 'en',
): string {
  const m = (ar: string, en: string) => (language === 'ar' ? ar : en);
  switch (code) {
    case 'conflict':
      return m(
        'للأسف تم حجز هذا الموعد للتو. اختر موعداً آخر.',
        'That time was just booked by someone else. Please choose another time.',
      );
    case 'patient_selection_required':
      return m(
        'يوجد سجل مريض مطابق. اختره صراحةً من نتائج البحث قبل تأكيد الحجز.',
        'A matching patient record exists. Select it from the search results before confirming the booking.',
      );
    case 'too_soon':
      return m(
        'المواعيد متاحة قبلها ساعتين على الأقل. اختر موعداً لاحقاً.',
        'Appointments require at least two hours lead time. Please choose a later time.',
      );
    case 'out_of_range':
      return m(
        'الحجز متاح خلال ٣٠ يوماً فقط. اختر تاريخاً أقرب.',
        'Online booking covers the next 30 days only. Please choose a closer date.',
      );
    case 'no_duration':
      return m(
        'لا يمكن حجز هذه الخدمة إلكترونياً؛ تواصل مع العيادة.',
        'This service cannot be booked online; please contact the clinic.',
      );
    case 'not_configured':
      return m(
        'لا يمكن نقل هذا الموعد حتى تُستكمل مدة الخدمة؛ تواصل مع العيادة.',
        'This appointment cannot be moved until its service duration is configured; please contact the clinic.',
      );
    case 'not_offered':
      return m('الطبيب لا يقدم إحدى الخدمات المختارة عبر الحجز الإلكتروني.', 'The doctor does not offer the selected services online.');
    case 'duplicate_service':
      return m('لا يمكن اختيار نفس الخدمة مرتين.', 'The same service cannot be selected twice.');
    case 'not_published':
      return m(
        'لم تنشر إدارة العيادة مواعيد هذا الطبيب بعد؛ تواصل معنا لتحديد موعد.',
        'The clinic has not published this doctor’s times yet; please contact us to book.',
      );
    case 'closed':
      return m('العيادة مغلقة في هذا التاريخ.', 'The clinic is closed on this date.');
    case 'no_slots':
      return m('لا توجد مواعد متاحة في هذا التاريخ. جرّب تاريخاً آخر.', 'No times available on this date. Try another date.');
    case 'outside_hours':
      return m('هذا الوقت خارج ساعات العمل المتاحة.', 'This time is outside the available working hours.');
    case 'unavailable':
      return m('خدمة الحجز غير متاحة الآن. حاول لاحقاً أو راسلنا عبر واتساب.', 'Online booking is unavailable right now. Try later or contact us via WhatsApp.');
    case 'cutoff':
      return m(
        'الإلغاء الذاتي غير متاح في الساعات الثلاث الأخيرة قبل الموعد، والتعديل الإلكتروني متاح حتى بدء الموعد؛ للإلغاء تواصل مع العيادة.',
        'Online cancellation is closed in the last 3 hours before the appointment, while online rescheduling stays open until the visit starts. To cancel, please contact the clinic.',
      );
    case 'not_found':
      return m('هذه البيانات غير موجودة أو تم استخدام الرابط مسبقاً.', 'This record no longer exists or the link was already used.');
    case 'invalid_name':
      return m('من فضلك أدخل الاسم بالكامل.', 'Please enter your full name.');
    case 'invalid_phone':
      return m('من فضلك أدخل رقم هاتف صحيح.', 'Please enter a valid phone number.');
    case 'invalid_email':
      return m('من فضلك أدخل بريداً إلكترونياً صحيحاً.', 'Please enter a valid e-mail address.');
    case 'misaligned':
      return m('وقت البداية غير صالح، اختر موعداً من القائمة.', 'Invalid start time, please pick a time from the list.');
    case 'price_not_set':
      return m(
        'لم يتم تحديد سعر لإحدى الخدمات المختارة. تواصل مع العيادة.',
        'No price is set for one of the selected services. Please contact the clinic.',
      );
    case 'price_changed':
      return m(
        'تغير سعر الخدمة. راجع التسعيرة الجديدة وأكد الحجز مجدداً.',
        'The service price has changed. Review the new quote and reconfirm your booking.',
      );
    case 'deposit_not_configured':
      return m('لم يحدد الأدمن نسبة العربون لهذه الخدمة بعد. تواصل مع العيادة.', 'The clinic has not configured a deposit percentage for this service yet. Please contact the clinic.');
    case 'payment_method_not_configured':
      return m('تعذر إتمام الحجز لأن وسيلة الدفع لم تُضبط بعد. تواصل مع العيادة.', 'The clinic payment method is not configured yet. Please contact the clinic.');
    case 'holiday':
      return m('العيادة في إجازة في هذا التاريخ.', 'The clinic is on leave on this date.');
    default:
      return m('حدث خطأ أثناء الحجز. حاول مرة أخرى أو تواصل معنا.', 'Something went wrong. Please try again or contact us.');
  }
}


// --- Patient records (issue #15) --------------------------------------------

export async function createPatientRecord(input: {
  fullName: string;
  phone: string;
  email?: string | null;
}): Promise<{ ok: boolean; code?: string; record?: PatientRecord; matches?: PatientRecord[] }> {
  const validation = validatePatientContact(input);
  if (!validation.valid) {
    return { ok: false, code: validation.code };
  }
  if (!supabase) return { ok: false, code: 'unavailable' };

  const { data, error } = await supabase.rpc('staff_create_patient_record', {
    p_full_name: input.fullName.trim(),
    p_phone: input.phone.trim(),
    p_email: input.email?.trim() || null,
  });
  if (error || !data) {
    return { ok: false, code: 'error' };
  }

  const result = data as { ok: boolean; code?: string; record?: PatientRecord; matches?: PatientRecord[] };
  return { ok: Boolean(result.ok), code: result.code, record: result.record, matches: result.matches };
}

export async function searchPatientRecords(query: string): Promise<{ ok: boolean; records: PatientRecord[] }> {
  if (!supabase) return { ok: false, records: [] };
  const { data, error } = await supabase.rpc('search_patient_records', { p_query: query });
  if (error) return { ok: false, records: [] };
  return { ok: true, records: (data ?? []) as PatientRecord[] };
}

export async function linkAppointmentToPatient(
  appointmentId: string,
  patientRecordId: string,
): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('link_appointment_to_patient', {
    p_appointment_id: appointmentId,
    p_patient_record_id: patientRecordId,
  });
  if (error || !data) return { ok: false, code: 'error' };
  const res = data as { ok: boolean; code?: string };
  return { ok: Boolean(res.ok), code: res.code };
}

export async function mergePatientRecords(
  primaryPatientId: string,
  secondaryPatientId: string,
): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('merge_patient_records', {
    p_primary_patient_id: primaryPatientId,
    p_secondary_patient_id: secondaryPatientId,
  });
  if (error || !data) return { ok: false, code: 'error' };
  const res = data as { ok: boolean; code?: string };
  return { ok: Boolean(res.ok), code: res.code };
}

export async function resolveCandidateReview(
  reviewId: string,
  resolution: 'confirmed_match' | 'dismissed_different',
): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('resolve_patient_candidate_review', {
    p_review_id: reviewId,
    p_resolution: resolution,
  });
  if (error || !data) return { ok: false, code: 'error' };
  const res = data as { ok: boolean; code?: string };
  return { ok: Boolean(res.ok), code: res.code };
}
