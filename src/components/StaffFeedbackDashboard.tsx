import { useCallback, useEffect, useRef, useState } from 'react';
import { Phone } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, type Catalog } from '../lib/onlineBooking';
import { fetchFeedbackDashboard } from '../lib/clinicOperations';
import {
  defaultFeedbackFilters,
  feedbackCategoryLabel,
  feedbackDashboardSummaryText,
  FEEDBACK_SEVERITY_LEVELS,
  formatFeedbackRate,
  type FeedbackDashboard,
  type FeedbackSatisfactionLabel,
} from '../lib/feedbackDashboard';
import { LatestRequest } from '../lib/latestRequest';
import { analyticsDateRange, dailySeriesWithGaps, localizedCairoDate, type AnalyticsDatePreset } from '../lib/analyticsDashboard';
import AnalyticsDateFilter from './AnalyticsDateFilter';
import { BarChart, DonutChart, LineChart, type ChartSeries, type DonutSlice } from './ChartKit';

// Staff feedback dashboard (issue #164, parent spec #156): the feedback tab
// inside the staff panel. All metrics come from the aggregate-only
// `feedback_dashboard` RPC — the raw submission and analysis tables stay
// deny-all even for staff sessions. Filters combine SERVER-side and apply
// to every tab; the panel never filters client-side history.

const TAB_KEYS = ['overview', 'doctors', 'services', 'issues', 'recent'] as const;
type TabKey = (typeof TAB_KEYS)[number];

const SATISFACTION_KEYS: FeedbackSatisfactionLabel[] = ['positive', 'neutral', 'negative'];
const SATISFACTION_COLORS: Record<FeedbackSatisfactionLabel, string> = {
  positive: '#10b981',
  neutral: '#64748b',
  negative: '#f43f5e',
};

const SEVERITY_COLORS: Record<string, string> = {
  none: '#a3a3a3',
  low: '#facc15',
  medium: '#fb923c',
  high: '#ef4444',
  critical: '#7f1d1d',
};

const COLOR_SUBMISSIONS = '#0ea5e9';
const COLOR_NEGATIVE = '#f43f5e';
const COLOR_RATING = '#8b5cf6';

const satisfactionLabel = (label: FeedbackSatisfactionLabel, language: 'ar' | 'en') =>
  bilingual(
    language,
    { positive: 'إيجابي', neutral: 'محايد', negative: 'سلبي' }[label],
    { positive: 'Positive', neutral: 'Neutral', negative: 'Negative' }[label],
  );

const severityLabel = (severity: string, language: 'ar' | 'en') =>
  bilingual(
    language,
    { none: 'بدون', low: 'منخفضة', medium: 'متوسطة', high: 'عالية', critical: 'حرجة' }[severity] ?? severity,
    { none: 'None', low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' }[severity] ?? severity,
  );

/** A "negative" verdict for the follow-up queue: analysis label `negative`,
 *  or an unanalyzed row rated 1-2. */
const isNegative = (
  label: string | null | undefined,
  rating: number,
): boolean => label === 'negative' || (label == null && rating <= 2);

export default function StaffFeedbackDashboard() {
  const { language } = useLanguage();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [tab, setTab] = useState<TabKey>('overview');
  const [datePreset, setDatePreset] = useState<AnalyticsDatePreset>('last30');
  const [filters, setFilters] = useState(defaultFeedbackFilters);
  const [report, setReport] = useState<FeedbackDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestVersion = useRef(new LatestRequest());

  useEffect(() => { void fetchBookingCatalog().then(setCatalog); }, []);

  const load = useCallback(async () => {
    const requestId = requestVersion.current.begin();
    if (!filters.fromDate || !filters.toDate || filters.fromDate > filters.toDate) {
      setReport(null);
      setLoading(false);
      setError(bilingual(language, 'تحقق من نطاق التاريخ.', 'Check the date range.'));
      return;
    }
    setLoading(true);
    setError('');
    let result;
    try {
      result = await fetchFeedbackDashboard(filters);
    } catch {
      if (!requestVersion.current.isCurrent(requestId)) return;
      setLoading(false);
      setError(bilingual(language, 'تعذر تحميل لوحة التقييمات.', 'Could not load the feedback dashboard.'));
      return;
    }
    if (!requestVersion.current.isCurrent(requestId)) return;
    setLoading(false);
    if (!result.ok) {
      setReport(null);
      setError(
        result.code === 'forbidden'
          ? bilingual(language, 'غير مصرح لك بعرض لوحة التقييمات.', 'You are not authorized to view the feedback dashboard.')
          : bilingual(language, 'تعذر تحميل لوحة التقييمات. تحقق من النطاق وأعد المحاولة.', 'Could not load the feedback dashboard. Check the range and try again.'),
      );
      return;
    }
    setReport(result.value);
  }, [filters, language]);

  useEffect(() => {
    const requests = requestVersion.current;
    void load();
    return () => { requests.invalidate(); };
  }, [load]);

  const trendRows = report ? dailySeriesWithGaps(report.issues.trend, report.date_range.from, report.date_range.to, 'day') : [];
  const trendCategories = trendRows.map((day) => localizedCairoDate(day.day, language));
  const negativeRows = (report?.recent_negative ?? []).filter((r) => isNegative(r.severity, r.overall_rating));

  const tabLabels: Record<TabKey, { ar: string; en: string }> = {
    overview: { ar: 'نظرة عامة', en: 'Overview' },
    doctors: { ar: 'حسب الطبيب', en: 'By doctor' },
    services: { ar: 'حسب الخدمة', en: 'By service' },
    issues: { ar: 'المشكلات', en: 'Issues' },
    recent: { ar: 'آخر السلبيات', en: 'Recent negative' },
  };

  const kpis = report ? [
    { key: 'feedback-kpi-total', labelAr: 'إجمالي التقييمات', labelEn: 'Total submissions',
      value: String(report.overview.total_submissions) },
    { key: 'feedback-kpi-rating', labelAr: 'متوسط التقييم', labelEn: 'Average rating',
      value: report.overview.average_rating == null ? bilingual(language, 'لا يوجد', 'None') : `${report.overview.average_rating}/5` },
    { key: 'feedback-kpi-satisfaction', labelAr: 'نسبة الرضا', labelEn: 'Satisfaction rate',
      value: formatFeedbackRate(report.overview.satisfaction_rate, language), hintAr: `من ${report.overview.analyzed} تقييمات تم تحليلها`, hintEn: `of ${report.overview.analyzed} analyzed submissions` },
    { key: 'feedback-kpi-contact', labelAr: 'طلبات التواصل', labelEn: 'Contact-request rate',
      value: formatFeedbackRate(report.overview.contact_request_rate, language), hintAr: `من ${report.overview.total_submissions} تقييمات`, hintEn: `of ${report.overview.total_submissions} submissions` },
    { key: 'feedback-kpi-analyzed', labelAr: 'تم تحليلها', labelEn: 'Analyzed',
      value: String(report.overview.analyzed) },
  ] : [];

  const applyDatePreset = (preset: AnalyticsDatePreset) => {
    setDatePreset(preset);
    if (preset !== 'custom') setFilters((current) => ({ ...current, ...analyticsDateRange(preset) }));
  };

  return (
    <div className="space-y-5" data-testid="feedback-dashboard-panel">
      <header>
        <h3 className="font-bold text-lg text-neutral-900">
          {bilingual(language, 'لوحة تقييم المرضى', 'Patient feedback dashboard')}
        </h3>
        <p className="text-xs text-neutral-500">
          {bilingual(
            language,
            'مؤشرات مجمعة لتقييمات المرضى ونتائج تحليلها. البيانات الخام تظل مقروءة من خلال هذا التقرير المجمعة فقط.',
            'Aggregate patient feedback and analysis metrics. The raw tables stay unreadable: this aggregate report is the only staff seam.',
          )}
        </p>
      </header>

      {/* Filters: date window, service, doctor, rating, and satisfaction
          label all combine server-side and apply to EVERY tab. */}
      <div className="grid sm:grid-cols-2 lg:grid-cols-6 gap-3 rounded-xl border border-neutral-200 p-4">
        <AnalyticsDateFilter
          language={language} preset={datePreset} fromDate={filters.fromDate} toDate={filters.toDate}
          onPresetChange={applyDatePreset}
          onFromDateChange={(value) => { setDatePreset('custom'); setFilters((f) => ({ ...f, fromDate: value })); }}
          onToDateChange={(value) => { setDatePreset('custom'); setFilters((f) => ({ ...f, toDate: value })); }}
          onRefresh={() => void load()} loading={loading}
          refreshLabel={bilingual(language, 'تحديث اللوحة', 'Refresh dashboard')}
        />
        <label className="text-xs">
          {bilingual(language, 'الخدمة', 'Service')}
          <select
            className="input-field mt-1"
            value={filters.service}
            onChange={(e) => setFilters((f) => ({ ...f, service: e.target.value }))}
          >
            <option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>
            {catalog?.services.map((s) => (
              <option key={s.slug} value={s.slug}>{language === 'ar' ? s.name_ar : s.name_en}</option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          {bilingual(language, 'الطبيب', 'Doctor')}
          <select
            className="input-field mt-1"
            value={filters.doctor}
            onChange={(e) => setFilters((f) => ({ ...f, doctor: e.target.value }))}
          >
            <option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>
            {catalog?.doctors.map((d) => (
              <option key={d.slug} value={d.slug}>{language === 'ar' ? d.name_ar : d.name_en}</option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs">
            {bilingual(language, 'التقييم', 'Rating')}
            <select
              className="input-field mt-1"
              value={String(filters.rating)}
              onChange={(e) => setFilters((f) => ({ ...f, rating: (e.target.value === '' ? '' : Number(e.target.value)) as typeof f.rating }))}
            >
              <option value="">{bilingual(language, 'الكل', 'All')}</option>
              {[5, 4, 3, 2, 1].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            {bilingual(language, 'الرضا', 'Satisfaction')}
            <select
              className="input-field mt-1"
              value={filters.label}
              onChange={(e) => setFilters((f) => ({ ...f, label: e.target.value as typeof f.label }))}
            >
              <option value="">{bilingual(language, 'الكل', 'All')}</option>
              {SATISFACTION_KEYS.map((label) => (
                <option key={label} value={label}>{satisfactionLabel(label, language)}</option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {loading && (
        <p className="text-sm text-neutral-500" data-testid="feedback-dashboard-loading">
          {bilingual(language, 'جارٍ تحميل مؤشرات التقييمات...', 'Loading feedback metrics...')}
        </p>
      )}

      {report && !loading && (
        <>
          <p className="sr-only" data-testid="feedback-dashboard-summary">
            {feedbackDashboardSummaryText(report, language)}
          </p>
          <p className="text-xs text-neutral-500">
            {bilingual(
              language,
            `الفترة: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · اليوم بتوقيت القاهرة: ${localizedCairoDate(report.cairo_today, language)}`,
              `Period: ${localizedCairoDate(report.date_range.from, language)} – ${localizedCairoDate(report.date_range.to, language)} · Cairo today: ${localizedCairoDate(report.cairo_today, language)}`,
            )}
          </p>

          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4" aria-label={bilingual(language, 'تقييمات سلبية للمراجعة', 'Negative feedback for review')} data-testid="feedback-priority-work">
            <div>
              <p className="text-xs font-medium text-rose-800">{bilingual(language, 'أحدث التقييمات السلبية المتاحة', 'Latest available negative feedback')}</p>
              <p className="text-[11px] text-rose-700">{bilingual(language, 'يعرض التقرير حتى 10 عناصر حديثة ضمن الفلاتر الحالية.', 'The report supplies up to 10 recent items under the current filters.')}</p>
              <strong className="text-2xl tabular-nums text-rose-900">{negativeRows.length}</strong>
            </div>
            <button type="button" className="btn-outline text-xs" onClick={() => setTab('recent')}>
              {bilingual(language, 'مراجعة التقييمات', 'Review feedback')}
            </button>
          </section>

          {/* The five inner tabs; the filters above apply to every one. */}
          <div className="flex flex-wrap gap-1 border-b border-neutral-200" role="tablist" aria-label={bilingual(language, 'أقسام لوحة التقييمات', 'Feedback dashboard sections')}>
            {TAB_KEYS.map((key) => (
              <button
                key={key}
                role="tab"
                aria-selected={tab === key}
                className={`px-3 py-2 text-xs font-medium rounded-t-lg -mb-px border-b-2 whitespace-nowrap ${
                  tab === key ? 'border-primary-500 text-primary-700' : 'border-transparent text-neutral-500 hover:text-neutral-800'
                }`}
                onClick={() => setTab(key)}
              >
                {bilingual(language, tabLabels[key].ar, tabLabels[key].en)}
              </button>
            ))}
          </div>

          {tab === 'overview' && (
            <div className="space-y-4" data-testid="feedback-tab-overview">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {kpis.map((kpi) => (
                  <article
                    key={kpi.key}
                    className="rounded-xl bg-white border border-neutral-200 p-4"
                    aria-label={bilingual(language, kpi.labelAr, kpi.labelEn)}
                  >
                    <p className="text-xs text-neutral-500">{bilingual(language, kpi.labelAr, kpi.labelEn)}</p>
                    <strong className="text-lg" data-testid={kpi.key}>{kpi.value}</strong>
                    {'hintAr' in kpi && kpi.hintAr && <p className="mt-1 text-[11px] text-neutral-500">{bilingual(language, kpi.hintAr, kpi.hintEn ?? '')}</p>}
                  </article>
                ))}
              </div>
              <figure className="border border-neutral-200 rounded-xl p-4" data-testid="feedback-chart-rating-distribution">
                <figcaption className="font-semibold text-sm mb-3">
                  {bilingual(language, 'توزيع التقييمات من 1 إلى 5', 'Rating distribution from 1 to 5')}
                </figcaption>
                <BarChart
                  categories={report.overview.rating_distribution.map((item) => String(item.rating))}
                  series={[{
                    key: 'rating-count',
                    label: bilingual(language, 'عدد التقييمات', 'Submissions'),
                    color: COLOR_RATING,
                    values: report.overview.rating_distribution.map((item) => item.count),
                  }]}
                  formatValue={(value) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 0 }).format(value)}
                  tableCaption={bilingual(language, 'القيم الدقيقة - توزيع التقييمات', 'Exact values - rating distribution')}
                  ariaLabel={bilingual(language, 'توزيع عدد التقييمات لكل درجة من 1 إلى 5', 'Feedback counts for each rating from 1 to 5')}
                />
              </figure>
              {trendRows.length > 0 && (
                <figure className="border border-neutral-200 rounded-xl p-4" data-testid="feedback-chart-trend">
                  <figcaption className="font-semibold text-sm mb-3">
                    {bilingual(language, 'حجم التقييمات والسلبيات حسب يوم الزيارة', 'Feedback volume and negative share by visit day')}
                  </figcaption>
                  <LineChart
                    categories={trendCategories}
                    series={[
                      { key: 'submissions', label: bilingual(language, 'كل التقييمات', 'All submissions'), color: COLOR_SUBMISSIONS, values: trendRows.map((d) => d.submissions) },
                      { key: 'negative', label: bilingual(language, 'سلبيات', 'Negative'), color: COLOR_NEGATIVE, values: trendRows.map((d) => d.negative) },
                    ]}
                    tableCaption={bilingual(language, 'القيم الدقيقة - حجم التقييمات اليومي', 'Exact values - daily feedback volume')}
                    ariaLabel={bilingual(language, 'مخطط خطي: حجم التقييمات اليومي', 'Line chart: daily feedback volume')}
                  />
                </figure>
              )}
            </div>
          )}

          {tab === 'doctors' && (
            <div className="space-y-4" data-testid="feedback-tab-doctors">
              {report.per_doctor.length === 0 ? (
                <p className="rounded-xl border border-neutral-200 bg-neutral-50 p-6 text-center text-sm text-neutral-500">
                  {bilingual(language, 'لا توجد تقييمات ضمن هذه الفلاتر.', 'No feedback matches these filters.')}
                </p>
              ) : (
                <>
                  <figure className="border border-neutral-200 rounded-xl p-4">
                    <figcaption className="font-semibold text-sm mb-3">
                      {bilingual(language, 'توزيع الرضا حسب الطبيب', 'Satisfaction distribution by doctor')}
                    </figcaption>
                    <BarChart
                      categories={report.per_doctor.map((d) => (language === 'ar' ? d.doctor_name_ar : d.doctor_name_en) ?? d.doctor_slug)}
                      series={SATISFACTION_KEYS.map((label): ChartSeries => ({
                        key: label,
                        label: satisfactionLabel(label, language),
                        color: SATISFACTION_COLORS[label],
                        values: report.per_doctor.map((d) => d.satisfaction[label]),
                      }))}
                      tableCaption={bilingual(language, 'القيم الدقيقة - توزيع الرضا حسب الطبيب', 'Exact values - satisfaction by doctor')}
                      ariaLabel={bilingual(language, 'مخطط أعمدة: توزيع الرضا حسب الطبيب', 'Bar chart: satisfaction by doctor')}
                    />
                  </figure>
                  <ul className="space-y-3">
                    {report.per_doctor.map((d) => (
                      <li key={d.doctor_slug} className="rounded-xl border border-neutral-200 p-4 text-xs" data-testid={`feedback-doctor-${d.doctor_slug}`}>
                        <div className="flex flex-wrap justify-between gap-2">
                          <span className="font-semibold text-sm">
                            {(language === 'ar' ? d.doctor_name_ar : d.doctor_name_en) ?? d.doctor_slug}
                          </span>
                          <span className="text-neutral-600">
                            {bilingual(language, 'التقييمات', 'Submissions')} {d.submissions} ·
                            {bilingual(language, 'المتوسط من 5', 'Average out of 5')} {d.average_rating == null ? bilingual(language, 'لا يوجد', 'None') : `${d.average_rating}/5`}
                          </span>
                        </div>
                        <p className="mt-2 text-neutral-600">
                          {SATISFACTION_KEYS.map((label) => `${satisfactionLabel(label, language)} ${d.satisfaction[label]}`).join(bilingual(language, ' · ', ' · '))}
                        </p>
                        {d.top_categories.length > 0 && (
                          <p className="mt-1 text-neutral-500">
                            {bilingual(language, 'أبرز المشكلات', 'Top issues')}:{' '}
                            {d.top_categories.map((c) => `${feedbackCategoryLabel(c.category, language)} (${c.count})`).join(bilingual(language, '، ', ', '))}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}

          {tab === 'services' && (
            <div className="space-y-4" data-testid="feedback-tab-services">
              {report.per_service.length === 0 ? (
                <p className="rounded-xl border border-neutral-200 bg-neutral-50 p-6 text-center text-sm text-neutral-500">
                  {bilingual(language, 'لا توجد تقييمات ضمن هذه الفلاتر.', 'No feedback matches these filters.')}
                </p>
              ) : (
                <>
                  <figure className="border border-neutral-200 rounded-xl p-4">
                    <figcaption className="font-semibold text-sm mb-3">
                      {bilingual(language, 'متوسط التقييم حسب الخدمة', 'Average rating by service')}
                    </figcaption>
                    <BarChart
                      categories={report.per_service.map((s) => (language === 'ar' ? s.service_name_ar : s.service_name_en) ?? s.service_slug)}
                      series={[
                        { key: 'average_rating', label: bilingual(language, 'متوسط التقييم', 'Average rating'), color: COLOR_RATING, values: report.per_service.map((s) => s.average_rating ?? 0) },
                      ]}
                      tableCaption={bilingual(language, 'القيم الدقيقة - متوسط التقييم حسب الخدمة', 'Exact values - average rating by service')}
                      ariaLabel={bilingual(language, 'مخطط أعمدة: متوسط التقييم حسب الخدمة', 'Bar chart: average rating by service')}
                    />
                  </figure>
                  <ul className="space-y-3">
                    {report.per_service.map((s) => (
                      <li key={s.service_slug} className="rounded-xl border border-neutral-200 p-4 text-xs" data-testid={`feedback-service-${s.service_slug}`}>
                        <div className="flex flex-wrap justify-between gap-2">
                          <span className="font-semibold text-sm">
                            {(language === 'ar' ? s.service_name_ar : s.service_name_en) ?? s.service_slug}
                          </span>
                          <span className="text-neutral-600">
                            {bilingual(language, 'التقييمات', 'Submissions')} {s.submissions} ·
                            {bilingual(language, 'المتوسط من 5', 'Average out of 5')} {s.average_rating == null ? bilingual(language, 'لا يوجد', 'None') : `${s.average_rating}/5`}
                          </span>
                        </div>
                        <p className="mt-2 text-neutral-600">
                          {SATISFACTION_KEYS.map((label) => `${satisfactionLabel(label, language)} ${s.satisfaction[label]}`).join(bilingual(language, ' · ', ' · '))}
                        </p>
                        {s.top_categories.length > 0 && (
                          <p className="mt-1 text-neutral-500">
                            {bilingual(language, 'أبرز المشكلات', 'Top issues')}:{' '}
                            {s.top_categories.map((c) => `${feedbackCategoryLabel(c.category, language)} (${c.count})`).join(bilingual(language, '، ', ', '))}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}

          {tab === 'issues' && (
            <div className="space-y-4" data-testid="feedback-tab-issues">
              {report.issues.category_counts.length === 0 ? (
                <p className="rounded-xl border border-neutral-200 bg-neutral-50 p-6 text-center text-sm text-neutral-500">
                  {bilingual(language, 'لا توجد نتائج تحليل ضمن هذه الفلاتر.', 'No analysis results match these filters.')}
                </p>
              ) : (
                <div className="grid lg:grid-cols-2 gap-4">
                  <figure className="border border-neutral-200 rounded-xl p-4" data-testid="feedback-chart-categories">
                    <figcaption className="font-semibold text-sm mb-3">
                      {bilingual(language, 'أكثر التصنيفات تكرارًا', 'Most common issue categories')}
                    </figcaption>
                    <BarChart
                      categories={report.issues.category_counts.map((c) => feedbackCategoryLabel(c.category, language))}
                      series={[
                        { key: 'count', label: bilingual(language, 'عدد المرات', 'Mentions'), color: COLOR_RATING, values: report.issues.category_counts.map((c) => c.count) },
                      ]}
                      tableCaption={bilingual(language, 'القيم الدقيقة - التصنيفات', 'Exact values - issue categories')}
                      ariaLabel={bilingual(language, 'مخطط أعمدة: التصنيفات', 'Bar chart: issue categories')}
                    />
                  </figure>
                  <figure className="border border-neutral-200 rounded-xl p-4" data-testid="feedback-chart-severity">
                    <figcaption className="font-semibold text-sm mb-3">
                      {bilingual(language, 'توزيع الخطورة', 'Severity breakdown')}
                    </figcaption>
                    <DonutChart
                      slices={FEEDBACK_SEVERITY_LEVELS.map((severity): DonutSlice => ({
                        key: severity,
                        label: severityLabel(severity, language),
                        value: Number(report.issues.severity_breakdown[severity] ?? 0),
                        color: SEVERITY_COLORS[severity] ?? '#9ca3af',
                      }))}
                      tableCaption={bilingual(language, 'القيم الدقيقة - توزيع الخطورة', 'Exact values - severity breakdown')}
                      ariaLabel={bilingual(language, 'مخطط دائري: توزيع الخطورة', 'Donut chart: severity breakdown')}
                    />
                  </figure>
                  <figure className="border border-neutral-200 rounded-xl p-4 lg:col-span-2" data-testid="feedback-chart-issue-trend">
                    <figcaption className="font-semibold text-sm mb-3">
                      {bilingual(language, 'اتجاه السلبيات حسب يوم الزيارة', 'Negative-feedback trend by visit day')}
                    </figcaption>
                    <LineChart
                      categories={trendCategories}
                      series={[
                        { key: 'submissions', label: bilingual(language, 'كل التقييمات', 'All submissions'), color: COLOR_SUBMISSIONS, values: trendRows.map((d) => d.submissions) },
                        { key: 'negative', label: bilingual(language, 'سلبيات', 'Negative'), color: COLOR_NEGATIVE, values: trendRows.map((d) => d.negative) },
                      ]}
                      tableCaption={bilingual(language, 'القيم الدقيقة - اتجاه السلبيات', 'Exact values - negative-feedback trend')}
                      ariaLabel={bilingual(language, 'مخطط خطي: اتجاه السلبيات', 'Line chart: negative-feedback trend')}
                    />
                  </figure>
                </div>
              )}
            </div>
          )}

          {tab === 'recent' && (
            <div className="space-y-3" data-testid="feedback-tab-recent">
              {negativeRows.length === 0 ? (
                <p className="rounded-xl border border-neutral-200 bg-neutral-50 p-6 text-center text-sm text-neutral-500">
                  {bilingual(language, 'لا توجد تقييمات سلبية حديثة.', 'No recent negative feedback.')}
                </p>
              ) : (
                <ul className="space-y-3">
                  {negativeRows.map((row) => (
                    <li
                      key={row.feedback_code}
                      className={`rounded-xl border p-4 text-xs ${
                        row.contact_requested ? 'border-amber-300 bg-amber-50' : 'border-neutral-200'
                      }`}
                      data-testid={`feedback-negative-${row.feedback_code}`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] text-neutral-500">{row.feedback_code}</span>
                        <span className="px-2 py-0.5 rounded font-medium" style={{ backgroundColor: `${SEVERITY_COLORS[row.severity ?? 'none'] ?? '#9ca3af'}22`, color: SEVERITY_COLORS[row.severity ?? 'none'] ?? '#6b7280' }}>
                          {bilingual(language, 'الخطورة', 'Severity')}: {severityLabel(row.severity ?? 'none', language)}
                        </span>
                        <span className="px-2 py-0.5 rounded font-medium bg-violet-100 text-violet-700">
                          {bilingual(language, 'التقييم', 'Rating')}: {row.overall_rating}/5
                        </span>
                        {row.contact_requested && (
                          <span className="px-2 py-0.5 rounded font-medium bg-amber-200 text-amber-900 inline-flex items-center gap-1" data-testid="feedback-contact-requested">
                            <Phone className="w-3 h-3" />
                            {bilingual(language, `طلب التواصل: ${row.patient_phone}`, `Requested contact: ${row.patient_phone}`)}
                          </span>
                        )}
                      </div>
                      <p className="mt-2 text-sm text-neutral-800">{row.issue_summary ?? bilingual(language, 'لم يصل تحليل بعد.', 'Analysis has not arrived yet.')}</p>
                      <p className="mt-1 text-[11px] text-neutral-500">
                        {row.patient_name} · {row.visit_date}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
