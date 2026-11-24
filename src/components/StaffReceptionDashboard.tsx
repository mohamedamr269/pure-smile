import { useCallback, useEffect, useRef, useState } from 'react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, type Catalog } from '../lib/onlineBooking';
import { fetchReceptionDashboard } from '../lib/clinicOperations';
import { analyticsDateRange, dailySeriesWithGaps, localizedCairoDate, type AnalyticsDatePreset } from '../lib/analyticsDashboard';
import AnalyticsDateFilter from './AnalyticsDateFilter';
import {
  receptionDashboardSummaryText,
  type ReceptionDashboard,
  type ReceptionDashboardStatus,
} from '../lib/receptionDashboard';
import { LatestRequest } from '../lib/latestRequest';

// Receptionist operational dashboard (issue #88): aggregate KPIs and charts
// only. The server seam never carries finance or admin analytics data, and
// the panel renders no patient contact columns — the roster still owns any
// per-appointment or per-patient read.
const STATUS_OPTIONS: ReceptionDashboardStatus[] = ['pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'];

const STATUS_STYLE: Record<ReceptionDashboardStatus, string> = {
  pending: 'bg-sky-100 text-sky-700',
  confirmed: 'bg-emerald-100 text-emerald-700',
  reschedule_required: 'bg-orange-100 text-orange-700',
  cancelled: 'bg-rose-100 text-rose-700',
  completed: 'bg-violet-100 text-violet-700',
};

const STATUS_BAR: Record<ReceptionDashboardStatus, string> = {
  pending: 'bg-sky-500',
  confirmed: 'bg-emerald-500',
  reschedule_required: 'bg-orange-500',
  cancelled: 'bg-rose-500',
  completed: 'bg-violet-500',
};

const statusLabel = (status: ReceptionDashboardStatus, language: 'ar' | 'en') =>
  bilingual(
    language,
    { pending: 'قيد الانتظار', confirmed: 'مؤكد', reschedule_required: 'يحتاج إعادة جدولة', cancelled: 'ملغي', completed: 'مكتمل' }[status],
    { pending: 'Pending', confirmed: 'Confirmed', reschedule_required: 'Reschedule required', cancelled: 'Cancelled', completed: 'Completed' }[status],
  );

export default function StaffReceptionDashboard({
  onOpenAppointments,
}: {
  onOpenAppointments?: (status: 'pending' | 'reschedule_required', fromDate: string, toDate: string) => void;
} = {}) {
  const { language } = useLanguage();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [datePreset, setDatePreset] = useState<AnalyticsDatePreset>('today');
  const [fromDate, setFromDate] = useState(() => analyticsDateRange('today').fromDate);
  const [toDate, setToDate] = useState(() => analyticsDateRange('today').toDate);
  const [doctor, setDoctor] = useState('');
  const [service, setService] = useState('');
  const [status, setStatus] = useState<ReceptionDashboardStatus | ''>('');
  const [report, setReport] = useState<ReceptionDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestVersion = useRef(new LatestRequest());

  useEffect(() => { void fetchBookingCatalog().then(setCatalog); }, []);

  const load = useCallback(async () => {
    const requestId = requestVersion.current.begin();
    if (!fromDate || !toDate || fromDate > toDate) {
      setReport(null);
      setLoading(false);
      setError(bilingual(language, 'تحقق من نطاق التاريخ.', 'Check the date range.'));
      return;
    }
    setLoading(true);
    setError('');
    let result;
    try {
      result = await fetchReceptionDashboard({ fromDate, toDate, doctor, service, status });
    } catch {
      if (!requestVersion.current.isCurrent(requestId)) return;
      setLoading(false);
      setError(bilingual(language, 'تعذر تحميل لوحة الاستقبال.', 'Could not load the reception dashboard.'));
      return;
    }
    if (!requestVersion.current.isCurrent(requestId)) return;
    setLoading(false);
    if (!result.ok) {
      setReport(null);
      setError(
        result.code === 'forbidden'
          ? bilingual(language, 'غير مصرح لك بعرض لوحة الاستقبال.', 'You are not authorized to view the reception dashboard.')
          : bilingual(language, 'تعذر تحميل لوحة الاستقبال. تحقق من النطاق وأعد المحاولة.', 'Could not load the reception dashboard. Check the range and try again.'),
      );
      return;
    }
    setReport(result.value);
  }, [doctor, fromDate, language, service, status, toDate]);

  useEffect(() => {
    const requests = requestVersion.current;
    void load();
    return () => { requests.invalidate(); };
  }, [load]);

  const statusTotal = report ? Object.values(report.summary.status_breakdown ?? {}).reduce((sum, count) => sum + Number(count ?? 0), 0) : 0;
  const maxDoctor = report ? Math.max(1, ...report.doctor_workload.map((d) => d.total)) : 1;
  const patientActivity = report ? dailySeriesWithGaps(report.patient_activity.per_day, report.date_range.from, report.date_range.to, 'date') : [];
  const maxActivityDay = Math.max(1, ...patientActivity.map((d) => (d.new_patients ?? 0) + (d.returning_patients ?? 0)));
  const sortedDoctorWorkload = [...(report?.doctor_workload ?? [])].sort((a, b) => b.total - a.total);

  const applyDatePreset = (preset: AnalyticsDatePreset) => {
    setDatePreset(preset);
    if (preset !== 'custom') {
      const range = analyticsDateRange(preset);
      setFromDate(range.fromDate);
      setToDate(range.toDate);
    }
  };

  const kpis: Array<{ key: string; labelAr: string; labelEn: string; value: number }> = report
    ? [
        { key: 'reception-kpi-total', labelAr: 'إجمالي المواعيد في الفترة', labelEn: 'Appointments in the period', value: report.summary.total_appointments },
        { key: 'reception-kpi-today', labelAr: 'مواعيد اليوم (القاهرة)', labelEn: 'Cairo-today appointments', value: report.summary.today },
        { key: 'reception-kpi-upcoming', labelAr: 'المواعيد القادمة النشطة', labelEn: 'Active upcoming visits', value: report.summary.upcoming },
        { key: 'reception-kpi-new', labelAr: 'مرضى جدد', labelEn: 'New patients', value: report.patient_activity.new_patients },
        { key: 'reception-kpi-returning', labelAr: 'مرضى زيارات متكررة', labelEn: 'Returning patients', value: report.patient_activity.returning_patients },
      ]
    : [];

  return (
    <div className="space-y-5" data-testid="reception-dashboard-panel">
      <header>
        <h3 className="font-bold text-lg text-neutral-900">
          {bilingual(language, 'لوحة الاستقبال التشغيلية', 'Reception operational dashboard')}
        </h3>
        <p className="text-xs text-neutral-500">
          {bilingual(
            language,
            'مؤشرات تشغيلية مجمعة للمواعيد والمرضى بتوقيت القاهرة. جهة الاطلاع على الإيرادات والمصروفات والتحليلات الكاملة تظل حصرية لمدير العيادة.',
            'Aggregate appointment and patient metrics on the Africa/Cairo clock. Revenue, expenses, and the full analytics report remain administrator-only.',
          )}
        </p>
      </header>

      {/* Filters: date window, doctor, service, and status all combine
          server-side; the panel never filters client-side history. */}
      <div className="grid sm:grid-cols-2 lg:grid-cols-6 gap-3 rounded-xl border border-neutral-200 p-4">
        <AnalyticsDateFilter
          language={language} preset={datePreset} fromDate={fromDate} toDate={toDate}
          onPresetChange={applyDatePreset}
          onFromDateChange={(value) => { setDatePreset('custom'); setFromDate(value); }}
          onToDateChange={(value) => { setDatePreset('custom'); setToDate(value); }}
          onRefresh={() => void load()} loading={loading}
          refreshLabel={bilingual(language, 'تحديث اللوحة', 'Refresh dashboard')}
        />
        <label className="text-xs">
          {bilingual(language, 'الطبيب', 'Doctor')}
          <select className="input-field mt-1" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
            <option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>
            {catalog?.doctors.map((d) => (
              <option key={d.slug} value={d.slug}>{language === 'ar' ? d.name_ar : d.name_en}</option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          {bilingual(language, 'الخدمة', 'Service')}
          <select className="input-field mt-1" value={service} onChange={(e) => setService(e.target.value)}>
            <option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>
            {catalog?.services.map((s) => (
              <option key={s.slug} value={s.slug}>{language === 'ar' ? s.name_ar : s.name_en}</option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          {bilingual(language, 'حالة الحجز', 'Appointment status')}
          <select className="input-field mt-1" value={status} onChange={(e) => setStatus(e.target.value as ReceptionDashboardStatus | '')}>
            <option value="">{bilingual(language, 'كل الحالات', 'All statuses')}</option>
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>{statusLabel(s, language)}</option>
            ))}
          </select>
        </label>
      </div>

      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {loading && (
        <p className="text-sm text-neutral-500" data-testid="reception-dashboard-loading">
          {bilingual(language, 'جارٍ تحميل المؤشرات التشغيلية...', 'Loading operational metrics...')}
        </p>
      )}

      {report && !loading && (
        <>
          {/* Accessible whole-summary: one screen-reader sentence covering
              every KPI so the aggregate meaning survives without the bars. */}
          <p className="sr-only" data-testid="reception-dashboard-summary">
            {receptionDashboardSummaryText(report, language)}
          </p>
          <p className="text-xs text-neutral-500">
            {bilingual(
              language,
              `الفترة: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · اليوم بتوقيت القاهرة: ${localizedCairoDate(report.cairo_today, language)}`,
              `Period: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · Cairo today: ${localizedCairoDate(report.cairo_today, language)}`,
            )}
          </p>

          <section className="grid gap-3 sm:grid-cols-2" aria-label={bilingual(language, 'أعمال تتطلب إجراء', 'Work requiring action')} data-testid="reception-priority-work">
            {(['pending', 'reschedule_required'] as const).map((priorityStatus) => {
              const value = Number(report.summary.status_breakdown?.[priorityStatus] ?? 0);
              return (
                <article key={priorityStatus} className={`flex items-center justify-between gap-3 rounded-xl border p-4 ${value > 0 ? STATUS_STYLE[priorityStatus] : 'border-neutral-200 bg-neutral-50 text-neutral-500'}`}>
                  <div>
                    <p className="text-xs">{priorityStatus === 'pending' ? bilingual(language, 'تأكيدات تنتظر المتابعة', 'Pending confirmations') : bilingual(language, 'مواعيد تحتاج إعادة جدولة', 'Appointments requiring rescheduling')}</p>
                    <strong className="text-2xl tabular-nums">{value}</strong>
                  </div>
                  <button type="button" className="btn-outline shrink-0 text-xs" onClick={() => onOpenAppointments?.(priorityStatus, report.date_range.from, report.date_range.to)}>
                    {bilingual(language, 'فتح قائمة المواعيد', 'Open appointments')}
                  </button>
                </article>
              );
            })}
          </section>

          {report.summary.total_appointments === 0 ? (
            <p className="rounded-xl border border-neutral-200 bg-neutral-50 p-6 text-center text-sm text-neutral-500" data-testid="reception-dashboard-empty">
              {bilingual(
                language,
                'لا توجد مواعيد ضمن هذه الفترة والفلاتر. عدّل النطاق أو أزل فلترًا.',
                'No appointments match this period and filters. Widen the range or clear a filter.',
              )}
            </p>
          ) : (
            <>
              {/* KPI cards */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {kpis.map((kpi) => (
                  <article
                    key={kpi.key}
                    className="rounded-xl bg-white border border-neutral-200 p-4"
                    aria-label={bilingual(language, kpi.labelAr, kpi.labelEn)}
                  >
                    <p className="text-xs text-neutral-500">{bilingual(language, kpi.labelAr, kpi.labelEn)}</p>
                    <strong className="text-lg" data-testid={kpi.key}>{kpi.value}</strong>
                  </article>
                ))}
              </div>

              {/* Issue #94: the non-financial KPI strip. Server-computed
                  pointers that mirror the administrator's KPI families
                  without any money field (see the strip doctrine). */}
              {report.kpi_strip && (
                <figure className="border border-neutral-200 rounded-xl p-4" data-testid="reception-kpi-strip">
                  <figcaption className="font-semibold text-sm mb-3">
                    {bilingual(language, 'مؤشرات الحضور وإعادة الحجز', 'Attendance and rebooking pointers')}
                  </figcaption>
                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    {([
                      ['strip-attendance-completed', 'زيارات مكتملة', 'Completed visits', report.kpi_strip.attendance.completed],
                      ['strip-attendance-resolved', 'الزيارات المحسومة', 'Resolved visits', report.kpi_strip.attendance.resolved_visits],
                      ['strip-attendance-followup', 'زيارات تتطلب متابعة', 'Visits requiring follow-up', report.kpi_strip.attendance.visits_requiring_followup],
                      ['strip-attendance-pre-visit', 'إلغاءات قبل الزيارة', 'Pre-visit cancellations', report.kpi_strip.attendance.pre_visit_cancellations],
                      ['strip-scheduling-pending', 'بانتظار التأكيد', 'Pending confirmations', report.kpi_strip.scheduling.pending_confirmations],
                      ['strip-scheduling-rescheduled', 'زيارات أعيد جدولتها', 'Rescheduled visits', report.kpi_strip.scheduling.rescheduled_visits],
                      ['strip-retention-anchors', 'مرتكزات إعادة الحجز', 'Rebooking anchors', report.kpi_strip.retention.rebooking_anchors],
                      ['strip-retention-rebooked-30', 'إعادة حجز خلال 30 يوماً', 'Rebooked within 30 days', report.kpi_strip.retention.rebooked_30],
                    ] as Array<[string, string, string, number]>).map(([key, labelAr, labelEn, value]) => (
                      <div key={key} className="rounded-lg bg-neutral-50 border border-neutral-100 p-3">
                        <dt className="text-neutral-500">{bilingual(language, labelAr, labelEn)}</dt>
                        <dd className="font-semibold text-sm mt-1" data-testid={key}>{value}</dd>
                      </div>
                    ))}
                  </dl>
                </figure>
              )}
              {/* Status breakdown bar chart with plain values beside each bar
                  and a real label on the figure for assistive technology. */}
              <figure className="border border-neutral-200 rounded-xl p-4" data-testid="reception-chart-status">
                <figcaption className="font-semibold text-sm mb-3">
                  {bilingual(language, 'حالات الحجوزات في الفترة', 'Appointment status breakdown')}
                </figcaption>
                <div className="space-y-2">
                  {STATUS_OPTIONS.map((s) => {
                    const count = Number(report.summary.status_breakdown?.[s] ?? 0);
                    const share = statusTotal > 0 ? Math.round((count / statusTotal) * 100) : 0;
                    return (
                      <div key={s} className="flex items-center gap-3 text-xs">
                        <span className={`px-2 py-0.5 rounded font-medium shrink-0 w-24 text-center ${STATUS_STYLE[s]}`}>
                          {statusLabel(s, language)}
                        </span>
                        <div className="flex-1 h-3 rounded bg-neutral-100 overflow-hidden" role="presentation">
                          <div className={`h-full ${STATUS_BAR[s]}`} style={{ width: `${share}%` }} />
                        </div>
                        <span className="w-16 text-end font-semibold">{count} <span className="text-neutral-500 font-normal">({share}%)</span></span>
                      </div>
                    );
                  })}
                </div>
              </figure>

              <div className="grid lg:grid-cols-2 gap-4">
                {/* Doctor workload */}
                <figure className="border border-neutral-200 rounded-xl p-4" data-testid="reception-chart-doctors">
                  <figcaption className="font-semibold text-sm mb-3">
                    {bilingual(language, 'حجم عمل الأطباء في الفترة', 'Doctor workload')}
                  </figcaption>
                  <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-neutral-600">
                    <li><span className="me-1 inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" aria-hidden />{statusLabel('confirmed', language)}</li>
                    <li><span className="me-1 inline-block h-2.5 w-2.5 rounded-sm bg-violet-500" aria-hidden />{statusLabel('completed', language)}</li>
                    <li><span className="me-1 inline-block h-2.5 w-2.5 rounded-sm bg-neutral-400" aria-hidden />{bilingual(language, 'حالات أخرى', 'Other statuses')}</li>
                  </ul>
                  {report.doctor_workload.length === 0 ? (
                    <p className="text-xs text-neutral-500">{bilingual(language, 'لا توجد مواعيد.', 'No appointments.')}</p>
                  ) : (
                    <ul className="space-y-3">
                      {sortedDoctorWorkload.map((d) => (
                        <li key={d.doctor_slug} className="text-xs">
                          <div className="flex justify-between mb-1">
                            <span>{language === 'ar' ? d.doctor_name_ar : d.doctor_name_en}</span>
                            <span className="font-semibold">
                              {d.total} · {statusLabel('confirmed', language)} {d.confirmed} · {statusLabel('completed', language)} {d.completed}
                            </span>
                          </div>
                          <div className="h-3 rounded bg-neutral-100 overflow-hidden flex" role="img" aria-label={bilingual(language, `الإجمالي ${d.total}، مؤكدة ${d.confirmed}، مكتملة ${d.completed}، حالات أخرى ${Math.max(0, d.total - d.confirmed - d.completed)}`, `${d.total} appointments total: ${d.confirmed} confirmed, ${d.completed} completed, ${Math.max(0, d.total - d.confirmed - d.completed)} other statuses`)}>
                            <div className="h-full bg-emerald-500" style={{ width: `${Math.round((d.confirmed / maxDoctor) * 100)}%` }} />
                            <div className="h-full bg-violet-500" style={{ width: `${Math.round((d.completed / maxDoctor) * 100)}%` }} />
                            <div className="h-full bg-neutral-400" style={{ width: `${Math.round((Math.max(0, d.total - d.confirmed - d.completed) / maxDoctor) * 100)}%` }} />
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </figure>

                {/* New / returning patient activity per day */}
                <figure className="border border-neutral-200 rounded-xl p-4" data-testid="reception-chart-activity">
                  <figcaption className="font-semibold text-sm mb-3">
                    {bilingual(language, 'نشاط المرضى الجدد والمتكررين حسب اليوم', 'New / returning patient activity by day')}
                  </figcaption>
                  <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-neutral-600">
                    <li><span className="me-1 inline-block h-2.5 w-2.5 rounded-sm bg-sky-500" aria-hidden />{bilingual(language, 'جدد', 'New')}</li>
                    <li><span className="me-1 inline-block h-2.5 w-2.5 rounded-sm bg-violet-500" aria-hidden />{bilingual(language, 'متكررون', 'Returning')}</li>
                  </ul>
                  {patientActivity.length === 0 ? (
                    <p className="text-xs text-neutral-500">{bilingual(language, 'لا يوجد نشاط مرضى.', 'No patient activity.')}</p>
                  ) : (
                    <ul className="space-y-3 max-h-64 overflow-y-auto">
                      {patientActivity.map((day) => (
                        <li key={day.date} className="text-xs">
                          <div className="flex justify-between mb-1">
                            <span className="font-medium">{localizedCairoDate(day.date, language)}</span>
                            {day.new_patients == null || day.returning_patients == null
                              ? <span className="text-neutral-500">{bilingual(language, 'لا توجد ملاحظة', 'No observation')}</span>
                              : <span>{bilingual(language, 'جديد', 'New')} {day.new_patients} · {bilingual(language, 'متكرر', 'Returning')} {day.returning_patients} · {bilingual(language, 'الإجمالي', 'Total')} {day.new_patients + day.returning_patients}</span>}
                          </div>
                          {day.new_patients == null || day.returning_patients == null
                            ? <p className="h-3 rounded border border-dashed border-neutral-300" aria-hidden />
                            : <div className="h-3 rounded bg-neutral-100 overflow-hidden flex" role="img" aria-label={`${day.new_patients} ${bilingual(language, 'جديد', 'new')}, ${day.returning_patients} ${bilingual(language, 'متكرر', 'returning')}`}>
                              <div className="h-full bg-sky-500" style={{ width: `${Math.round((day.new_patients / maxActivityDay) * 100)}%` }} />
                              <div className="h-full bg-violet-500" style={{ width: `${Math.round((day.returning_patients / maxActivityDay) * 100)}%` }} />
                            </div>}
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="mt-3 text-[11px] text-neutral-500">
                    {bilingual(
                      language,
                      '«جديد» = أول زيارة للسجل في هذا اليوم؛ «متكرر» = كان له زيارة سابقة.',
                      '"New" = the first-ever visit falls on that day; "returning" = the patient visited before.',
                    )}
                  </p>
                </figure>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
