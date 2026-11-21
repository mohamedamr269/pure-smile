// Pure domain logic for the receptionist operational dashboard (issue #88).
// No React, no network imports — directly runnable under the Node 22 test
// runner, exactly like the patient-records helpers.
//
// The dashboard reads ONLY aggregate operational metrics through the
// server-side `reception_operational_dashboard` RPC seam: attendance counts
// on the Africa/Cairo clock, a status breakdown, doctor workload, and
// new/returning patient activity. The shape below intentionally has NO
// revenue, expense, net, ledger, or admin analytics fields — those stay
// administrator-only (issues #49 and #52) and are never part of this seam.

export type ReceptionDashboardStatus = 'pending' | 'confirmed' | 'reschedule_required' | 'cancelled' | 'completed';

export type ReceptionDashboardFilters = {
  /** Cairo local dates (YYYY-MM-DD). The server defaults to today + 7 days. */
  fromDate: string;
  toDate: string;
  /** Doctor slug; empty string means every doctor. */
  doctor: string;
  /** Service slug; empty string means every service. */
  service: string;
  /** Empty string means every status. */
  status: ReceptionDashboardStatus | '';
};

export type ReceptionDoctorWorkloadRow = {
  doctor_slug: string;
  doctor_name_ar: string | null;
  doctor_name_en: string | null;
  total: number;
  confirmed: number;
  completed: number;
};

export type ReceptionPatientActivityDay = {
  date: string;
  new_patients: number;
  returning_patients: number;
};

export type ReceptionKpiStrip = {
  // Attendance pointers keep the RESOLVED-denominator semantics of the
  // administrator KPI seam (issue #94): cancellations on future dates are
  // pre-visit cancellations and never enter the resolved denominator.
  attendance: {
    completed: number;
    resolved_visits: number;
    /** Past-date cancellations: missed visits that need follow-up. */
    visits_requiring_followup: number;
    pre_visit_cancellations: number;
  };
  scheduling: {
    pending_confirmations: number;
    /** Visits that were successfully rescheduled within the window. */
    rescheduled_visits: number;
  };
  retention: {
    /** Patients with a completed visit in the window (rebooking anchors). */
    rebooking_anchors: number;
    /** Anchors followed by another completed visit within 30 days. */
    rebooked_30: number;
  };
};

export type ReceptionDashboard = {
  ok: boolean;
  code: string | null;
  date_range: { from: string; to: string };
  /** Today in Africa/Cairo at response time. */
  cairo_today: string;
  filters: { doctor: string | null; service: string | null; status: string | null };
  summary: {
    total_appointments: number;
    /** Appointments whose Cairo date IS today, any status. */
    today: number;
    /** Pending, confirmed, or awaiting-reschedule visits from today onward. */
    upcoming: number;
    unique_patients: number;
    status_breakdown: Record<string, number>;
  };
  doctor_workload: ReceptionDoctorWorkloadRow[];
  patient_activity: {
    /** Patients whose first-ever visit falls inside the window. */
    new_patients: number;
    /** Patients visiting again after an earlier visit. */
    returning_patients: number;
    per_day: ReceptionPatientActivityDay[];
  };
  // Issue #94: additive, non-financial strip. Optional so older payloads and
  // unit fixtures without the migration keep rendering. It must never gain
  // money fields — the finance vocabulary stays administrator-only.
  kpi_strip?: ReceptionKpiStrip;
};

/** One-line plain-text summary of the dashboard for assistive technology. */
export function receptionDashboardSummaryText(
  report: ReceptionDashboard,
  language: 'ar' | 'en',
): string {
  const m = (ar: string, en: string) => (language === 'ar' ? ar : en);
  const statuses = report.summary.status_breakdown ?? {};
  const parts: string[] = [
    m(
      `إجمالي المواعيد في الفترة: ${report.summary.total_appointments}`,
      `Appointments in the period: ${report.summary.total_appointments}`,
    ),
    m(
      `مواعيد اليوم بتوقيت القاهرة (${report.cairo_today}): ${report.summary.today}`,
      `Cairo-today appointments (${report.cairo_today}): ${report.summary.today}`,
    ),
    m(
      `المواعيد القادمة النشطة: ${report.summary.upcoming}`,
      `Active upcoming visits: ${report.summary.upcoming}`,
    ),
    m(
      `حالات الحجوزات: قيد الانتظار ${statuses.pending ?? 0}، مؤكد ${statuses.confirmed ?? 0}، يحتاج إعادة جدولة ${statuses.reschedule_required ?? 0}، ملغي ${statuses.cancelled ?? 0}، مكتمل ${statuses.completed ?? 0}`,
      `Status breakdown: pending ${statuses.pending ?? 0}, confirmed ${statuses.confirmed ?? 0}, reschedule required ${statuses.reschedule_required ?? 0}, cancelled ${statuses.cancelled ?? 0}, completed ${statuses.completed ?? 0}`,
    ),
    m(
      `المرضى الجدد: ${report.patient_activity.new_patients}`,
      `New patients: ${report.patient_activity.new_patients}`,
    ),
    m(
      `مرضى زيارات متكررة: ${report.patient_activity.returning_patients}`,
      `Returning patients: ${report.patient_activity.returning_patients}`,
    ),
  ];
  return parts.join(m('؛ ', '. '));
}
