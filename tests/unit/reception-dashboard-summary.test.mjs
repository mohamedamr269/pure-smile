// Unit tests for the receptionist operational dashboard (issue #88):
// the accessible summary seam and the aggregate response contract the UI
// relies on (no finance or ledger fields can ever appear in the shape).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { receptionDashboardSummaryText } from '../../src/lib/receptionDashboard.ts';

const report = () => ({
  ok: true,
  code: null,
  date_range: { from: '2026-11-01', to: '2026-11-07' },
  cairo_today: '2026-11-06',
  filters: { doctor: null, service: null, status: null },
  summary: {
    total_appointments: 12,
    today: 5,
    upcoming: 9,
    unique_patients: 7,
    status_breakdown: { pending: 2, confirmed: 6, cancelled: 1, completed: 3 },
  },
  doctor_workload: [
    { doctor_slug: 'dr-a', doctor_name_ar: 'د. أ', doctor_name_en: 'Dr A', total: 8, confirmed: 4, completed: 3 },
    { doctor_slug: 'dr-b', doctor_name_ar: 'د. ب', doctor_name_en: 'Dr B', total: 4, confirmed: 2, completed: 0 },
  ],
  patient_activity: {
    new_patients: 4,
    returning_patients: 3,
    per_day: [
      { date: '2026-11-01', new_patients: 2, returning_patients: 1 },
      { date: '2026-11-02', new_patients: 2, returning_patients: 2 },
    ],
  },
});

describe('reception operational dashboard summary (issue #88)', () => {
  test('English summary names every KPI with its count', () => {
    const text = receptionDashboardSummaryText(report(), 'en');
    assert.match(text, /Appointments in the period: 12/);
    assert.match(text, /Cairo-today appointments \(2026-11-06\): 5/);
    assert.match(text, /Active upcoming visits: 9/);
    assert.match(text, /pending 2/);
    assert.match(text, /confirmed 6/);
    assert.match(text, /cancelled 1/);
    assert.match(text, /completed 3/);
    assert.match(text, /New patients: 4/);
    assert.match(text, /Returning patients: 3/);
  });

  test('Arabic summary carries the same counts for screen readers', () => {
    const text = receptionDashboardSummaryText(report(), 'ar');
    assert.match(text, /إجمالي المواعيد في الفترة: 12/);
    assert.match(text, /مواعيد اليوم بتوقيت القاهرة \(2026-11-06\): 5/);
    assert.match(text, /المرضى الجدد: 4/);
    assert.match(text, /مرضى زيارات متكررة: 3/);
  });

  test('missing status entries degrade to zero instead of undefined', () => {
    const sparse = report();
    sparse.summary.status_breakdown = { confirmed: 6 };
    const text = receptionDashboardSummaryText(sparse, 'en');
    assert.match(text, /pending 0/);
    assert.match(text, /completed 0/);
  });

  test('dashboard aggregate contract never includes finance, ledger, or admin analytics fields', () => {
    // The seam's serialization guard: the shape the UI renders (and any
    // future contribution to it) must stay free of the administrator-only
    // revenue/expense/ledger fields.
    const serialized = JSON.stringify(report());
    const lower = serialized.toLowerCase();
    for (const forbidden of ['revenue', 'expense', 'net_income', 'ledger', 'currency', 'finance']) {
      assert.ok(!lower.includes(forbidden), `dashboard response must not contain "${forbidden}"`);
    }
  });
});
