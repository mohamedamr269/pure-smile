import { supabase } from './supabase';
import type { ReceptionDashboard, ReceptionDashboardFilters } from './receptionDashboard';
import { feedbackDashboardArgs } from './feedbackDashboard';
export { clinicAnalyticsExportRows, exportClinicAnalytics } from './clinicAnalyticsExport';
export type { AnalyticsExportAdapter } from './clinicAnalyticsExport';
export { receptionDashboardSummaryText, type ReceptionDashboard, type ReceptionDashboardFilters } from './receptionDashboard';

/**
 * Staff feedback dashboard seam (issue #164): aggregate-only RPC shared by
 * both staff roles via the internal `is_staff()` gate, same doctrine as
 * the reception dashboard above. The raw feedback tables stay deny-all.
 */
export async function fetchFeedbackDashboard(
  filters: { fromDate: string; toDate: string; service: string; doctor: string; rating: string | number; label: string },
): Promise<{ ok: true; value: import('./feedbackDashboard').FeedbackDashboard } | { ok: false; code: string }> {
  const empty: { ok: false; code: string } = { ok: false, code: 'unavailable' };
  if (!supabase) return empty;
  const args = feedbackDashboardArgs(filters);
  const [dashboard, ratingDistribution] = await Promise.all([
    supabase.rpc('feedback_dashboard', args),
    supabase.rpc('feedback_rating_distribution', args),
  ]);
  const { data, error } = dashboard;
  const { data: distributionData, error: distributionError } = ratingDistribution;
  if (error || !data) return { ...empty, code: error?.code ?? 'unavailable' };
  if (distributionError || !distributionData) return { ...empty, code: distributionError?.code ?? 'unavailable' };
  const result = data as import('./feedbackDashboard').FeedbackDashboard;
  const distribution = distributionData as {
    ok: boolean;
    code: string | null;
    date_range?: { from: string; to: string };
    rating_distribution: { rating: 1 | 2 | 3 | 4 | 5; count: number }[];
  };
  if (!distribution.ok || !distribution.rating_distribution) {
    return { ok: false, code: distribution.code ?? 'unavailable' };
  }
  if (!result.ok) return { ok: false, code: result.code ?? 'unavailable' };
  if (
    !distribution.date_range ||
    distribution.date_range.from !== result.date_range.from ||
    distribution.date_range.to !== result.date_range.to
  ) {
    return { ok: false, code: 'inconsistent_analytics_range' };
  }
  return {
    ok: true,
    value: {
      ...result,
      overview: { ...result.overview, rating_distribution: distribution.rating_distribution },
    },
  };
}

/**
 * Receptionist operational dashboard seam (issue #88): aggregate-only RPC
 * shared by both staff roles via the internal `is_staff()` gate. Deliberately
 * separate from the finance/admin analytics calls below, which stay gated on
 * `is_clinic_administrator()`.
 */
export async function fetchReceptionDashboard(
  filters: ReceptionDashboardFilters,
): Promise<{ ok: true; value: ReceptionDashboard } | { ok: false; code: string }> {
  const empty: { ok: false; code: string } = { ok: false, code: 'unavailable' };
  if (!supabase) return empty;
  const { data, error } = await supabase.rpc('reception_operational_dashboard', {
    p_date_from: filters.fromDate,
    p_date_to: filters.toDate,
    p_doctor: filters.doctor || null,
    p_service: filters.service || null,
    p_status: filters.status || null,
  });
  if (error || !data) return { ...empty, code: error?.code ?? 'unavailable' };
  const result = data as ReceptionDashboard;
  return result.ok
    ? { ok: true, value: result }
    : { ok: false, code: result.code ?? 'unavailable' };
}

export type PatientProfile = {
  patient: {
    id: string;
    patient_code: string;
    full_name: string;
    phone: string;
    email: string | null;
    date_of_birth: string | null;
    gender: 'male' | 'female' | 'other' | null;
    created_at: string;
    updated_at: string;
  };
  appointments: Array<{
    id: string;
    booking_reference: string | null;
    doctor: string;
    doctor_name_ar: string;
    doctor_name_en: string;
    starts_at: string | null;
    ends_at: string | null;
    appointment_date: string;
    appointment_time: string;
    status: string;
    /** Saved booking-time visit total (issue #85); null for legacy unpriced visits. */
    total_price_egp: number | null;
    services: Array<{
      service: string;
      position: number;
      duration_minutes: number | null;
      buffer_minutes: number | null;
      /** Saved booking-time line amount (issue #85); null for legacy rows. */
      price_egp: number | null;
      name_ar: string;
      name_en: string;
    }>;
  }>;
  contact_logs: Array<{
    id: string;
    contact_time: string;
    channel: string;
    direction: 'inbound' | 'outbound';
    summary: string;
    staff_id: string | null;
    staff_name: string;
  }>;
  notes: Array<{
    id: string;
    note: string;
    staff_id: string | null;
    staff_name: string;
    created_at: string;
  }>;
};

export type WaitlistStatus = 'waiting' | 'offered' | 'booked' | 'withdrawn' | 'expired';

export type WaitlistRequest = {
  id: string;
  patient_record_id: string;
  patient_code: string;
  patient_name: string;
  phone: string;
  email: string | null;
  doctor_slug: string;
  doctor_name_ar: string;
  doctor_name_en: string;
  services: string[];
  service_names_ar: string[];
  service_names_en: string[];
  preferred_date_start: string | null;
  preferred_date_end: string | null;
  preferred_time_of_day: 'any' | 'morning' | 'afternoon' | 'evening';
  notes: string;
  status: WaitlistStatus;
  offered_slot: string | null;
  offered_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ClinicAnalytics = {
  ok: boolean;
  code: string | null;
  date_range: { from: string; to: string };
  currency: 'EGP';
  filters: { doctor: string | null; service: string | null; status: string | null };
  summary: {
    total_appointments: number;
    unique_patients: number;
    status_breakdown: Record<string, number>;
  };
  completed_visits_per_doctor: Array<{
    doctor_slug: string;
    doctor_name_ar: string;
    doctor_name_en: string;
    completed_count: number;
  }>;
  service_volumes: Array<{
    service_slug: string;
    service_name_ar: string;
    service_name_en: string;
    volume: number;
  }>;
  finance: {
    currency: 'EGP';
    total_revenue: number;
    total_expenses: number;
    net_income: number;
    daily_ledger: Array<{ date: string; revenue: number; expenses: number; net: number }>;
    monthly_ledger: Array<{ month: string; revenue: number; expenses: number; net: number }>;
    filter_note?: string;
  };
  // Issue #87: saved appointment-time value from the issue #85 snapshots.
  // Never mixed with the finance ledger amounts above.
  booked_value: {
    currency: 'EGP';
    total_booked: number;
    unpriced_appointments: number;
    note?: string;
  };
  charts: {
    daily_volume: Array<{ date: string; total: number; confirmed: number; completed: number; cancelled: number; pending: number; reschedule_required: number }>;
    booked_value_daily: Array<{ date: string; booked_total: number; unpriced_visits: number }>;
    doctor_performance: Array<{
      doctor_slug: string;
      doctor_name_ar: string;
      doctor_name_en: string;
      appointment_count: number;
      completed_count: number;
      booked_total: number;
      unpriced_count: number;
    }>;
    service_booked_value: Array<{
      service_slug: string;
      service_name_ar: string;
      service_name_en: string;
      item_count: number;
      booked_total: number;
      unpriced_items: number;
    }>;
    filter_note?: string;
  };
};

export type ClinicAnalyticsPeriodMetrics = {
  appointments: number;
  unique_patients: number;
  status_breakdown: Record<string, number>;
  booked_value: number;
  unpriced_appointments: number;
  recorded_revenue: number;
  recorded_expenses: number;
  recorded_net: number;
};

export type ClinicAnalyticsPeriodComparison = {
  ok: boolean;
  code: string | null;
  current_range: { from: string; to: string };
  previous_range: { from: string; to: string };
  filters: { doctor: string | null; service: string | null; status: string | null };
  current: ClinicAnalyticsPeriodMetrics;
  previous: ClinicAnalyticsPeriodMetrics;
};

// Issue #94: server-computed KPI families for the administrator analytics
// tabs. Field names mirror the `admin_kpi_analytics` payload exactly; every
// rate is rounded server-side (4 dp) and reported as null when its
// denominator is empty rather than zero.
export type ClinicKpis = {
  ok: boolean;
  code: string | null;
  date_range: { from: string; to: string };
  currency: 'EGP';
  filters: { doctor: string | null; service: string | null; status: string | null };
  kpis: {
    attendance: {
      counts: {
        pending: number;
        confirmed: number;
        cancelled: number;
        completed: number;
      };
      /** Completed + cancellations whose visit date already passed. */
      resolved_visits: number;
      /** Future-date cancellations: excluded from the denominator, own count. */
      pre_visit_cancellations: number;
      no_show: number;
      attendance_rate: number | null;
      no_show_rate: number | null;
      per_doctor: Array<{
        doctor_slug: string;
        doctor_name_ar: string;
        doctor_name_en: string;
        completed: number;
        no_show: number;
        resolved_visits: number;
        attendance_rate: number | null;
      }>;
    };
    retention: {
      new_patients: number;
      returning_patients: number;
      rebooking_anchors: number;
      rebooked_30: number;
      rebooked_90: number;
      waitlist_created: number;
      waitlist_booked: number;
      waitlist_waiting: number;
      waitlist_conversion_rate: number | null;
    };
    utilization: {
      published_minutes: number;
      booked_minutes: number;
      closed_days: number;
      utilization_rate: number | null;
      per_doctor: Array<{
        doctor_slug: string;
        doctor_name_ar: string;
        doctor_name_en: string;
        published_minutes: number;
        booked_minutes: number;
        utilization_rate: number | null;
      }>;
    };
    money: {
      // Appointment-time price snapshots (#85); never mixed with the ledger.
      snapshots: {
        booked_total: number;
        priced_appointments: number;
        unpriced_appointments: number;
        avg_visit_sum_egp: number;
        avg_visit_count: number;
        avg_visit_value_egp: number | null;
      };
      // Audited ledger (ADR-0005); date-range-only filters.
      ledger: {
        revenue: number;
        expenses: number;
        net: number;
        filter_note?: string;
      };
    };
    operations: {
      lead: {
        minutes_total: number;
        count: number;
        avg_lead_days: number | null;
      };
      reschedule: { count: number; visits: number };
      busiest_weekday: { weekday: number | null; count: number | null } | null;
      busiest_hour: { hour: number | null; count: number | null } | null;
      notifications: {
        pending: number;
        sending: number;
        sent: number;
        cancelled: number;
        failed: number;
      };
    };
  };
};

export type OperationResult<T> = { ok: true; value: T } | { ok: false; code: string };

export type ClinicFinanceEntry = {
  id: string;
  kind: 'revenue' | 'expense';
  amount: number;
  currency: 'EGP';
  entry_date: string;
  category: string;
  description: string;
  appointment_id: string | null;
  created_at: string;
  updated_at: string;
};

export type ClinicFinanceEntryInput = Omit<ClinicFinanceEntry, 'id' | 'created_at' | 'updated_at'> & {
  id?: string;
};

export async function fetchClinicFinanceEntries(): Promise<OperationResult<ClinicFinanceEntry[]>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase
    .from('clinic_finance_entries')
    .select('id, kind, amount, currency, entry_date, category, description, appointment_id, created_at, updated_at')
    .order('entry_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(250);
  if (error) return { ok: false, code: 'unavailable' };
  return { ok: true, value: (data ?? []) as ClinicFinanceEntry[] };
}

export async function saveClinicFinanceEntry(input: ClinicFinanceEntryInput): Promise<OperationResult<{ id: string }>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { id, ...values } = input;
  const query = id
    ? supabase.from('clinic_finance_entries').update(values).eq('id', id).select('id').maybeSingle()
    : supabase.from('clinic_finance_entries').insert(values).select('id').single();
  const { data, error } = await query;
  if (error || !data) return { ok: false, code: 'unavailable' };
  return { ok: true, value: { id: data.id } };
}

export async function getPatientProfile(patientId: string): Promise<OperationResult<PatientProfile>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('get_patient_profile', { p_patient_id: patientId });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const result = data as PatientProfile & { ok: boolean; code?: string };
  return result.ok ? { ok: true, value: result } : { ok: false, code: result.code ?? 'unavailable' };
}

export async function updatePatientProfile(input: {
  patientId: string;
  fullName: string;
  phone: string;
  email: string | null;
  dateOfBirth: string | null;
  gender: 'male' | 'female' | 'other' | null;
}): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('update_patient_profile', {
    p_patient_id: input.patientId,
    p_full_name: input.fullName,
    p_phone: input.phone,
    p_email: input.email,
    p_date_of_birth: input.dateOfBirth,
    p_gender: input.gender,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string };
}

export async function addPatientAdminNote(patientId: string, note: string): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('add_patient_admin_note', { p_patient_record_id: patientId, p_note: note });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string };
}

export async function addPatientContactLog(input: {
  patientId: string;
  channel: string;
  direction: 'inbound' | 'outbound';
  summary: string;
}): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('add_patient_contact_log', {
    p_patient_record_id: input.patientId,
    p_channel: input.channel,
    p_direction: input.direction,
    p_summary: input.summary,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string };
}

export async function submitPublicWaitlistRequest(input: {
  doctor: string;
  services: string[];
  fullName: string;
  phone: string;
  email: string | null;
  dateStart: string;
  dateEnd: string;
}): Promise<{ ok: boolean; code?: string; id?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('submit_waitlist_request', {
    p_doctor: input.doctor,
    p_services: input.services,
    p_full_name: input.fullName,
    p_phone: input.phone,
    p_email: input.email,
    p_preferred_date_start: input.dateStart,
    p_preferred_date_end: input.dateEnd,
    p_preferred_time_of_day: 'any',
    p_notes: null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string; id?: string };
}

export async function createStaffWaitlistRequest(input: {
  patientId: string;
  doctor: string;
  services: string[];
  dateStart: string | null;
  dateEnd: string | null;
  timeOfDay: 'any' | 'morning' | 'afternoon' | 'evening';
  notes: string;
}): Promise<{ ok: boolean; code?: string; id?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_create_waitlist_request', {
    p_patient_record_id: input.patientId,
    p_doctor: input.doctor,
    p_services: input.services,
    p_preferred_date_start: input.dateStart,
    p_preferred_date_end: input.dateEnd,
    p_preferred_time_of_day: input.timeOfDay,
    p_notes: input.notes,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string; id?: string };
}

export async function fetchStaffWaitlist(filters: {
  status: WaitlistStatus | 'all';
  doctor: string;
  service: string;
  query: string;
  page: number;
  pageSize?: number;
}): Promise<OperationResult<{ rows: WaitlistRequest[]; total: number }>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_list_waitlist_requests', {
    p_status: filters.status === 'all' ? null : filters.status,
    p_doctor: filters.doctor || null,
    p_service: filters.service || null,
    p_query: filters.query.trim() || null,
    p_limit: filters.pageSize ?? 20,
    p_offset: filters.page * (filters.pageSize ?? 20),
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const result = data as { ok: boolean; code?: string; rows: WaitlistRequest[]; total: number };
  return result.ok ? { ok: true, value: { rows: result.rows ?? [], total: result.total ?? 0 } } : { ok: false, code: result.code ?? 'unavailable' };
}

export async function updateStaffWaitlistStatus(input: {
  requestId: string;
  status: Exclude<WaitlistStatus, 'booked'>;
  offeredSlot?: string | null;
  contactChannel?: string;
  contactSummary?: string;
}): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_update_waitlist_status', {
    p_waitlist_id: input.requestId,
    p_status: input.status,
    p_offered_slot: input.offeredSlot ?? null,
    p_contact_channel: input.contactChannel ?? 'phone',
    p_contact_summary: input.contactSummary ?? null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string };
}

export async function markStaffWaitlistBooked(requestId: string, bookingReference: string): Promise<{ ok: boolean; code?: string }> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('staff_confirm_waitlist_booking', {
    p_waitlist_id: requestId,
    p_booking_reference: bookingReference.trim().toUpperCase(),
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  return data as { ok: boolean; code?: string };
}

export async function fetchClinicAnalytics(filters: {
  fromDate: string;
  toDate: string;
  doctor: string;
  service: string;
  status: string;
}): Promise<OperationResult<ClinicAnalytics>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const args = {
    p_from_date: filters.fromDate,
    p_to_date: filters.toDate,
    p_doctor: filters.doctor || null,
    p_service: filters.service || null,
    p_status: filters.status || null,
  };
  const [analytics, disruption] = await Promise.all([
    supabase.rpc('admin_clinic_analytics', args),
    supabase.rpc('admin_reschedule_required_analytics', args),
  ]);
  if (analytics.error || !analytics.data) return { ok: false, code: analytics.error?.code ?? 'unavailable' };
  if (disruption.error || !disruption.data) return { ok: false, code: disruption.error?.code ?? 'unavailable' };
  const result = analytics.data as ClinicAnalytics;
  const disruptionResult = disruption.data as {
    ok: boolean;
    code: string | null;
    date_range?: { from: string; to: string };
    reschedule_required?: number;
    daily?: Array<{ date: string; count: number }>;
  };
  if (!result.ok) return { ok: false, code: result.code ?? 'unavailable' };
  if (!disruptionResult.ok) return { ok: false, code: disruptionResult.code ?? 'unavailable' };
  if (
    disruptionResult.date_range?.from !== result.date_range.from ||
    disruptionResult.date_range?.to !== result.date_range.to
  ) return { ok: false, code: 'inconsistent_analytics_range' };
  const disruptedByDate = new Map((disruptionResult.daily ?? []).map((item) => [item.date, item.count]));
  return {
    ok: true,
    value: {
      ...result,
      summary: {
        ...result.summary,
        status_breakdown: { ...result.summary.status_breakdown, reschedule_required: disruptionResult.reschedule_required ?? 0 },
      },
      charts: {
        ...result.charts,
        daily_volume: result.charts.daily_volume.map((day) => ({
          ...day,
          reschedule_required: disruptedByDate.get(day.date) ?? 0,
        })),
      },
    },
  };
}

export async function fetchClinicAnalyticsPeriodComparison(filters: {
  fromDate: string;
  toDate: string;
  previousFromDate: string;
  previousToDate: string;
  doctor: string;
  service: string;
  status: string;
}): Promise<OperationResult<ClinicAnalyticsPeriodComparison>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('admin_analytics_period_comparison', {
    p_from_date: filters.fromDate,
    p_to_date: filters.toDate,
    p_previous_from_date: filters.previousFromDate,
    p_previous_to_date: filters.previousToDate,
    p_doctor: filters.doctor || null,
    p_service: filters.service || null,
    p_status: filters.status || null,
  });
  if (error || !data) return { ok: false, code: error?.code ?? 'unavailable' };
  const result = data as ClinicAnalyticsPeriodComparison;
  return result.ok ? { ok: true, value: result } : { ok: false, code: result.code ?? 'unavailable' };
}

// Issue #94: administrator-only KPI families for the analytics tabs. All
// aggregates are computed server-side; the browser never does KPI math.
// Receptionists (and any non-administrator role) are refused server-side.
export async function fetchClinicKpis(filters: {
  fromDate: string;
  toDate: string;
  doctor: string;
  service: string;
  status: string;
}): Promise<OperationResult<ClinicKpis>> {
  if (!supabase) return { ok: false, code: 'unavailable' };
  const { data, error } = await supabase.rpc('admin_kpi_analytics', {
    p_from_date: filters.fromDate,
    p_to_date: filters.toDate,
    p_doctor: filters.doctor || null,
    p_service: filters.service || null,
    p_status: filters.status || null,
  });
  if (error || !data) return { ok: false, code: 'unavailable' };
  const result = data as ClinicKpis;
  return result.ok ? { ok: true, value: result } : { ok: false, code: result.code ?? 'unavailable' };
}

export function cairoDateInputValue(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export function currentCairoMonthStart(date = new Date()): string {
  return `${cairoDateInputValue(date).slice(0, 7)}-01`;
}

