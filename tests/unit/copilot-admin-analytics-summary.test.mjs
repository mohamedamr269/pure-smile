// Unit tests for the copilot administrator finance/analytics summary texts
// (issue #187): the builders restate server-calculated figures only, keep
// the booked-value (price snapshot) family separate from the recorded
// ledger family, and surface the server filter note.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminFinanceSummaryText,
  adminKpiSummaryText,
} from '../../src/lib/adminAnalyticsSummary.ts';

const financeReport = (overrides = {}) => ({
  date_range: { from: '2026-10-17', to: '2026-11-16' },
  finance: {
    currency: 'EGP',
    total_revenue: 1250,
    total_expenses: 400,
    net_income: 850,
    daily_ledger: [],
    monthly_ledger: [{ month: '2026-11', revenue: 1250, expenses: 400, net: 850 }],
  },
  booked_value: {
    currency: 'EGP',
    total_booked: 3000,
    unpriced_appointments: 2,
    note: 'Booked values cover appointments in the range; ledger entries follow their entry_date.',
  },
  ...overrides,
});

const kpiReport = (overrides = {}) => ({
  date_range: { from: '2026-10-17', to: '2026-11-16' },
  currency: 'EGP',
  filters: { doctor: null, service: null, status: null },
  kpis: {
    attendance: {
      counts: { pending: 3, confirmed: 4, cancelled: 2, completed: 11 },
      resolved_visits: 13,
      pre_visit_cancellations: 2,
      no_show: 1,
      attendance_rate: 0.8462,
      no_show_rate: 0.0769,
      per_doctor: [],
    },
    retention: {
      new_patients: 5, returning_patients: 8, rebooking_anchors: 10,
      rebooked_30: 4, rebooked_90: 6, waitlist_created: 7, waitlist_booked: 5,
      waitlist_waiting: 2, waitlist_conversion_rate: 0.7143,
    },
    utilization: {
      published_minutes: 2400, booked_minutes: 1560, closed_days: 2,
      utilization_rate: 0.65, per_doctor: [],
    },
    money: {
      snapshots: {
        booked_total: 3000, priced_appointments: 18, unpriced_appointments: 2,
        avg_visit_sum_egp: 3000, avg_visit_count: 18, avg_visit_value_egp: 166.6667,
      },
      ledger: {
        revenue: 1250, expenses: 400, net: 850,
        filter_note: 'Ledger amounts follow entry_date only; doctor/service/status filters do not apply.',
      },
    },
    operations: {
      lead: { minutes_total: 43200, count: 20, avg_lead_days: 1.5 },
      reschedule: { count: 2, visits: 2 },
      busiest_weekday: { weekday: 3, count: 6 },
      busiest_hour: { hour: 17, count: 5 },
      notifications: { pending: 1, sending: 0, sent: 14, cancelled: 2, failed: 0 },
    },
  },
  ...overrides,
});

describe('adminFinanceSummaryText', () => {
  test('restates ledger and booked-value families separately in English', () => {
    const text = adminFinanceSummaryText(financeReport(), 'en');
    assert.ok(text.includes('1,250 EGP'), text);
    assert.ok(text.includes('400 EGP'), text);
    assert.ok(text.includes('850 EGP'), text);
    assert.ok(text.includes('3,000 EGP'), text);
    assert.ok(text.includes('2 unpriced appointments'), text);
    assert.ok(text.includes('separate'), text);
    assert.ok(text.includes('no patient-identifying details'), text);
    assert.ok(text.includes('Booked-value filter note: Booked values cover appointments'), text);
  });

  test('restates the same figures in Arabic', () => {
    const text = adminFinanceSummaryText(financeReport(), 'ar');
    assert.ok(text.includes('2026-10-17'), text);
    assert.ok(text.includes('١٬٢٥٠'), text);
    assert.ok(text.includes('ج.م'), text);
    assert.ok(text.includes('لا تتضمن تفاصيل تعريف المرضى'), text);
  });

  test('omits the filter-note sentence when the server sends none', () => {
    const report = financeReport();
    report.booked_value.note = undefined;
    const text = adminFinanceSummaryText(report, 'en');
    assert.ok(!text.includes('Ledger filter note'), text);
    assert.ok(!text.includes('Booked-value filter note'), text);
  });

  test('presents ledger and booked-value notes as independent sentences', () => {
    const report = financeReport({ finance: { ...financeReport().finance, filter_note: 'Ledger amounts follow entry_date only.' } });
    const text = adminFinanceSummaryText(report, 'en');
    assert.ok(text.includes('Ledger filter note: Ledger amounts follow entry_date only.'), text);
    assert.ok(text.includes('Booked-value filter note: Booked values cover appointments'), text);
  });
});

describe('adminKpiSummaryText', () => {
  test('restates attendance, utilization, and both money families in English', () => {
    const text = adminKpiSummaryText(kpiReport(), 'en');
    assert.ok(text.includes('13 resolved visits'), text);
    assert.ok(text.includes('attendance 84.6%'), text);
    assert.ok(text.includes('no-show 7.7%'), text);
    assert.ok(text.includes('utilization 65.0%'), text);
    assert.ok(text.includes('3,000 EGP'), text);
    assert.ok(text.includes('1,250 EGP'), text);
    assert.ok(text.includes('850 EGP'), text);
    assert.ok(text.includes('distinct'), text);
    assert.ok(text.includes('Ledger amounts follow entry_date'), text);
    assert.ok(text.includes('no patient-identifying details'), text);
  });

  test('restates the same KPIs in Arabic', () => {
    const text = adminKpiSummaryText(kpiReport(), 'ar');
    assert.ok(text.includes('١٣'), text);
    assert.ok(text.includes('عائلتان منفصلتان'), text);
    assert.ok(text.includes('لا تتضمن تفاصيل تعريف المرضى'), text);
  });

  test('renders null rates as not available instead of a fabricated number', () => {
    const report = kpiReport();
    report.kpis.attendance.attendance_rate = null;
    report.kpis.attendance.no_show_rate = null;
    report.kpis.utilization.utilization_rate = null;
    const text = adminKpiSummaryText(report, 'en');
    assert.equal(text.split('not available').length - 1, 3, 'each null rate is reported as not available');
    assert.ok(!text.includes('NaN'), text);
  });
});
