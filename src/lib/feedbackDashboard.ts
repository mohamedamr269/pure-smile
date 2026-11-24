// Pure domain logic for the staff feedback dashboard (issue #164).
// No React, no network imports — directly runnable under the Node 22 test
// runner, exactly like the reception-dashboard helpers.
//
// The dashboard reads ONLY aggregate feedback metrics through the
// server-side `feedback_dashboard` RPC seam: overview counts, per-doctor
// and per-service breakdowns, issue analytics, and the recent-negative
// follow-up list. The raw `feedback_submissions` / `feedback_analysis`
// tables stay deny-all even for staff sessions — this module never
// selects from them.

export type FeedbackSatisfactionLabel = 'positive' | 'neutral' | 'negative';

/** The seven-value area vocabulary shared with the stored answers (#161)
 *  and the analysis rows (#163), with bilingual display labels. */
export const FEEDBACK_AREA_LABELS: Record<string, { ar: string; en: string }> = {
  waiting_time: { ar: 'وقت الانتظار', en: 'Waiting time' },
  staff: { ar: 'طاقم العمل', en: 'Staff' },
  doctor_communication: { ar: 'تواصل الدكتور', en: 'Doctor communication' },
  facilities: { ar: 'المرافق', en: 'Facilities' },
  pricing: { ar: 'الأسعار', en: 'Pricing' },
  cleanliness: { ar: 'النظافة', en: 'Cleanliness' },
  other: { ar: 'أخرى', en: 'Other' },
};

export type FeedbackDashboardFilters = {
  /** Cairo local dates (YYYY-MM-DD). Empty string means "server default". */
  fromDate: string;
  toDate: string;
  /** Service slug; empty string means every service. */
  service: string;
  /** Doctor slug; empty string means every doctor. */
  doctor: string;
  /** Overall rating 1-5; empty string means every rating. */
  rating: '' | 1 | 2 | 3 | 4 | 5;
  /** Analysis satisfaction label; empty string means every label. */
  label: '' | FeedbackSatisfactionLabel;
};

export type FeedbackCategoryCount = { category: string; count: number };

export type FeedbackBreakdownRow = {
  submissions: number;
  average_rating: number | null;
  satisfaction: { positive: number; neutral: number; negative: number };
  top_categories: FeedbackCategoryCount[];
};

export type FeedbackDashboard = {
  ok: boolean;
  code: string | null;
  date_range: { from: string; to: string };
  /** Today in Africa/Cairo at response time. */
  cairo_today: string;
  filters: {
    service: string | null;
    doctor: string | null;
    rating: number | null;
    label: string | null;
  };
  overview: {
    total_submissions: number;
    average_rating: number | null;
    rating_distribution: { rating: 1 | 2 | 3 | 4 | 5; count: number }[];
    analyzed: number;
    satisfaction_rate: number | null;
    contact_request_rate: number | null;
  };
  per_doctor: (FeedbackBreakdownRow & {
    doctor_slug: string;
    doctor_name_ar: string | null;
    doctor_name_en: string | null;
  })[];
  per_service: (FeedbackBreakdownRow & {
    service_slug: string;
    service_name_ar: string | null;
    service_name_en: string | null;
  })[];
  issues: {
    category_counts: FeedbackCategoryCount[];
    severity_breakdown: Record<string, number>;
    trend: { day: string; submissions: number; negative: number }[];
  };
  recent_negative: {
    feedback_code: string;
    created_at: string;
    visit_date: string;
    patient_name: string;
    patient_phone: string;
    contact_requested: boolean;
    overall_rating: number;
    severity: string | null;
    issue_summary: string | null;
  }[];
};

/** The SEVERITY_LEVELS vocabulary of the analysis rows (#163), in report
 *  order. */
export const FEEDBACK_SEVERITY_LEVELS = ['none', 'low', 'medium', 'high', 'critical'];

const cairoTodayString = (): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

/** Default window: the last 30 Cairo days through Cairo today (inclusive). */
export function defaultFeedbackFilters(): FeedbackDashboardFilters {
  const today = cairoTodayString();
  const from = new Date(`${today}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 29);
  return {
    fromDate: from.toISOString().slice(0, 10),
    toDate: today,
    service: '',
    doctor: '',
    rating: '',
    label: '',
  };
}

/** Filters -> named RPC arguments; blank strings mean "no filter". */
export function feedbackDashboardArgs(filters: {
  fromDate: string;
  toDate: string;
  service: string;
  doctor: string;
  rating: string | number;
  label: string;
}): {
  p_date_from: string | null;
  p_date_to: string | null;
  p_service: string | null;
  p_doctor: string | null;
  p_rating: number | null;
  p_label: string | null;
} {
  const rating =
    typeof filters.rating === 'number'
      ? filters.rating
      : /^[1-5]$/.test(String(filters.rating).trim())
        ? Number(String(filters.rating).trim())
        : null;
  return {
    p_date_from: filters.fromDate.trim() ? filters.fromDate.trim() : null,
    p_date_to: filters.toDate.trim() ? filters.toDate.trim() : null,
    p_service: filters.service.trim() ? filters.service.trim() : null,
    p_doctor: filters.doctor.trim() ? filters.doctor.trim() : null,
    p_rating: rating,
    p_label: filters.label.trim() ? filters.label.trim() : null,
  };
}

/** Bilingual label of one area category; an unknown value degrades to the
 *  raw identifier so a future vocabulary addition still renders. */
export function feedbackCategoryLabel(category: string, language: 'ar' | 'en'): string {
  const entry = FEEDBACK_AREA_LABELS[category];
  if (!entry) return category;
  return language === 'ar' ? entry.ar : entry.en;
}

/** Rates arrive as 0..1 fractions (rounded to four decimals server-side);
 *  null means "no denominator yet". Rendered as a percentage. */
export function formatFeedbackRate(
  rate: number | null | undefined,
  language: 'ar' | 'en',
): string {
  if (rate === null || rate === undefined) {
    return language === 'ar' ? '—' : '—';
  }
  return `${Math.round(rate * 100)}%`;
}

/** One-line plain-text summary of the dashboard for assistive technology. */
export function feedbackDashboardSummaryText(
  report: FeedbackDashboard,
  language: 'ar' | 'en',
): string {
  const m = (ar: string, en: string) => (language === 'ar' ? ar : en);
  const o = report.overview;
  const parts: string[] = [
    m(
      `التقييمات في الفترة: ${o.total_submissions}`,
      `Feedback in the period: ${o.total_submissions}`,
    ),
    m(
      `متوسط التقييم من 5: ${o.average_rating ?? '—'}/5`,
      `Average rating out of 5: ${o.average_rating ?? '—'}/5`,
    ),
    m(`تم تحليلها: ${o.analyzed}`, `Analyzed: ${o.analyzed}`),
    m(
      `نسبة الرضا: ${formatFeedbackRate(o.satisfaction_rate, language)}`,
      `Satisfaction rate: ${formatFeedbackRate(o.satisfaction_rate, language)}`,
    ),
    m(
      `طلبات التواصل: ${formatFeedbackRate(o.contact_request_rate, language)}`,
      `Contact requests: ${formatFeedbackRate(o.contact_request_rate, language)}`,
    ),
    m(
      `التقييمات السلبية الحديثة: ${report.recent_negative.length}`,
      `recent negative feedback: ${report.recent_negative.length}`,
    ),
    m(
      `بانتظار الرد: ${report.recent_negative.filter((r) => r.contact_requested).length}`,
      `waiting for a reply: ${report.recent_negative.filter((r) => r.contact_requested).length}`,
    ),
  ];
  return parts.join(m('؛ ', '. '));
}
