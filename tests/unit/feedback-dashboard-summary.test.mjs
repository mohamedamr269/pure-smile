// Unit tests for the staff feedback dashboard's pure domain logic
// (issue #164, parent spec #156): the filter marshaling into RPC
// arguments, the bilingual vocabulary labels, the accessible summary,
// and the rate formatting the five tabs render.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  feedbackDashboardArgs,
  feedbackCategoryLabel,
  feedbackDashboardSummaryText,
  formatFeedbackRate,
  defaultFeedbackFilters,
} from '../../src/lib/feedbackDashboard.ts';

const report = () => ({
  ok: true,
  code: null,
  date_range: { from: '2026-10-16', to: '2026-11-15' },
  cairo_today: '2026-11-15',
  filters: { service: null, doctor: null, rating: null, label: null },
  overview: {
    total_submissions: 8,
    average_rating: 3.4,
    analyzed: 6,
    satisfaction_rate: 0.5,
    contact_request_rate: 0.25,
  },
  per_doctor: [
    { doctor_slug: 'dr-a', doctor_name_ar: 'د. أ', doctor_name_en: 'Dr A',
      submissions: 5, average_rating: 3.8,
      satisfaction: { positive: 2, neutral: 1, negative: 1 },
      top_categories: [{ category: 'staff', count: 2 }] },
    { doctor_slug: 'dr-b', doctor_name_ar: 'د. ب', doctor_name_en: 'Dr B',
      submissions: 3, average_rating: 2.7,
      satisfaction: { positive: 0, neutral: 1, negative: 2 },
      top_categories: [{ category: 'waiting_time', count: 2 }] },
  ],
  per_service: [
    { service_slug: 'cleaning', service_name_ar: 'تنظيف', service_name_en: 'Cleaning',
      submissions: 6, average_rating: 3.5,
      satisfaction: { positive: 2, neutral: 2, negative: 1 },
      top_categories: [{ category: 'cleanliness', count: 1 }] },
  ],
  issues: {
    category_counts: [
      { category: 'staff', count: 4 },
      { category: 'waiting_time', count: 2 },
    ],
    severity_breakdown: { none: 2, low: 1, medium: 2, high: 1, critical: 0 },
    trend: [
      { day: '2026-11-14', submissions: 4, negative: 1 },
      { day: '2026-11-15', submissions: 4, negative: 2 },
    ],
  },
  recent_negative: [
    { feedback_code: 'FB-2026-ABCDEFGH', created_at: '2026-11-15T10:00:00Z',
      visit_date: '2026-11-15', patient_name: 'مريض س', patient_phone: '+201001234567',
      contact_requested: true, overall_rating: 1, severity: 'high',
      issue_summary: 'التعامل غير لائق' },
    { feedback_code: 'FB-2026-12345678', created_at: '2026-11-14T10:00:00Z',
      visit_date: '2026-11-14', patient_name: 'مريض ص', patient_phone: '+201012345678',
      contact_requested: false, overall_rating: 2, severity: 'medium',
      issue_summary: 'انتظار طويل' },
  ],
});

describe('feedback dashboard pure domain logic (issue #164)', () => {
  test('filters marshal into RPC arguments: blank strings become null', () => {
    const args = feedbackDashboardArgs({
      fromDate: '2026-10-16', toDate: '2026-11-15',
      service: '', doctor: '  dr-a  ', rating: '', label: 'negative',
    });
    assert.deepEqual(args, {
      p_date_from: '2026-10-16',
      p_date_to: '2026-11-15',
      p_service: null,
      p_doctor: 'dr-a',
      p_rating: null,
      p_label: 'negative',
    });
    assert.deepEqual(feedbackDashboardArgs({ fromDate: '', toDate: '', service: '', doctor: '', rating: 3, label: '' }), {
      p_date_from: null, p_date_to: null, p_service: null, p_doctor: null, p_rating: 3, p_label: null,
    });
  });

  test('default filters cover the last 30 Cairo days through today', () => {
    const filters = defaultFeedbackFilters();
    assert.match(filters.fromDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(filters.toDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(filters.service, '');
    assert.equal(filters.doctor, '');
    assert.equal(filters.rating, '');
    assert.equal(filters.label, '');
    // The window spans 30 days inclusive.
    const from = new Date(`${filters.fromDate}T00:00:00Z`).getTime();
    const to = new Date(`${filters.toDate}T00:00:00Z`).getTime();
    assert.equal(Math.round((to - from) / 86400000), 29);
  });

  test('the seven area categories carry bilingual labels', () => {
    for (const language of ['ar', 'en']) {
      assert.equal(typeof feedbackCategoryLabel('waiting_time', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('staff', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('doctor_communication', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('facilities', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('pricing', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('cleanliness', language), 'string');
      assert.equal(typeof feedbackCategoryLabel('other', language), 'string');
    }
    assert.notEqual(feedbackCategoryLabel('staff', 'ar'), feedbackCategoryLabel('staff', 'en'));
    // An unknown value degrades to the raw identifier, never undefined.
    assert.equal(feedbackCategoryLabel('mystery', 'en'), 'mystery');
  });

  test('rates format as percentages and degrade when undefined', () => {
    assert.equal(formatFeedbackRate(0.25, 'en'), '25%');
    assert.equal(formatFeedbackRate(0.5, 'ar'), '50%');
    assert.equal(formatFeedbackRate(null, 'en'), '—');
    assert.equal(formatFeedbackRate(null, 'ar'), '—');
    assert.equal(formatFeedbackRate(undefined, 'en'), '—');
  });

  test('English summary names every KPI and highlights contact requests', () => {
    const text = feedbackDashboardSummaryText(report(), 'en');
    assert.match(text, /Feedback in the period: 8/);
    assert.match(text, /Average rating out of 5: 3\.4\/5/);
    assert.match(text, /Analyzed: 6/);
    assert.match(text, /Satisfaction rate: 50%/);
    assert.match(text, /Contact requests: 25%/);
    assert.match(text, /recent negative feedback: 2/);
    assert.match(text, /waiting for a reply: 1/);
  });

  test('Arabic summary carries the same counts for screen readers', () => {
    const text = feedbackDashboardSummaryText(report(), 'ar');
    assert.match(text, /التقييمات في الفترة: 8/);
    assert.match(text, /متوسط التقييم من 5: 3\.4\/5/);
    assert.match(text, /نسبة الرضا: 50%/);
    assert.match(text, /طلبات التواصل: 25%/);
    assert.match(text, /التقييمات السلبية الحديثة: 2/);
  });

  test('missing entries degrade to zero instead of undefined', () => {
    const sparse = report();
    sparse.overview = {
      total_submissions: 0, average_rating: null, analyzed: 0,
      satisfaction_rate: null, contact_request_rate: null,
    };
    sparse.recent_negative = [];
    const text = feedbackDashboardSummaryText(sparse, 'en');
    assert.match(text, /Feedback in the period: 0/);
    assert.match(text, /recent negative feedback: 0/);
    assert.match(text, /waiting for a reply: 0/);
  });
});
