import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Loader2, RefreshCw } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, type Catalog } from '../lib/onlineBooking';
import { cairoDateInputValue, currentCairoMonthStart, exportClinicAnalytics, fetchClinicAnalytics, type ClinicAnalytics } from '../lib/clinicOperations';
import { LatestRequest } from '../lib/latestRequest';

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

  return <div className="space-y-5" data-testid="admin-analytics-panel">
    <header><h3 className="font-bold text-lg">{bilingual(language, 'تحليلات العيادة والتقارير', 'Clinic analytics and reports')}</h3><p className="text-xs text-neutral-500">{bilingual(language, 'الإيرادات والمصروفات تعكس القيود المسجلة فقط، ولا تُستنتج من أسعار الخدمات أو عدد الحجوزات.', 'Revenue and expenses show recorded ledger entries only; they are never inferred from service prices or appointment counts.')}</p></header>
    <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3 rounded-xl border border-neutral-200 p-4">
      <label className="text-xs">{bilingual(language, 'من تاريخ القاهرة', 'From date (Cairo)')}<input type="date" className="input-field mt-1" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
      <label className="text-xs">{bilingual(language, 'إلى تاريخ القاهرة', 'Through date (Cairo)')}<input type="date" className="input-field mt-1" min={fromDate} value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
      <label className="text-xs">{bilingual(language, 'الطبيب', 'Doctor')}<select className="input-field mt-1" value={doctor} onChange={(event) => setDoctor(event.target.value)}><option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>{catalog?.doctors.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'الخدمة', 'Service')}<select className="input-field mt-1" value={service} onChange={(event) => setService(event.target.value)}><option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>{catalog?.services.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'حالة الحجز', 'Appointment status')}<select className="input-field mt-1" value={status} onChange={(event) => setStatus(event.target.value)}><option value="">{bilingual(language, 'كل الحالات', 'All statuses')}</option><option value="confirmed">{bilingual(language, 'مؤكد', 'Confirmed')}</option><option value="completed">{bilingual(language, 'مكتمل', 'Completed')}</option><option value="cancelled">{bilingual(language, 'ملغي', 'Cancelled')}</option><option value="pending">{bilingual(language, 'قيد الانتظار', 'Pending')}</option></select></label>
    </div>
    <div className="flex flex-wrap gap-2"><button className="btn-outline text-xs" disabled={loading} onClick={() => void load()}>{loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}{bilingual(language, 'تحديث التقرير', 'Refresh report')}</button><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('pdf')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير PDF', 'Export PDF')}</button><button className="btn-primary text-xs" disabled={!report || loading || exporting} onClick={() => void exportReport('xlsx')}><Download className="w-4 h-4" />{bilingual(language, 'تصدير Excel', 'Export Excel')}</button></div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {loading && <p className="text-sm text-neutral-500">{bilingual(language, 'جارٍ حساب التقرير...', 'Calculating report...')}</p>}
    {report && <>
      <p className="text-xs text-neutral-500">{bilingual(language, `الفترة: ${report.date_range.from} – ${report.date_range.to} · القاهرة · ج.م`, `Period: ${report.date_range.from} – ${report.date_range.to} · Cairo · EGP`)}</p>
      <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3">{[
        [bilingual(language, 'الحجوزات', 'Appointments'), report.summary.total_appointments],
        [bilingual(language, 'المرضى الفريدون', 'Unique patients'), report.summary.unique_patients],
        [bilingual(language, 'الإيرادات المسجلة', 'Recorded revenue'), money(report.finance.total_revenue)],
        [bilingual(language, 'المصروفات المسجلة', 'Recorded expenses'), money(report.finance.total_expenses)],
        [bilingual(language, 'الصافي المسجل', 'Recorded net'), money(report.finance.net_income)],
      ].map(([label, value]) => <article key={String(label)} className="rounded-xl bg-white border border-neutral-200 p-4"><p className="text-xs text-neutral-500">{label}</p><strong className="text-lg">{value}</strong></article>)}</div>
      <div className="grid lg:grid-cols-2 gap-4"><section className="border border-neutral-200 rounded-xl p-4"><h4 className="font-semibold text-sm mb-3">{bilingual(language, 'الزيارات المكتملة حسب الطبيب', 'Completed visits by doctor')}</h4><ul className="space-y-2">{report.completed_visits_per_doctor.map((item) => <li key={item.doctor_slug} className="flex justify-between border-t pt-2 text-sm"><span>{language === 'ar' ? item.doctor_name_ar : item.doctor_name_en}</span><strong>{item.completed_count}</strong></li>)}</ul></section>
        <section className="border border-neutral-200 rounded-xl p-4"><h4 className="font-semibold text-sm mb-3">{bilingual(language, 'الخدمات المطلوبة', 'Requested service volume')}</h4><ul className="space-y-2">{report.service_volumes.map((item) => <li key={item.service_slug} className="flex justify-between border-t pt-2 text-sm"><span>{language === 'ar' ? item.service_name_ar : item.service_name_en}</span><strong>{item.volume}</strong></li>)}</ul></section></div>
      <section className="border border-neutral-200 rounded-xl p-4"><h4 className="font-semibold text-sm mb-2">{bilingual(language, 'حالات الحجوزات', 'Appointment status breakdown')}</h4><div className="flex flex-wrap gap-3 text-sm">{Object.entries(report.summary.status_breakdown).map(([key, count]) => <span key={key} className="rounded bg-neutral-100 px-3 py-2">{key}: <strong>{count}</strong></span>)}</div><p className="mt-3 text-xs text-neutral-500">{report.finance.filter_note ?? bilingual(language, 'دفتر الإيرادات والمصروفات يتبع نطاق التاريخ فقط؛ فلاتر الطبيب والخدمة والحالة تخص مؤشرات المواعيد.', 'The finance ledger follows the date range only; doctor, service, and status filters apply to appointment metrics.')}</p></section>
      <div className="grid lg:grid-cols-2 gap-4"><section className="border border-neutral-200 rounded-xl p-4"><h4 className="font-semibold text-sm mb-2">{bilingual(language, 'ملخص يومي (ج.م)', 'Daily ledger (EGP)')}</h4><div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr><th>{bilingual(language, 'التاريخ', 'Date')}</th><th>{bilingual(language, 'الإيراد', 'Revenue')}</th><th>{bilingual(language, 'المصروف', 'Expenses')}</th><th>{bilingual(language, 'الصافي', 'Net')}</th></tr></thead><tbody>{report.finance.daily_ledger.map((item) => <tr key={item.date}><td>{item.date}</td><td>{money(item.revenue)}</td><td>{money(item.expenses)}</td><td>{money(item.net)}</td></tr>)}</tbody></table></div></section><section className="border border-neutral-200 rounded-xl p-4"><h4 className="font-semibold text-sm mb-2">{bilingual(language, 'ملخص شهري (ج.م)', 'Monthly ledger (EGP)')}</h4><div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr><th>{bilingual(language, 'الشهر', 'Month')}</th><th>{bilingual(language, 'الإيراد', 'Revenue')}</th><th>{bilingual(language, 'المصروف', 'Expenses')}</th><th>{bilingual(language, 'الصافي', 'Net')}</th></tr></thead><tbody>{report.finance.monthly_ledger.map((item) => <tr key={item.month}><td>{item.month}</td><td>{money(item.revenue)}</td><td>{money(item.expenses)}</td><td>{money(item.net)}</td></tr>)}</tbody></table></div></section></div>
    </>}
  </div>;
}

