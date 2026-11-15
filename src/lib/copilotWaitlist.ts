// Pure domain logic for the copilot waitlist seam (issue #184).
// No React, no network imports — directly runnable under the Node 22 test
// runner, exactly like the reception/feedback-dashboard helpers.
//
// The copilot may SEARCH the staff waitlist and PREPARE an editable draft
// (a new waitlist request, or a permitted status change of an existing
// one). Nothing is written from a tool call: the draft only becomes a
// write through the explicit in-page confirmation button, which calls the
// existing `staff_create_waitlist_request` / `staff_update_waitlist_status`
// RPCs. Those security-definer RPCs recheck `is_staff()` and stamp actor
// attribution (`created_by`, `offered_by`, contact-log `staff_id`) on every
// call, so authorization and attribution stay server-side.

export type WaitlistStatus = 'waiting' | 'offered' | 'booked' | 'withdrawn' | 'expired';

export type WaitlistSearchResult = {
  id: string;
  patient_record_id: string;
  patient_code: string;
  patient_name: string;
  phone: string;
  email: string | null;
  doctor_slug: string;
  doctor_name_en: string | null;
  services: string[];
  service_names_en: string[];
  preferred_date_start: string | null;
  preferred_date_end: string | null;
  preferred_time_of_day: string;
  notes: string;
  status: WaitlistStatus;
  offered_slot: string | null;
  created_at: string;
};

export type WaitlistTimeOfDay = 'any' | 'morning' | 'afternoon' | 'evening';

export type WaitlistDraftSpec =
  | {
      action: 'create';
      patientId: string;
      doctor: string;
      services: string[];
      dateStart: string | null;
      dateEnd: string | null;
      timeOfDay: WaitlistTimeOfDay;
      notes: string;
    }
  | {
      action: 'update';
      requestId: string;
      status: 'offered' | 'withdrawn';
      offeredSlot: string | null;
    };

export type WaitlistDraftParseResult =
  | { ok: true; value: WaitlistDraftSpec }
  | { ok: false; code: string };

const WAITLIST_STATUSES = new Set<WaitlistStatus>(['waiting', 'offered', 'booked', 'withdrawn', 'expired']);
const TIME_OF_DAY = new Set<WaitlistTimeOfDay>(['any', 'morning', 'afternoon', 'evening']);
const DRAFT_UPDATE_STATUSES = new Set(['offered', 'withdrawn']);

/** Permitted copilot status changes. `booked` stays in the waitlist panel
 *  (it needs a real booking reference) and `expired` is a housekeeping job,
 *  so neither is offered through the voice copilot. */
const ALLOWED_TRANSITIONS: Record<WaitlistStatus, Array<'offered' | 'withdrawn'>> = {
  waiting: ['offered', 'withdrawn'],
  offered: ['withdrawn'],
  booked: [],
  withdrawn: [],
  expired: [],
};

export function waitlistTransitionAllowed(from: WaitlistStatus, to: 'offered' | 'withdrawn'): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isWaitlistStatus(value: unknown): value is WaitlistStatus {
  return typeof value === 'string' && WAITLIST_STATUSES.has(value as WaitlistStatus);
}

/** Map one RPC waitlist row to the scheduling/contact fields the copilot
 *  may see. Extra or unexpected rows (null shapes, missing ids) are dropped
 *  rather than rendered. */
export function toWaitlistSearchResult(item: Record<string, unknown>): WaitlistSearchResult | null {
  if (typeof item?.id !== 'string' || typeof item?.patient_record_id !== 'string'
      || typeof item?.patient_code !== 'string' || typeof item?.patient_name !== 'string'
      || typeof item?.phone !== 'string' || !isWaitlistStatus(item.status)
      || typeof item?.doctor_slug !== 'string') return null;
  return {
    id: item.id,
    patient_record_id: item.patient_record_id,
    patient_code: item.patient_code,
    patient_name: item.patient_name,
    phone: item.phone,
    email: typeof item.email === 'string' ? item.email : null,
    doctor_slug: item.doctor_slug,
    doctor_name_en: typeof item.doctor_name_en === 'string' ? item.doctor_name_en : null,
    services: Array.isArray(item.services) ? item.services.filter((slug): slug is string => typeof slug === 'string') : [],
    service_names_en: Array.isArray(item.service_names_en)
      ? item.service_names_en.filter((name): name is string => typeof name === 'string')
      : [],
    preferred_date_start: typeof item.preferred_date_start === 'string' ? item.preferred_date_start : null,
    preferred_date_end: typeof item.preferred_date_end === 'string' ? item.preferred_date_end : null,
    preferred_time_of_day: typeof item.preferred_time_of_day === 'string' ? item.preferred_time_of_day : 'any',
    notes: typeof item.notes === 'string' ? item.notes : '',
    status: item.status,
    offered_slot: typeof item.offered_slot === 'string' ? item.offered_slot : null,
    created_at: typeof item.created_at === 'string' ? item.created_at : '',
  };
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Optional Cairo-local date strings; both blank means "no preference". */
export function mapWaitlistRows(rows: readonly unknown[]): WaitlistSearchResult[] {
  return rows
    .map((row) => toWaitlistSearchResult(row as Record<string, unknown>))
    .filter((entry): entry is WaitlistSearchResult => entry !== null);
}

export function normalizeWaitlistDateRange(start: unknown, end: unknown): { ok: true; value: { start: string | null; end: string | null } } | { ok: false; code: 'invalid_dates' } {
  const asDate = (value: unknown) => {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { ok: true as const, date: null };
    if (typeof value !== 'string' || !DATE_PATTERN.test(value.trim())) return { ok: false as const };
    return { ok: true as const, date: value.trim() };
  };
  const from = asDate(start);
  const to = asDate(end);
  if (!from.ok || !to.ok) return { ok: false, code: 'invalid_dates' };
  if (from.date && to.date && from.date > to.date) return { ok: false, code: 'invalid_dates' };
  return { ok: true, value: { start: from.date, end: to.date } };
}

/** One offer slot must parse as a real instant; the server stores a real
 *  timestamptz and renders it on the Africa/Cairo clock. */
export function normalizeWaitlistOfferedSlot(slot: unknown): { ok: true; value: string | null } | { ok: false; code: 'invalid_offered_slot' } {
  if (slot === undefined || slot === null || (typeof slot === 'string' && slot.trim() === '')) return { ok: true, value: null };
  if (typeof slot !== 'string' || Number.isNaN(Date.parse(slot))) return { ok: false, code: 'invalid_offered_slot' };
  return { ok: true, value: new Date(slot).toISOString() };
}

const WAITLIST_DRAFT_FIELDS = new Set([
  'action', 'patient_id', 'request_id', 'doctor', 'services',
  'preferred_date_start', 'preferred_date_end', 'preferred_time_of_day',
  'notes', 'status', 'offered_slot',
]);

/**
 * Validate one `prepare_waitlist_draft` tool call into a draft spec.
 * `selectedPatient` is the patient the staff member explicitly picked from
 * the in-panel search results (the update target of a create draft);
 * `selectedRequest` is the waitlist entry freshly re-read for an update
 * draft. Nothing here touches the network or the database.
 */
export function parseWaitlistDraftParameters(
  parameters: Record<string, unknown>,
  selectedPatient: { id: string; patient_code: string } | null,
  selectedRequest: WaitlistSearchResult | null,
): WaitlistDraftParseResult {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !WAITLIST_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_waitlist_field' };
  }
  if (parameters.action !== 'create' && parameters.action !== 'update') return { ok: false, code: 'invalid_action' };
  const action = parameters.action;

  const doctor = parameters.doctor;
  const services = parameters.services;
  const timeOfDay = parameters.preferred_time_of_day;
  const notes = parameters.notes;

  if (action === 'create') {
    if (parameters.request_id !== undefined || parameters.status !== undefined || parameters.offered_slot !== undefined) {
      return { ok: false, code: 'invalid_waitlist_target' };
    }
    if (typeof parameters.patient_id !== 'string' || selectedPatient?.id !== parameters.patient_id) {
      return { ok: false, code: 'select_patient_first' };
    }
    if (typeof doctor !== 'string' || doctor.trim().length < 2 || doctor.trim().length > 100) {
      return { ok: false, code: 'invalid_doctor' };
    }
    if (!Array.isArray(services) || services.length < 1 || services.length > 10
        || services.some((slug) => typeof slug !== 'string' || slug.trim().length < 2 || slug.trim().length > 100)) {
      return { ok: false, code: 'invalid_services' };
    }
    const dates = normalizeWaitlistDateRange(parameters.preferred_date_start, parameters.preferred_date_end);
    if (!dates.ok) return dates;
    const resolvedTimeOfDay = timeOfDay === undefined || (typeof timeOfDay === 'string' && timeOfDay.trim() === '')
      ? 'any'
      : timeOfDay;
    if (typeof resolvedTimeOfDay !== 'string' || !TIME_OF_DAY.has(resolvedTimeOfDay as WaitlistTimeOfDay)) {
      return { ok: false, code: 'invalid_time_of_day' };
    }
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) {
      return { ok: false, code: 'invalid_notes' };
    }
    return {
      ok: true,
      value: {
        action: 'create',
        patientId: parameters.patient_id,
        doctor: doctor.trim(),
        services: (services as string[]).map((slug) => slug.trim()),
        dateStart: dates.value.start,
        dateEnd: dates.value.end,
        timeOfDay: resolvedTimeOfDay as WaitlistTimeOfDay,
        notes: typeof notes === 'string' ? notes.trim() : '',
      },
    };
  }

  // action === 'update': a permitted status change of an existing entry.
  if (parameters.patient_id !== undefined || parameters.doctor !== undefined || parameters.services !== undefined
      || parameters.preferred_date_start !== undefined || parameters.preferred_date_end !== undefined
      || parameters.preferred_time_of_day !== undefined || parameters.notes !== undefined) {
    return { ok: false, code: 'invalid_waitlist_target' };
  }
  if (typeof parameters.request_id !== 'string' || selectedRequest?.id !== parameters.request_id) {
    return { ok: false, code: 'select_waitlist_first' };
  }
  if (typeof parameters.status !== 'string' || !DRAFT_UPDATE_STATUSES.has(parameters.status)) {
    return { ok: false, code: 'invalid_status' };
  }
  const status = parameters.status as 'offered' | 'withdrawn';
  if (!waitlistTransitionAllowed(selectedRequest.status, status)) {
    return { ok: false, code: 'invalid_transition' };
  }
  if (status === 'withdrawn') {
    if (parameters.offered_slot !== undefined) return { ok: false, code: 'invalid_offered_slot' };
    return { ok: true, value: { action: 'update', requestId: parameters.request_id, status, offeredSlot: null } };
  }
  const slot = normalizeWaitlistOfferedSlot(parameters.offered_slot);
  if (!slot.ok) return slot;
  if (slot.value === null) return { ok: false, code: 'missing_offered_slot' };
  return { ok: true, value: { action: 'update', requestId: parameters.request_id, status, offeredSlot: slot.value } };
}

const WAITLIST_SEARCH_FIELDS = new Set(['query', 'status', 'doctor', 'service']);

/** Validate one `search_waitlist_entries` tool call into RPC filter args.
 *  Blank strings mean "no filter", exactly like the waitlist panel. */
export function parseWaitlistSearchParameters(parameters: Record<string, unknown>):
  { ok: true; value: { query: string; status: WaitlistStatus | 'all'; doctor: string; service: string } }
  | { ok: false; code: string } {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_search' };
  if (Object.keys(parameters).some((key) => !WAITLIST_SEARCH_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_waitlist_field' };
  }
  for (const key of ['query', 'status', 'doctor', 'service']) {
    if (parameters[key] !== undefined && typeof parameters[key] !== 'string') return { ok: false, code: 'invalid_search' };
  }
  const query = (typeof parameters.query === 'string' ? parameters.query : '').trim();
  if (query && (query.length < 2 || query.length > 100)) return { ok: false, code: 'invalid_query' };
  const status = (typeof parameters.status === 'string' && parameters.status.trim() ? parameters.status.trim() : 'all') as WaitlistStatus | 'all';
  if (status !== 'all' && !WAITLIST_STATUSES.has(status)) return { ok: false, code: 'invalid_status' };
  const doctor = (typeof parameters.doctor === 'string' ? parameters.doctor : '').trim();
  const service = (typeof parameters.service === 'string' ? parameters.service : '').trim();
  if (doctor.length > 100 || service.length > 100) return { ok: false, code: 'invalid_search' };
  return { ok: true, value: { query, status, doctor, service } };
}
