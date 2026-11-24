import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, type Catalog } from '../lib/onlineBooking';
import { cairoDateInputValue, currentCairoMonthStart, exportClinicAnalytics, fetchClinicAnalytics, fetchClinicAnalyticsPeriodComparison, fetchClinicKpis, type ClinicAnalytics, type ClinicAnalyticsPeriodComparison, type ClinicKpis } from '../lib/clinicOperations';
import { LatestRequest } from '../lib/latestRequest';
import { analyticsDateRange, completeDailySeries, localizedCairoDate, previousEquivalentDateRange, type AnalyticsDatePreset } from '../lib/analyticsDashboard';
import AnalyticsDateFilter from './AnalyticsDateFilter';
import { BarChart, DonutChart, LineChart, type ChartSeries, type DonutSlice } from './ChartKit';

// Distinct chart palettes: booked value always violet (saved snapshot money),
// ledger amounts always emerald/rose/blue — never the same hue as booked.
const COLOR_BOOKED = '#8b5cf6';
const COLOR_LEDGER_REVENUE = '#10b98a';
const COLOR_LEDGER_EXPENSE = '#f43f5e';
const COLOR_LEDGER_NET = '#00a3f1';

// One shared status color map (no positional copies).
const STATUS_COLORS: Record<string, string> = {
  pending: '#0ea5e9',
  confirmed: '#10b981',
  completed: '#8b5cf6',
  cancelled: '#f43f5e',
  reschedule_required: '#f97316',
};
const STATUS_KEYS = ['confirmed', 'completed', 'cancelled', 'pending', 'reschedule_required'] as const;
type StatusKey = typeof STATUS_KEYS[number];

// Issue #94: the administrator KPI families, one tab each. Every family is
// computed server-side by `admin_kpi_analytics` and consumed verbatim here.
const KPI_TABS = ['attendance', 'retention', 'utilization', 'money', 'operations'] as const;
type KpiTabKey = typeof KPI_TABS[number];

// Short weekday names for the busiest-slot operations panel (0 = Sunday).
const WEEKDAY_LABELS: Record<number, { ar: string; en: string }> = {
  0: { ar: 'الأحد', en: 'Sunday' },
  1: { ar: 'الاثنين', en: 'Monday' },
  2: { ar: 'الثلاثاء', en: 'Tuesday' },
  3: { ar: 'الأربعاء', en: 'Wednesday' },
  4: { ar: 'الخميس', en: 'Thursday' },
  5: { ar: 'الجمعة', en: 'Friday' },
  6: { ar: 'السبت', en: 'Saturday' },
};

export default function AdminAnalyticsPanel() {
  const { language } = useLanguage();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [datePreset, setDatePreset] = useState<AnalyticsDatePreset>('thisMonth');
  const [fromDate, setFromDate] = useState(currentCairoMonthStart());
  const [toDate, setToDate] = useState(cairoDateInputValue());
  const [doctor, setDoctor] = useState('');
  const [service, setService] = useState('');
  const [status, setStatus] = useState('');
  const [chartDrilldown, setChartDrilldown] = useState<{ doctor?: string; service?: string; status?: string } | null>(null);
  const [report, setReport] = useState<ClinicAnalytics | null>(null);
  const [comparison, setComparison] = useState<ClinicAnalyticsPeriodComparison | null>(null);
  const [comparisonError, setComparisonError] = useState(false);
  // Issue #94: the KPI families live behind their own tabs, loaded from the
  // same filters in parallel with the chart report.
  const [kpis, setKpis] = useState<ClinicKpis | null>(null);
  const [kpiError, setKpiError] = useState('');
  const [kpiTab, setKpiTab] = useState<KpiTabKey>('attendance');
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const requestVersion = useRef(new LatestRequest());
  const activeDoctor = chartDrilldown?.doctor ?? doctor;
  const activeService = chartDrilldown?.service ?? service;
  const activeStatus = chartDrilldown?.status ?? status;

  useEffect(() => { void fetchBookingCatalog().then(setCatalog); }, []);
  const load = useCallback(async () => {
    const requestId = requestVersion.current.begin();
    if (!fromDate || !toDate || fromDate > toDate) {
      setReport(null);
      setLoading(false);
      setError(bilingual(language, 'تحقق من نطاق التاريخ.', 'Check the date range.'));
      return;
    }
    setLoading(true); setError(''); setReport(null); setComparison(null); setComparisonError(false); setKpis(null); setKpiError('');
    const previousRange = previousEquivalentDateRange(fromDate, toDate);
    let result, kpiResult, comparisonResult;
    try {
      [result, kpiResult, comparisonResult] = await Promise.all([
        fetchClinicAnalytics({ fromDate, toDate, doctor: activeDoctor, service: activeService, status: activeStatus }),
        activeStatus === 'reschedule_required'
          ? Promise.resolve({ ok: false as const, code: 'status_not_supported' })
          : fetchClinicKpis({ fromDate, toDate, doctor: activeDoctor, service: activeService, status: activeStatus }),
        previousRange
          ? fetchClinicAnalyticsPeriodComparison({
              fromDate, toDate, previousFromDate: previousRange.fromDate, previousToDate: previousRange.toDate,
              doctor: activeDoctor, service: activeService, status: activeStatus,
            })
          : Promise.resolve({ ok: false as const, code: 'invalid_date_range' }),
      ]);
    } catch {
      if (!requestVersion.current.isCurrent(requestId)) return;
      setLoading(false);
      setError(bilingual(language, 'تعذر تحميل التقرير. تأكد من صلاحية الأدمن ونطاق التاريخ.', 'Could not load report. Check administrator access and date range.'));
      return;
    }
    if (!requestVersion.current.isCurrent(requestId)) return;
    setLoading(false);
    if (!result.ok) { setReport(null); setKpis(null); setError(bilingual(language, 'تعذر تحميل التقرير. تأكد من صلاحية الأدمن ونطاق التاريخ.', 'Could not load report. Check administrator access and date range.')); return; }
    setReport(result.value);
    if (comparisonResult.ok) setComparison(comparisonResult.value);
    else setComparisonError(true);
    // Independent availability: a KPI refusal (or older stack) keeps the
    // charts above working and reports the tabs as unavailable.
    if (kpiResult.ok) {
      setKpis(kpiResult.value);
    } else if (activeStatus === 'reschedule_required') {
      setKpiError(bilingual(language, 'تفصيل مؤشرات الأداء لا يدعم هذه الحالة؛ يظل مخطط المواعيد المتأثرة متاحًا أعلاه.', 'KPI family breakdown does not support this status; the disrupted appointment chart remains available above.'));
    } else {
      setKpiError(bilingual(language, 'تعذر تحميل مؤشرات الأداء لهذا النطاق.', 'Could not load the KPI families for this range.'));
    }
  }, [activeDoctor, activeService, activeStatus, fromDate, language, toDate]);

  useEffect(() => {
    const requests = requestVersion.current;
    void load();
    return () => { requests.invalidate(); };
  }, [load]);
  const applyDatePreset = (preset: AnalyticsDatePreset) => {
    setDatePreset(preset);
    if (preset !== 'custom') {
      const range = analyticsDateRange(preset);
      setFromDate(range.fromDate);
      setToDate(range.toDate);
    }
  };
  const exportReport = async (format: 'pdf' | 'xlsx') => {
    if (!report) return;
    setExporting(true); setError('');
    try { await exportClinicAnalytics(format, report, language); }
    catch { setError(bilingual(language, 'تعذر إنشاء الملف. اسمح بالنوافذ المنبثقة أو أعد المحاولة.', 'Could not create file. Allow popups or try again.')); }
    finally { setExporting(false); }
  };
  // Delegating to the module-level KPI formatters keeps a single source of
  // truth for money/count/percent formatting across the panel's cards and
  // the issue #94 KPI tabs.
  const money = (amount: number) => kpiMoney(language, amount);
  const moneyCompact = (amount: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { style: 'currency', currency: 'EGP', notation: 'compact', maximumFractionDigits: 1 }).format(amount);
  const count = (value: number) => kpiCount(language, value);
  const countCompact = (value: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
  const dailyVolumeRows = report ? completeDailySeries(report.charts.daily_volume, report.date_range.from, report.date_range.to, 'date') : [];
  const bookedValueRows = report ? completeDailySeries(report.charts.booked_value_daily, report.date_range.from, report.date_range.to, 'date') : [];

  const statusLabel = (key: string) => ({
    confirmed: bilingual(language, 'مؤكد', 'Confirmed'),
    completed: bilingual(language, 'مكتمل', 'Completed'),
    cancelled: bilingual(language, 'ملغي', 'Cancelled'),
    pending: bilingual(language, 'قيد الانتظار', 'Pending'),
    reschedule_required: bilingual(language, 'يحتاج إعادة جدولة', 'Reschedule required'),
  }[key] ?? key);

  // Top-clamp helper for wide categorical charts: both the bars and the
  // exact-value table read the same slice, and the caption says "top N".
  const topRows = <Row extends { service_slug: string }>(rows: Row[]): Row[] => rows.slice(0, 12);

  return <div className="space-y-5" data-testid="admin-analytics-panel">
    <header><h3 className="font-bold text-lg">{bilingual(language, 'تحليلات العيادة والتقارير', 'Clinic analytics and reports')}</h3><p className="text-xs text-neutral-500">{bilingual(language, 'الرسوم البيانية تفعل الفلاتر: نطاق تاريخ القاهرة، الطبيب، الخدمة، وحالة الحجز. القيمة المحفوظة للحجوزات تُقرأ من أسعار وقت الحجز المحفوظة فقط، بينما الإيرادات والمصروفات والصافي تُقرأ من قيود الدفتر المسجلة فقط.', 'Charts respond to the filters: Cairo date range, doctor, service, and appointment status. Booked value reads only the saved appointment-time price snapshots, while revenue, expenses, and net read only from the recorded finance ledger.')}</p></header>
    <div className="grid sm:grid-cols-2 lg:grid-cols-6 gap-3 rounded-xl border border-neutral-200 p-4">
      <AnalyticsDateFilter
        language={language} preset={datePreset} fromDate={fromDate} toDate={toDate}
        onPresetChange={applyDatePreset}
        onFromDateChange={(value) => { setDatePreset('custom'); setFromDate(value); }}
        onToDateChange={(value) => { setDatePreset('custom'); setToDate(value); }}
        onRefresh={() => void load()} loading={loading}
        refreshLabel={bilingual(language, 'تحديث التقرير', 'Refresh report')}
      />
      <label className="text-xs">{bilingual(language, 'الطبيب', 'Doctor')}<select className="input-field mt-1" value={activeDoctor} onChange={(event) => { setDoctor(event.target.value); setChartDrilldown((current) => current ? { ...current, doctor: undefined } : current); }}><option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>{catalog?.doctors.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'الخدمة', 'Service')}<select className="input-field mt-1" value={activeService} onChange={(event) => { setService(event.target.value); setChartDrilldown((current) => current ? { ...current, service: undefined } : current); }}><option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>{catalog?.services.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'حالة الحجز', 'Appointment status')}<select className="input-field mt-1" value={activeStatus} onChange={(event) => { setStatus(event.target.value); setChartDrilldown((current) => current ? { ...current, status: undefined } : current); }}><option value="">{bilingual(language, 'كل الحالات', 'All statuses')}</option><option value="confirmed">{bilingual(language, 'مؤكد', 'Confirmed')}</option><option value="completed">{bilingual(language, 'مكتمل', 'Completed')}</option><option value="cancelled">{bilingual(language, 'ملغي', 'Cancelled')}</option><option value="pending">{bilingual(language, 'قيد الانتظار', 'Pending')}</option><option value="reschedule_required">{bilingual(language, 'يحتاج إعادة جدولة', 'Reschedule required')}</option></select></label>
    </div>
    {chartDrilldown && Object.values(chartDrilldown).some(Boolean) && <button type="button" className="btn-outline text-xs" onClick={() => setChartDrilldown(null)}>
      {bilingual(language, 'مسح تحديد الرسم مع الاحتفاظ بالفترة', 'Clear chart selection (keep date range)')}
    </button>}
    <div className="flex flex-wrap gap-2"><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('pdf')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير PDF', 'Export PDF')}</button><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('xlsx')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير Excel', 'Export Excel')}</button></div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {loading && <p className="text-sm text-neutral-500" aria-live="polite">{bilingual(language, 'جارٍ حساب التقرير...', 'Calculating report...')}</p>}
    {report && <>
      <p className="text-xs text-neutral-500">{bilingual(language, `الفترة: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · القاهرة · ج.م`, `Period: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · Cairo · EGP`)}</p>

      {comparison && <section className="rounded-xl border border-neutral-200 p-4" data-testid="admin-period-comparison">
        <h4 className="mb-1 text-sm font-semibold">{bilingual(language, 'مقارنة بالفترة السابقة المماثلة', 'Compared with the previous equivalent period')}</h4>
        <p className="mb-3 text-xs text-neutral-500">{bilingual(language, `${localizedCairoDate(comparison.current_range.from, language)} – ${localizedCairoDate(comparison.current_range.to, language)} مقابل ${localizedCairoDate(comparison.previous_range.from, language)} – ${localizedCairoDate(comparison.previous_range.to, language)} · القاهرة`, `${localizedCairoDate(comparison.current_range.from, language)} – ${localizedCairoDate(comparison.current_range.to, language)} vs ${localizedCairoDate(comparison.previous_range.from, language)} – ${localizedCairoDate(comparison.previous_range.to, language)} · Cairo`)}</p>
        <div className="overflow-x-auto"><table className="w-full min-w-96 text-xs"><thead><tr>
          <th className="text-start">{bilingual(language, 'المؤشر', 'Metric')}</th>
          <th className="text-start">{bilingual(language, 'الفترة المختارة', 'Selected period')}</th>
          <th className="text-start">{bilingual(language, 'الفترة السابقة', 'Previous period')}</th>
        </tr></thead><tbody>{([
          ['appointments', bilingual(language, 'المواعيد', 'Appointments'), count(comparison.current.appointments), count(comparison.previous.appointments)],
          ['patients', bilingual(language, 'المرضى الفريدون', 'Unique patients'), count(comparison.current.unique_patients), count(comparison.previous.unique_patients)],
          ['booked', bilingual(language, 'قيمة الحجوزات المحفوظة · ليست إيراداً', 'Saved booked value · not revenue'), money(comparison.current.booked_value), money(comparison.previous.booked_value)],
          ['revenue', bilingual(language, 'الإيراد المسجل في الدفتر', 'Recorded ledger revenue'), money(comparison.current.recorded_revenue), money(comparison.previous.recorded_revenue)],
          ['expenses', bilingual(language, 'المصروف المسجل في الدفتر', 'Recorded ledger expenses'), money(comparison.current.recorded_expenses), money(comparison.previous.recorded_expenses)],
          ['net', bilingual(language, 'الصافي المسجل في الدفتر', 'Recorded ledger net'), money(comparison.current.recorded_net), money(comparison.previous.recorded_net)],
        ] as Array<[string, string, string, string]>).map(([key, label, current, previous]) => <tr key={key}>
          <th scope="row" className="py-1 text-start font-medium">{label}</th><td className="py-1">{current}</td><td className="py-1">{previous}</td>
        </tr>)}</tbody></table></div>
      </section>}
      {!comparison && comparisonError && <p className="text-xs text-amber-700" role="note">{bilingual(language, 'تعذرت مقارنة الفترة السابقة؛ بقية التحليلات متاحة.', 'The previous-period comparison is unavailable; the rest of analytics remains available.')}</p>}

      {/* Issue #94: the KPI tabs — five server-computed families sharing the
          report's filters. Every number below comes from the
          `admin_kpi_analytics` payload; the browser renders, never computes. */}
      {kpis && <section className="border border-neutral-200 rounded-xl p-4" data-testid="admin-kpi-tabs">
        <div className="flex flex-wrap gap-1 mb-4" role="tablist" aria-label={bilingual(language, 'تبويبات مؤشرات الأداء', 'KPI family tabs')}>
          {KPI_TABS.map((tab) => (
            <button key={tab} role="tab" aria-selected={kpiTab === tab}
              className={kpiTab === tab ? 'btn-primary text-xs' : 'btn-outline text-xs'}
              onClick={() => setKpiTab(tab)}>
              {{
                attendance: bilingual(language, 'الحضور', 'Attendance'),
                retention: bilingual(language, 'الاحتفاظ', 'Retention'),
                utilization: bilingual(language, 'الاستفادة من المواعيد', 'Utilization'),
                money: bilingual(language, 'الحركة المالية', 'Booked value & finance'),
                operations: bilingual(language, 'إيقاع التشغيل', 'Operations'),
              }[tab]}
            </button>
          ))}
        </div>
        {kpiTab === 'attendance' && <AdminKpiAttendance key="attendance" kpis={kpis} />}
        {kpiTab === 'retention' && <AdminKpiRetention key="retention" kpis={kpis} />}
        {kpiTab === 'utilization' && <AdminKpiUtilization key="utilization" kpis={kpis} />}
        {kpiTab === 'money' && <AdminKpiMoney key="money" kpis={kpis} />}
        {kpiTab === 'operations' && <AdminKpiOperations key="operations" kpis={kpis} />}
      </section>}
      {!kpis && !loading && kpiError && <p role="alert" className="text-sm text-amber-700">{kpiError}</p>}
      {/* Issue #87: the booked value and ledger cards carry their own hue and
          wording — booked value is never presented as collected revenue. */}
      <div className="grid sm:grid-cols-2 lg:grid-cols-6 gap-3">
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'الحجوزات', 'Appointments')}</p><strong className="text-lg">{count(report.summary.total_appointments)}</strong></article>
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'المرضى الفريدون', 'Unique patients')}</p><strong className="text-lg">{count(report.summary.unique_patients)}</strong></article>
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'قيمة الحجوزات المحفوظة', 'Saved booked value')}</p><strong className="text-lg">{money(report.booked_value.total_booked)}</strong><span className="mt-1 block w-fit rounded-full bg-violet-100 text-violet-800 px-2 py-0.5 text-[10px]">{bilingual(language, 'قيمة وقت الحجز — ليست إيراداً', 'Booked at reservation — not revenue')}</span></article>
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'الإيرادات المسجلة', 'Recorded ledger revenue')}</p><strong className="text-lg">{money(report.finance.total_revenue)}</strong><span className="mt-1 block w-fit rounded-full bg-emerald-100 text-emerald-800 px-2 py-0.5 text-[10px]">{bilingual(language, 'قيود دفتر مسجلة', 'Recorded ledger entries')}</span></article>
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'المصروفات المسجلة', 'Recorded ledger expenses')}</p><strong className="text-lg">{money(report.finance.total_expenses)}</strong><span className="mt-1 block w-fit rounded-full bg-emerald-100 text-emerald-800 px-2 py-0.5 text-[10px]">{bilingual(language, 'قيود دفتر مسجلة', 'Recorded ledger entries')}</span></article>
        <article className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{bilingual(language, 'الصافي المسجل', 'Recorded net')}</p><strong className="text-lg">{money(report.finance.net_income)}</strong><span className="mt-1 block w-fit rounded-full bg-emerald-100 text-emerald-800 px-2 py-0.5 text-[10px]">{bilingual(language, 'قيود دفتر مسجلة', 'Recorded ledger entries')}</span></article>
      </div>
      {report.booked_value.unpriced_appointments > 0 && <p className="text-xs text-amber-700">{bilingual(language, `${count(report.booked_value.unpriced_appointments)} موعد بلا سعر محفوظ (محجوز قبل #85 أو خدمة غير مسعّرة) يظهر كقيمة صفر ولا يُستعاد سعره من كتالوج اليوم.`, `${count(report.booked_value.unpriced_appointments)} appointment(s) without a saved price (booked before #85 or unpriced services) count as zero and are never re-quoted from today's catalog.`)}</p>}

      <div className="grid lg:grid-cols-2 gap-4">
        <section className="border border-neutral-200 rounded-xl p-4 lg:col-span-2" data-testid="admin-chart-status-trend">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'حجم الحجوزات اليومي حسب الحالة', 'Daily appointment volume by status')}</h4>
          <p className="text-xs text-neutral-500 mb-2">{bilingual(language, 'يتفاعل مع كل الفلاتر.', 'Responds to every filter.')}</p>
          <LineChart
            categories={dailyVolumeRows.map((day) => localizedCairoDate(day.date, language))}
            series={STATUS_KEYS.map((key: StatusKey): ChartSeries => ({
              key,
              label: statusLabel(key),
              color: STATUS_COLORS[key],
              values: dailyVolumeRows.map((day) => Number(day[key] ?? 0)),
            }))}
            formatValue={count}
            tableCaption={bilingual(language, 'قيم دقيقة — حجم الحجوزات اليومي', 'Exact values — daily appointment volume')}
            ariaLabel={bilingual(language, 'رسم الخط: حجم الحجوزات اليومي حسب الحالة', 'Line chart: daily appointment volume by status')}
            rangeBrush
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'توزيع حالات الحجوزات', 'Appointment status breakdown')}</h4>
          <p className="text-xs text-neutral-500 mb-2">{bilingual(language, 'يتفاعل مع فلتر الطبيب والخدمة والتاريخ.', 'Responds to the doctor, service, and date filters.')}</p>
          <DonutChart
            slices={Object.entries(report.summary.status_breakdown).map(([key, value]): DonutSlice => ({
              key,
              label: statusLabel(key),
              value: Number(value),
              color: STATUS_COLORS[key] ?? '#9ca3af',
            }))}
            formatValue={count}
            tableCaption={bilingual(language, 'قيم دقيقة — توزيع الحالات', 'Exact values — status breakdown')}
            ariaLabel={bilingual(language, 'رسم دائري: توزيع حالات الحجوزات', 'Donut chart: appointment status breakdown')}
            onSliceSelect={(key) => setChartDrilldown((current) => ({ ...current, status: key }))}
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'القيمة المحفوظة للحجوزات يومياً', 'Saved booked value per day')}</h4>
          <p className="text-xs text-amber-700 mb-2">{bilingual(language, 'مجموع أسعار وقت الحجز المحفوظة — مختلف عن القيود المسجلة في الدفتر؛ الزيارة المطابقة تُحتسب بقيمتها الكاملة المحفوظة.', 'Sum of saved booking-time prices — distinct from recorded ledger amounts; a matching visit contributes its full saved visit total.')}</p>
          <LineChart
            categories={bookedValueRows.map((day) => localizedCairoDate(day.date, language))}
            series={[{ key: 'booked_total', label: bilingual(language, 'القيمة المحفوظة', 'Saved booked value'), color: COLOR_BOOKED, values: bookedValueRows.map((day) => day.booked_total) }]}
            formatValue={moneyCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — القيمة المحفوظة يومياً', 'Exact values — daily saved booked value')}
            ariaLabel={bilingual(language, 'رسم الخط: القيمة المحفوظة للحجوزات يومياً', 'Line chart: daily saved booked value')}
            rangeBrush
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'القيمة المحفوظة حسب الطبيب', 'Saved booked value by doctor')}</h4>
          <p className="text-xs text-amber-700 mb-2">{bilingual(language, 'من أسعار وقت الحجز المحفوظة، لا من كتالوج اليوم.', 'From saved booking-time prices, not from today\'s catalog.')}</p>
          <BarChart
            categories={report.charts.doctor_performance.map((doctorRow) => language === 'ar' ? doctorRow.doctor_name_ar : doctorRow.doctor_name_en)}
            series={[{ key: 'booked_total', label: bilingual(language, 'القيمة المحفوظة', 'Saved booked value'), color: COLOR_BOOKED, values: report.charts.doctor_performance.map((doctorRow) => doctorRow.booked_total) }]}
            formatValue={moneyCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — القيمة المحفوظة حسب الطبيب', 'Exact values — saved booked value by doctor')}
            ariaLabel={bilingual(language, 'رسم أعمدة: القيمة المحفوظة حسب الطبيب', 'Bar chart: saved booked value by doctor')}
          />
        </section>
      </div>

      <div className="grid lg:grid-cols-2 gap-4">
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'أداء الأطباء', 'Doctor performance')}</h4>
          <p className="text-xs text-neutral-500 mb-2">{bilingual(language, 'عدد المواعيد مقابل الزيارات المكتملة.', 'Appointments versus completed visits.')}</p>
          <BarChart
            categories={report.charts.doctor_performance.map((doctorRow) => language === 'ar' ? doctorRow.doctor_name_ar : doctorRow.doctor_name_en)}
            series={[
              { key: 'appointment_count', label: bilingual(language, 'المواعيد', 'Appointments'), color: STATUS_COLORS.confirmed, values: report.charts.doctor_performance.map((doctorRow) => doctorRow.appointment_count) },
              { key: 'completed_count', label: bilingual(language, 'الزيارات المكتملة', 'Completed visits'), color: STATUS_COLORS.completed, values: report.charts.doctor_performance.map((doctorRow) => doctorRow.completed_count) },
            ]}
            formatValue={count}
            tableCaption={bilingual(language, 'قيم دقيقة — أداء الأطباء', 'Exact values — doctor performance')}
            ariaLabel={bilingual(language, 'رسم أعمدة: أداء الأطباء', 'Bar chart: doctor performance')}
            onCategorySelect={(index) => setChartDrilldown((current) => ({ ...current, doctor: report.charts.doctor_performance[index]?.doctor_slug }))}
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'الخدمات المطلوبة', 'Requested service volume')}</h4>
          <p className="text-xs text-neutral-500 mb-2">{bilingual(language, 'يتفاعل مع كل الفلاتر.', 'Responds to every filter.')}</p>
          <BarChart
            categories={topRows(report.service_volumes).map((serviceRow) => language === 'ar' ? serviceRow.service_name_ar : serviceRow.service_name_en)}
            series={[{ key: 'volume', label: bilingual(language, 'عدد الطلبات', 'Requested volume'), color: STATUS_COLORS.confirmed, values: topRows(report.service_volumes).map((serviceRow) => serviceRow.volume) }]}
            formatValue={countCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — أعلى 12 خدمة مطلوبة', 'Exact values — top 12 requested services')}
            ariaLabel={bilingual(language, 'رسم أعمدة: الخدمات المطلوبة', 'Bar chart: requested service volume')}
            onCategorySelect={(index) => setChartDrilldown((current) => ({ ...current, service: topRows(report.service_volumes)[index]?.service_slug }))}
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'القيمة المحفوظة حسب الخدمة', 'Saved booked value by service')}</h4>
          <p className="text-xs text-amber-700 mb-2">{bilingual(language, 'من أسعار بنود وقت الحجز المحفوظة (الإصدار #85).', 'From saved appointment-service line-item prices (issue #85).')}</p>
          <BarChart
            categories={topRows(report.charts.service_booked_value).map((serviceRow) => language === 'ar' ? serviceRow.service_name_ar : serviceRow.service_name_en)}
            series={[{ key: 'booked_total', label: bilingual(language, 'القيمة المحفوظة', 'Saved booked value'), color: COLOR_BOOKED, values: topRows(report.charts.service_booked_value).map((serviceRow) => serviceRow.booked_total) }]}
            formatValue={moneyCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — أعلى 12 خدمة بالقيمة المحفوظة', 'Exact values — top 12 services by saved booked value')}
            ariaLabel={bilingual(language, 'رسم أعمدة: القيمة المحفوظة حسب الخدمة', 'Bar chart: saved booked value by service')}
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'دفتر الحسابات الشهري (ج.م)', 'Monthly finance ledger (EGP)')}</h4>
          <p className="text-xs text-emerald-700 mb-2">{report.finance.filter_note ?? bilingual(language, 'قيود دفتر مسجلة فقط — تتبع نطاق التاريخ، لا فلاتر الطبيب أو الخدمة لا الحالة.', 'Recorded ledger entries only — they follow the date range, not the doctor, service, or status filters.')}</p>
          <BarChart
            categories={report.finance.monthly_ledger.map((month) => month.month)}
            series={[
              { key: 'revenue', label: bilingual(language, 'الإيراد المسجل', 'Recorded revenue'), color: COLOR_LEDGER_REVENUE, values: report.finance.monthly_ledger.map((month) => month.revenue) },
              { key: 'expenses', label: bilingual(language, 'المصروف المسجل', 'Recorded expenses'), color: COLOR_LEDGER_EXPENSE, values: report.finance.monthly_ledger.map((month) => month.expenses) },
              { key: 'net', label: bilingual(language, 'الصافي المسجل', 'Recorded net'), color: COLOR_LEDGER_NET, values: report.finance.monthly_ledger.map((month) => month.net) },
            ]}
            formatValue={moneyCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — الدفتر الشهري', 'Exact values — monthly ledger')}
            ariaLabel={bilingual(language, 'رسم أعمدة: دفتر الحسابات الشهري', 'Bar chart: monthly finance ledger')}
          />
        </section>
      </div>

      <section className="border border-neutral-200 rounded-xl p-4">
        <h4 className="font-semibold text-sm mb-2">{bilingual(language, 'الدفتر اليومي (قيود مسجلة)', 'Daily ledger (recorded entries)')}</h4>
        <p className="mb-2 text-xs text-emerald-700">{bilingual(language, 'يعكس القيود المسجلة فقط؛ لا يُستنتج من أسعار الحجز المحفوظة.', 'Reflected recorded entries only; never inferred from the saved booking prices.')}</p>
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr><th className="text-start">{bilingual(language, 'التاريخ', 'Date')}</th><th className="text-start">{bilingual(language, 'الإيراد', 'Revenue')}</th><th className="text-start">{bilingual(language, 'المصروف', 'Expenses')}</th><th className="text-start">{bilingual(language, 'الصافي', 'Net')}</th></tr></thead><tbody>{report.finance.daily_ledger.map((item) => <tr key={item.date}><td>{localizedCairoDate(item.date, language)}</td><td>{money(item.revenue)}</td><td>{money(item.expenses)}</td><td>{money(item.net)}</td></tr>)}</tbody><tfoot><tr className="border-t font-semibold"><th scope="row" className="py-2 text-start">{bilingual(language, 'الإجمالي للفترة', 'Period total')}</th><td>{money(report.finance.total_revenue)}</td><td>{money(report.finance.total_expenses)}</td><td>{money(report.finance.net_income)}</td></tr></tfoot></table></div>
      </section>
      <p className="text-xs text-neutral-500">{bilingual(language, 'القيمة المحفوظة للحجوزات تتبع كل الفلاتر؛ قيود الدفتر تتبع نطاق التاريخ فقط.', 'Booked value follows every filter; ledger entries follow the date range only.')}</p>
    </>}
  </div>;
}

// ---------------------------------------------------------------------------
// Issue #94: the five KPI family panels. Each renders the
// `admin_kpi_analytics` payload verbatim — the browser formats values, it
// never computes aggregates. Server-side rates arrive rounded (4 dp) with
// null meaning "empty denominator", rendered as an em dash.
// ---------------------------------------------------------------------------

// Formatting helpers shared by the main panel's cards and the KPI tabs
// (single source of truth; percent/null doctrine lives in kpiPercent).
const kpiMoney = (language: 'ar' | 'en', amount: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { style: 'currency', currency: 'EGP', maximumFractionDigits: 2 }).format(amount);
const kpiCount = (language: 'ar' | 'en', value: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 0 }).format(value);
const kpiPercent = (rate: number | null) => (rate === null ? '—' : `${(rate * 100).toFixed(1)}%`);
const EMPTY = '—';

type KpiPanelProps = { kpis: ClinicKpis };

const KpiStat = ({ labelAr, labelEn, value, hintAr, hintEn }: { labelAr: string; labelEn: string; value: string; hintAr?: string; hintEn?: string }) => {
  const { language } = useLanguage();
  return (
    <article className="rounded-lg bg-white border border-neutral-200 p-3">
      <p className="text-xs text-neutral-500">{bilingual(language, labelAr, labelEn)}</p>
      <strong className="text-lg block">{value}</strong>
      {(hintAr || hintEn) && <span className="mt-1 block text-[10px] text-neutral-400">{bilingual(language, hintAr ?? '', hintEn ?? '')}</span>}
    </article>
  );
};

const KpiTable = ({ headAr, headEn, body }: { headAr: string[]; headEn: string[]; body: Array<Array<string | number | null>> }) => {
  const { language } = useLanguage();
  const head = language === 'ar' ? headAr : headEn;
  return (
    <div className="overflow-x-auto mt-3">
      <table className="w-full text-xs">
        <thead><tr>{head.map((h) => <th key={h} className="text-start px-2 py-1 border-b border-neutral-200">{h}</th>)}</tr></thead>
        <tbody>
          {body.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => <td key={j} className={`px-2 py-1 text-start ${j === 0 ? 'font-medium' : ''}`}>{cell === null ? EMPTY : cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

function AdminKpiAttendance({ kpis }: KpiPanelProps) {
  const { language } = useLanguage();
  const a = kpis.kpis.attendance;
  return <section data-testid="admin-kpi-attendance">
    <p className="text-xs text-neutral-500 mb-3">{bilingual(language, 'كل رقم هنا محسوب على الخادم. "الزيارات المحسومة" = المكتملة + الإلغاءات التي فات موعدها؛ إلغاءات المستقبل لا تدخل المقام وتُعرض بعددها.', 'Every number is server-computed. "Resolved visits" = completed + cancellations whose date has passed; future-date cancellations never enter the denominator and are reported on their own.')}</p>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <KpiStat labelAr="الزيارات المكتملة" labelEn="Completed visits" value={kpiCount(language, a.counts.completed)} />
      <KpiStat labelAr="الزيارات المحسومة (المقام)" labelEn="Resolved visits (denominator)" value={kpiCount(language, a.resolved_visits)} />
      <KpiStat labelAr="لم يحضر (فات موعده)" labelEn="No-show (date passed)" value={kpiCount(language, a.no_show)} />
      <KpiStat labelAr="إلغاء قبل الزيارة (خارج المقام)" labelEn="Pre-visit cancellations (excluded)" value={kpiCount(language, a.pre_visit_cancellations)} />
    </div>
    <div className="grid sm:grid-cols-2 gap-3 mb-4">
      <KpiStat labelAr="نسبة الحضور" labelEn="Attendance rate" value={kpiPercent(a.attendance_rate)} hintAr="مكتملة ÷ محسومة" hintEn="completed ÷ resolved" />
      <KpiStat labelAr="نسبة عدم الحضور" labelEn="No-show rate" value={kpiPercent(a.no_show_rate)} hintAr="لم يحضر ÷ محسومة" hintEn="no-show ÷ resolved" />
    </div>
    <KpiTable
      headAr={['الطبيب', 'مكتملة', 'لم يحضر', 'محسومة', 'نسبة الحضور']}
      headEn={['Doctor', 'Completed', 'No-show', 'Resolved', 'Attendance']}
      body={a.per_doctor.map((row): Array<string | number | null> => [
        language === 'ar' ? row.doctor_name_ar : row.doctor_name_en,
        row.completed,
        row.no_show,
        row.resolved_visits,
        kpiPercent(row.attendance_rate),
      ])}
    />
  </section>;
}

function AdminKpiRetention({ kpis }: KpiPanelProps) {
  const { language } = useLanguage();
  const r = kpis.kpis.retention;
  return <section data-testid="admin-kpi-retention">
    <p className="text-xs text-neutral-500 mb-3">{bilingual(language, 'الاحتفاظ يتبع هوية المريض المركبة (سجل المريض القابل لإعادة الاستخدام، وإلا هاتف الحجز). عدّاد الانتظار للطلبات المُنشأة في النطاق: يطبَّق فلترا الطبيب والخدمة فقط.', 'Retention follows the composite patient identity (reusable patient record, else booking phone). Waitlist counts entries created in the range: doctor and service filters apply, status does not.')}</p>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <KpiStat labelAr="مرضى جدد" labelEn="New patients" value={kpiCount(language, r.new_patients)} hintAr="أول زيارة لهم ضمن النطاق" hintEn="first-ever visit inside the range" />
      <KpiStat labelAr="مرضى عائدون" labelEn="Returning patients" value={kpiCount(language, r.returning_patients)} hintAr="لديهم زيارة سابقة قبل النطاق" hintEn="visited before the range" />
    </div>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <KpiStat labelAr="مرتكزات إعادة الحجز" labelEn="Rebooking anchors" value={kpiCount(language, r.rebooking_anchors)} hintAr="زيارات مكتملة في النطاق" hintEn="completed visits in the range" />
      <KpiStat labelAr="أعادوا الحجز خلال 30 يوماً" labelEn="Rebooked within 30 days" value={kpiCount(language, r.rebooked_30)} />
      <KpiStat labelAr="أعادوا الحجز خلال 90 يوماً" labelEn="Rebooked within 90 days" value={kpiCount(language, r.rebooked_90)} />
    </div>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
      <KpiStat labelAr="طلبات انتظار مُنشأة" labelEn="Waitlist created" value={kpiCount(language, r.waitlist_created)} />
      <KpiStat labelAr="تحولت إلى حجوزات" labelEn="Converted to bookings" value={kpiCount(language, r.waitlist_booked)} />
      <KpiStat labelAr="لا تزال بانتظار" labelEn="Still waiting" value={kpiCount(language, r.waitlist_waiting)} />
      <KpiStat labelAr="نسبة التحويل" labelEn="Conversion rate" value={kpiPercent(r.waitlist_conversion_rate)} hintAr="مُحوّلة ÷ مُنشأة" hintEn="converted ÷ created" />
    </div>
  </section>;
}

function AdminKpiUtilization({ kpis }: KpiPanelProps) {
  const { language } = useLanguage();
  const u = kpis.kpis.utilization;
  return <section data-testid="admin-kpi-utilization">
    <p className="text-xs text-neutral-500 mb-3">{bilingual(language, 'دقائق النشر تقرأ من نوافذ العمل التي يحترمها محرك الحجز: استثناء التاريخ يحل النوافذ الأسبوعية بالكامل، و"مغلق" ينشر صفراً. الدقائق المحجوزة تُلخّص الحجوزات غير الملغاة المثبتة بوقت (نطاق الطبيب + التاريخ فقط، خيار موثق لهذه القضية).', 'Published minutes read the windows the booking engine honors: a date exception fully replaces the weekly windows and a closed day publishes zero. Booked minutes sum anchored, non-cancelled reservations (doctor + date scope only — a documented #94 choice).')}</p>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <KpiStat labelAr="دقائق منشورة" labelEn="Published minutes" value={kpiCount(language, u.published_minutes)} />
      <KpiStat labelAr="دقائق محجوزة" labelEn="Booked minutes" value={kpiCount(language, Math.round(u.booked_minutes))} />
      <KpiStat labelAr="أيام مغلقة" labelEn="Closed days" value={kpiCount(language, u.closed_days)} />
      <KpiStat labelAr="نسبة الاستفادة" labelEn="Utilization rate" value={kpiPercent(u.utilization_rate)} hintAr="محجوزة ÷ منشورة" hintEn="booked ÷ published" />
    </div>
    <KpiTable
      headAr={['الطبيب', 'منشورة (د)', 'محجوزة (د)', 'نسبة الاستفادة']}
      headEn={['Doctor', 'Published (min)', 'Booked (min)', 'Utilization']}
      body={u.per_doctor.map((row): Array<string | number | null> => [
        language === 'ar' ? row.doctor_name_ar : row.doctor_name_en,
        kpiCount(language, row.published_minutes),
        kpiCount(language, Math.round(row.booked_minutes)),
        kpiPercent(row.utilization_rate),
      ])}
    />
  </section>;
}

function AdminKpiMoney({ kpis }: KpiPanelProps) {
  const { language } = useLanguage();
  const m = kpis.kpis.money;
  return <section data-testid="admin-kpi-money">
    <p className="text-xs text-amber-700 mb-3">{bilingual(language, 'عائلتان ماليتان منفصلتان دائماً: أسعار وقت الحجز المحفوظة لا تختلط بقيود الدفتر المسجلة أبداً، والمال بالجنيه المصري فقط. تعديل الكتالوج بعد الحجز لا يحرّك شيئاً.', 'The two sanctioned money families stay separated: saved appointment-time snapshots are never mixed with the audited ledger, and money is EGP-only. Catalog edits after booking move nothing.')}</p>
    <div className="grid lg:grid-cols-2 gap-4">
      <fieldset className="border border-violet-200 rounded-lg p-3">
        <legend className="text-xs font-semibold px-1 text-violet-800">{bilingual(language, 'من أسعار وقت الحجز المحفوظة (#85)', 'Saved booking-time snapshots (#85)')}</legend>
        <div className="grid sm:grid-cols-2 gap-3">
          <KpiStat labelAr="قيمة الحجوزات المحفوظة" labelEn="Saved booked value" value={kpiMoney(language, m.snapshots.booked_total)} hintAr="ليست إيراداً محصّلاً" hintEn="not collected revenue" />
          <KpiStat labelAr="قيمة الزيارة المتوسطة" labelEn="Average visit value" value={m.snapshots.avg_visit_value_egp === null ? EMPTY : kpiMoney(language, m.snapshots.avg_visit_value_egp)} hintAr={`${kpiCount(language, m.snapshots.avg_visit_count)} زيارة مسعّرة`} hintEn={`${kpiCount(language, m.snapshots.avg_visit_count)} priced visits`} />
          <KpiStat labelAr="موعد مسعّر" labelEn="Priced appointments" value={kpiCount(language, m.snapshots.priced_appointments)} />
          <KpiStat labelAr="بلا سعر محفوظ" labelEn="Unpriced" value={kpiCount(language, m.snapshots.unpriced_appointments)} hintAr="تُعدّ صفراً ولا يُستعاد سعرها" hintEn="counts as zero, never re-quoted" />
        </div>
      </fieldset>
      <fieldset className="border border-emerald-200 rounded-lg p-3">
        <legend className="text-xs font-semibold px-1 text-emerald-800">{bilingual(language, 'من الدفتر المسجل (ADR-0005)', 'From the audited ledger (ADR-0005)')}</legend>
        <div className="grid sm:grid-cols-2 gap-3">
          <KpiStat labelAr="الإيراد المسجل" labelEn="Recorded revenue" value={kpiMoney(language, m.ledger.revenue)} />
          <KpiStat labelAr="المصروف المسجل" labelEn="Recorded expenses" value={kpiMoney(language, m.ledger.expenses)} />
          <KpiStat labelAr="الصافي المسجل" labelEn="Recorded net" value={kpiMoney(language, m.ledger.net)} />
        </div>
        <p className="text-[10px] text-neutral-500 mt-2">{m.ledger.filter_note ?? bilingual(language, 'قيود الدفتر تتبع نطاق التاريخ فقط — فلاتر الطبيب والخدمة والحالة تنطبق على مقاييس المواعيد.', 'Ledger amounts follow the date range only; doctor, service, and status filters apply to the appointment metrics.')}</p>
      </fieldset>
    </div>
  </section>;
}

function AdminKpiOperations({ kpis }: KpiPanelProps) {
  const { language } = useLanguage();
  const o = kpis.kpis.operations;
  const weekdayLabel = o.busiest_weekday?.weekday == null ? null : WEEKDAY_LABELS[o.busiest_weekday.weekday];
  const hourLabel = o.busiest_hour?.hour == null ? null : `${String(o.busiest_hour.hour).padStart(2, '0')}:00`;
  return <section data-testid="admin-kpi-operations">
    <p className="text-xs text-neutral-500 mb-3">{bilingual(language, 'إيقاع التشغيل: متوسط الفارق الزمني (من الحجز إلى الموعد)، أعداد إعادة الجدولة من المسارين (الطاقم ورابط المريض)، أكثر يوم وساعة إشغالاً، ومصائر إشعارات التذكير وطلبات التقييم.', 'Operational cadence: average lead time (booking to visit), reschedule counts from both paths (staff and patient link), busiest weekday and hour, and the delivery outcomes of reminders and feedback requests.')}</p>
    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <KpiStat labelAr="متوسط الفارق الزمني" labelEn="Average lead time" value={o.lead.avg_lead_days === null ? EMPTY : `${o.lead.avg_lead_days} ${bilingual(language, 'يوم', 'days')}`} hintAr={`${kpiCount(language, o.lead.count)} موعد مثبت بوقت`} hintEn={`${kpiCount(language, o.lead.count)} anchored visits`} />
      <KpiStat labelAr="إعادة جدولة (مجموع)" labelEn="Reschedules (total)" value={kpiCount(language, o.reschedule.count)} hintAr={`${kpiCount(language, o.reschedule.visits)} زيارة متأثرة`} hintEn={`${kpiCount(language, o.reschedule.visits)} visits affected`} />
      <KpiStat labelAr="أكثر يوم إشغالاً" labelEn="Busiest weekday" value={weekdayLabel ? (language === 'ar' ? weekdayLabel.ar : weekdayLabel.en) : EMPTY} hintAr={o.busiest_weekday?.count == null ? undefined : `${kpiCount(language, o.busiest_weekday.count)} موعد`} hintEn={o.busiest_weekday?.count == null ? undefined : `${kpiCount(language, o.busiest_weekday.count)} visits`} />
      <KpiStat labelAr="أكثر ساعة إشغالاً (القاهرة)" labelEn="Busiest hour (Cairo)" value={hourLabel ?? EMPTY} hintAr={o.busiest_hour?.count == null ? undefined : `${kpiCount(language, o.busiest_hour.count)} موعد`} hintEn={o.busiest_hour?.count == null ? undefined : `${kpiCount(language, o.busiest_hour.count)} visits`} />
    </div>
    <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3">
      <KpiStat labelAr="إشعار بانتظار الإرسال" labelEn="Pending" value={kpiCount(language, o.notifications.pending)} />
      <KpiStat labelAr="قيد الإرسال" labelEn="Sending" value={kpiCount(language, o.notifications.sending)} />
      <KpiStat labelAr="أُرسلت" labelEn="Sent" value={kpiCount(language, o.notifications.sent)} />
      <KpiStat labelAr="أُلغيت" labelEn="Cancelled" value={kpiCount(language, o.notifications.cancelled)} />
      <KpiStat labelAr="فشلت" labelEn="Failed" value={kpiCount(language, o.notifications.failed)} />
    </div>
  </section>;
}
