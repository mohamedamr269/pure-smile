// Pure bilingual summary text for the copilot's administrator finance and
// analytics tools (issue #187). No React, no network — directly runnable
// under the Node test runner, exactly like the feedback/reception dashboard
// summary helpers. Both texts only restate figures that the server-calculated
// `admin_clinic_analytics` and `admin_kpi_analytics` RPC payloads already
// contain; they never compute new authoritative totals.
import type { ClinicAnalytics, ClinicKpis } from './clinicOperations';

const egp = (amount: number, language: 'ar' | 'en'): string =>
  language === 'ar' ? `${amount.toLocaleString('ar-EG')} ج.م` : `${amount.toLocaleString('en-US')} EGP`;

const pct = (rate: number | null, language: 'ar' | 'en'): string => {
  if (rate === null || rate === undefined) return language === 'ar' ? 'غير متاح' : 'not available';
  return language === 'ar' ? `${(rate * 100).toLocaleString('ar-EG')}٪` : `${(rate * 100).toFixed(1)}%`;
};

/** One-paragraph finance summary for the `summarize_admin_finance` tool.
 *  Keeps the two amount families visibly separate: recorded ledger entries
 *  (ADR-0005) versus booked appointment price snapshots (#85). */
export function adminFinanceSummaryText(
  report: ClinicAnalytics,
  language: 'ar' | 'en',
): string {
  const m = (ar: string, en: string) => (language === 'ar' ? ar : en);
  const { finance, booked_value, date_range } = report;
  const parts: string[] = [
    m(
      `تحليلات المالية من ${date_range.from} إلى ${date_range.to}:`,
      `Administrator finance ${date_range.from} to ${date_range.to}:`,
    ),
    m(
      `الإيرادات المسجلة ${egp(finance.total_revenue, language)} والمصروفات ${egp(finance.total_expenses, language)} وصافي ${egp(finance.net_income, language)} من قيود دفتر الحسابات.`,
      `recorded ledger revenue ${egp(finance.total_revenue, language)}, expenses ${egp(finance.total_expenses, language)}, net ${egp(finance.net_income, language)}.`,
    ),
    m(
      `قيمة المواعيد المحجوزة من لقطات الأسعار ${egp(booked_value.total_booked, language)} (${booked_value.unpriced_appointments} موعدًا بدون سعر مسجل) — وهي مصدر منفصل لا يُخلط بقيود الدفتر.`,
      `booked appointment value from price snapshots ${egp(booked_value.total_booked, language)} (${booked_value.unpriced_appointments} unpriced appointments) — a separate source never mixed with the ledger.`,
    ),
  ];
  const filterNote = finance.filter_note;
  if (filterNote) parts.push(m(`ملاحظة نطاق قيود الدفتر: ${filterNote}.`, `Ledger filter note: ${filterNote}.`));
  const bookedNote = booked_value.note;
  if (bookedNote) parts.push(m(`ملاحظة نطاق قيمة الحجوزات: ${bookedNote}.`, `Booked-value filter note: ${bookedNote}.`));
  parts.push(m('أرقام محسوبة على الخادم ولا تتضمن تفاصيل تعريف المرضى.', 'Figures are server-calculated and contain no patient-identifying details.'));
  return parts.join(' ');
}

/** One-paragraph KPI summary for the `summarize_admin_kpis` tool. Money is
 *  reported as the two distinct families the RPC returns: snapshots (#85)
 *  and ledger (ADR-0005). */
export function adminKpiSummaryText(
  report: ClinicKpis,
  language: 'ar' | 'en',
): string {
  const m = (ar: string, en: string) => (language === 'ar' ? ar : en);
  const { attendance, utilization, money } = report.kpis;
  const { date_range } = report;
  const parts: string[] = [
    m(
      `مؤشرات الإدارة من ${date_range.from} إلى ${date_range.to}:`,
      `Administrator KPIs ${date_range.from} to ${date_range.to}:`,
    ),
    m(
      `زيارات مكتملة الحسم ${attendance.resolved_visits.toLocaleString(language === 'ar' ? 'ar-EG' : 'en-US')} بنسبة حضور ${pct(attendance.attendance_rate, language)} وعدم حضور ${pct(attendance.no_show_rate, language)}.`,
      `${attendance.resolved_visits.toLocaleString('en-US')} resolved visits, attendance ${pct(attendance.attendance_rate, language)}, no-show ${pct(attendance.no_show_rate, language)}.`,
    ),
    m(
      `استغلال الساعات ${pct(utilization.utilization_rate, language)}.`,
      `Schedule utilization ${pct(utilization.utilization_rate, language)}.`,
    ),
    m(
      `قيمة المواعيد المحجوزة (لقطات الأسعار) ${egp(money.snapshots.booked_total, language)} مقابل إيرادات قيود الدفتر ${egp(money.ledger.revenue, language)} وصافي ${egp(money.ledger.net, language)} — عائلتان منفصلتان.`,
      `booked appointment value (price snapshots) ${egp(money.snapshots.booked_total, language)} versus recorded ledger revenue ${egp(money.ledger.revenue, language)}, net ${egp(money.ledger.net, language)} — two distinct families.`,
    ),
  ];
  const filterNote = money.ledger.filter_note;
  if (filterNote) parts.push(m(`ملاحظة نطاق قيود الدفتر: ${filterNote}.`, `Ledger filter note: ${filterNote}.`));
  const retention = report.kpis.retention;
  const operations = report.kpis.operations;
  parts.push(m(
    `الإعادة خلال ٣٠ يومًا ${retention.rebooked_30} وخلال ٩٠ يومًا ${retention.rebooked_90}، وتحويل قائمة الانتظار ${pct(retention.waitlist_conversion_rate, language)}، ومتوسط زمن الحجز المسبق ${operations.lead.avg_lead_days ?? 'غير متاح'} يومًا.`,
    `30-day rebooking ${retention.rebooked_30}, 90-day ${retention.rebooked_90}, waitlist conversion ${pct(retention.waitlist_conversion_rate, language)}, average lead time ${operations.lead.avg_lead_days ?? 'not available'} days.`,
  ));
  parts.push(m('أرقام محسوبة على الخادم ولا تتضمن تفاصيل تعريف المرضى.', 'Figures are server-calculated and contain no patient-identifying details.'));
  return parts.join(' ');
}
