import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Loader2, RefreshCw } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, type Catalog } from '../lib/onlineBooking';
import { cairoDateInputValue, currentCairoMonthStart, exportClinicAnalytics, fetchClinicAnalytics, type ClinicAnalytics } from '../lib/clinicOperations';
import { LatestRequest } from '../lib/latestRequest';
import { BarChart, DonutChart, LineChart, type ChartSeries, type DonutSlice } from './ChartKit';

// Distinct chart palettes: booked value always violet (saved snapshot money),
// ledger amounts always emerald/rose/blue — never the same hue as booked.
const COLOR_BOOKED = '#8b5cf6';
const COLOR_LEDGER_REVENUE = '#10b98a';
const COLOR_LEDGER_EXPENSE = '#f43f5e';
const COLOR_LEDGER_NET = '#00a3f1';

// One shared status color map (no positional copies).
const STATUS_COLORS: Record<string, string> = {
  confirmed: '#00a3f1',
  completed: '#10b98a',
  cancelled: '#f43f5e',
  pending: '#f59e0b',
};
const STATUS_KEYS = ['confirmed', 'completed', 'cancelled', 'pending'] as const;
type StatusKey = typeof STATUS_KEYS[number];

export default function AdminAnalyticsPanel() {
  const { language } = useLanguage();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [fromDate, setFromDate] = useState(currentCairoMonthStart());
  const [toDate, setToDate] = useState(cairoDateInputValue());
  const [doctor, setDoctor] = useState('');
  const [service, setService] = useState('');
  const [status, setStatus] = useState('');
  const [report, setReport] = useState<ClinicAnalytics | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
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
    setLoading(true); setError(''); setReport(null);
    let result;
    try {
      result = await fetchClinicAnalytics({ fromDate, toDate, doctor, service, status });
    } catch {
      if (!requestVersion.current.isCurrent(requestId)) return;
      setLoading(false);
      setError(bilingual(language, 'تعذر تحميل التقرير. تأكد من صلاحية الأدمن ونطاق التاريخ.', 'Could not load report. Check administrator access and date range.'));
      return;
    }
    if (!requestVersion.current.isCurrent(requestId)) return;
    setLoading(false);
    if (!result.ok) { setReport(null); setError(bilingual(language, 'تعذر تحميل التقرير. تأكد من صلاحية الأدمن ونطاق التاريخ.', 'Could not load report. Check administrator access and date range.')); return; }
    setReport(result.value);
  }, [doctor, fromDate, language, service, status, toDate]);

  useEffect(() => {
    const requests = requestVersion.current;
    void load();
    return () => { requests.invalidate(); };
  }, [load]);
  const exportReport = async (format: 'pdf' | 'xlsx') => {
    if (!report) return;
    setExporting(true); setError('');
    try { await exportClinicAnalytics(format, report, language); }
    catch { setError(bilingual(language, 'تعذر إنشاء الملف. اسمح بالنوافذ المنبثقة أو أعد المحاولة.', 'Could not create file. Allow popups or try again.')); }
    finally { setExporting(false); }
  };
  const money = (amount: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { style: 'currency', currency: 'EGP', maximumFractionDigits: 2 }).format(amount);
  const moneyCompact = (amount: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { style: 'currency', currency: 'EGP', notation: 'compact', maximumFractionDigits: 1 }).format(amount);
  const count = (value: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 0 }).format(value);
  const countCompact = (value: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { notation: 'compact', maximumFractionDigits: 1 }).format(value);

  const statusLabel = (key: string) => ({
    confirmed: bilingual(language, 'مؤكد', 'Confirmed'),
    completed: bilingual(language, 'مكتمل', 'Completed'),
    cancelled: bilingual(language, 'ملغي', 'Cancelled'),
    pending: bilingual(language, 'قيد الانتظار', 'Pending'),
  }[key] ?? key);

  // Top-clamp helper for wide categorical charts: both the bars and the
  // exact-value table read the same slice, and the caption says "top N".
  const topRows = <Row extends { service_slug: string }>(rows: Row[]): Row[] => rows.slice(0, 12);

  return <div className="space-y-5" data-testid="admin-analytics-panel">
    <header><h3 className="font-bold text-lg">{bilingual(language, 'تحليلات العيادة والتقارير', 'Clinic analytics and reports')}</h3><p className="text-xs text-neutral-500">{bilingual(language, 'الرسوم البيانية تفعل الفلاتر: نطاق تاريخ القاهرة، الطبيب، الخدمة، وحالة الحجز. القيمة المحفوظة للحجوزات تُقرأ من أسعار وقت الحجز المحفوظة فقط، بينما الإيرادات والمصروفات والصافي تُقرأ من قيود الدفتر المسجلة فقط.', 'Charts respond to the filters: Cairo date range, doctor, service, and appointment status. Booked value reads only the saved appointment-time price snapshots, while revenue, expenses, and net read only from the recorded finance ledger.')}</p></header>
    <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3 rounded-xl border border-neutral-200 p-4">
      <label className="text-xs">{bilingual(language, 'من تاريخ القاهرة', 'From date (Cairo)')}<input type="date" className="input-field mt-1" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
      <label className="text-xs">{bilingual(language, 'إلى تاريخ القاهرة', 'Through date (Cairo)')}<input type="date" className="input-field mt-1" min={fromDate} value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
      <label className="text-xs">{bilingual(language, 'الطبيب', 'Doctor')}<select className="input-field mt-1" value={doctor} onChange={(event) => setDoctor(event.target.value)}><option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>{catalog?.doctors.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'الخدمة', 'Service')}<select className="input-field mt-1" value={service} onChange={(event) => setService(event.target.value)}><option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>{catalog?.services.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'حالة الحجز', 'Appointment status')}<select className="input-field mt-1" value={status} onChange={(event) => setStatus(event.target.value)}><option value="">{bilingual(language, 'كل الحالات', 'All statuses')}</option><option value="confirmed">{bilingual(language, 'مؤكد', 'Confirmed')}</option><option value="completed">{bilingual(language, 'مكتمل', 'Completed')}</option><option value="cancelled">{bilingual(language, 'ملغي', 'Cancelled')}</option><option value="pending">{bilingual(language, 'قيد الانتظار', 'Pending')}</option></select></label>
    </div>
    <div className="flex flex-wrap gap-2"><button className="btn-outline text-xs" disabled={loading} onClick={() => void load()}>{loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}{bilingual(language, 'تحديث التقرير', 'Refresh report')}</button><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('pdf')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير PDF', 'Export PDF')}</button><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('xlsx')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير Excel', 'Export Excel')}</button></div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {loading && <p className="text-sm text-neutral-500" aria-live="polite">{bilingual(language, 'جارٍ حساب التقرير...', 'Calculating report...')}</p>}
    {report && <>
      <p className="text-xs text-neutral-500">{bilingual(language, `الفترة: ${report.date_range.from} – ${report.date_range.to} · القاهرة · ج.م`, `Period: ${report.date_range.from} – ${report.date_range.to} · Cairo · EGP`)}</p>
      // Issue #87: the booked value and ledger cards carry their own hue and
      // wording — booked value is never presented as collected revenue.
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
        <section className="border border-neutral-200 rounded-xl p-4 lg:col-span-2">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'حجم الحجوزات اليومي حسب الحالة', 'Daily appointment volume by status')}</h4>
          <p className="text-xs text-neutral-500 mb-2">{bilingual(language, 'يتفاعل مع كل الفلاتر.', 'Responds to every filter.')}</p>
          <LineChart
            categories={report.charts.daily_volume.map((day) => day.date)}
            series={STATUS_KEYS.map((key: StatusKey): ChartSeries => ({
              key,
              label: statusLabel(key),
              color: STATUS_COLORS[key],
              values: report.charts.daily_volume.map((day) => Number(day[key] ?? 0)),
            }))}
            formatValue={count}
            tableCaption={bilingual(language, 'قيم دقيقة — حجم الحجوزات اليومي', 'Exact values — daily appointment volume')}
            ariaLabel={bilingual(language, 'رسم الخط: حجم الحجوزات اليومي حسب الحالة', 'Line chart: daily appointment volume by status')}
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
          />
        </section>
        <section className="border border-neutral-200 rounded-xl p-4">
          <h4 className="font-semibold text-sm mb-1">{bilingual(language, 'القيمة المحفوظة للحجوزات يومياً', 'Saved booked value per day')}</h4>
          <p className="text-xs text-amber-700 mb-2">{bilingual(language, 'مجموع أسعار وقت الحجز المحفوظة — مختلف عن القيود المسجلة في الدفتر؛ الزيارة المطابقة تُحتسب بقيمتها الكاملة المحفوظة.', 'Sum of saved booking-time prices — distinct from recorded ledger amounts; a matching visit contributes its full saved visit total.')}</p>
          <LineChart
            categories={report.charts.booked_value_daily.map((day) => day.date)}
            series={[{ key: 'booked_total', label: bilingual(language, 'القيمة المحفوظة', 'Saved booked value'), color: COLOR_BOOKED, values: report.charts.booked_value_daily.map((day) => day.booked_total) }]}
            formatValue={moneyCompact}
            tableCaption={bilingual(language, 'قيم دقيقة — القيمة المحفوظة يومياً', 'Exact values — daily saved booked value')}
            ariaLabel={bilingual(language, 'رسم الخط: القيمة المحفوظة للحجوزات يومياً', 'Line chart: daily saved booked value')}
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
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr><th>{bilingual(language, 'التاريخ', 'Date')}</th><th>{bilingual(language, 'الإيراد', 'Revenue')}</th><th>{bilingual(language, 'المصروف', 'Expenses')}</th><th>{bilingual(language, 'الصافي', 'Net')}</th></tr></thead><tbody>{report.finance.daily_ledger.map((item) => <tr key={item.date}><td>{item.date}</td><td>{money(item.revenue)}</td><td>{money(item.expenses)}</td><td>{money(item.net)}</td></tr>)}</tbody></table></div>
      </section>
      <p className="text-xs text-neutral-500">{bilingual(language, 'القيمة المحفوظة للحجوزات تتبع كل الفلاتر؛ قيود الدفتر تتبع نطاق التاريخ فقط.', 'Booked value follows every filter; ledger entries follow the date range only.')}</p>
    </>}
  </div>;
}
