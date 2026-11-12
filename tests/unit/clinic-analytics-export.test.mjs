import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { clinicAnalyticsExportRows, exportClinicAnalytics } from '../../src/lib/clinicAnalyticsExport.ts';

const report = {
  ok: true,
  code: null,
  date_range: { from: '2026-11-01', to: '2026-11-30' },
  currency: 'EGP',
  filters: { doctor: 'dr-test', service: 'svc-test', status: 'completed' },
  summary: { total_appointments: 4, unique_patients: 3, status_breakdown: { confirmed: 1, completed: 2, cancelled: 1, pending: 0 } },
  completed_visits_per_doctor: [{ doctor_slug: 'dr-test', doctor_name_ar: 'طبيب اختبار', doctor_name_en: 'Dr Test', completed_count: 2 }],
  service_volumes: [{ service_slug: 'svc-test', service_name_ar: '<script>alert(1)</script>', service_name_en: '<script>alert(1)</script>', volume: 4 }],
  finance: {
    currency: 'EGP', total_revenue: 500, total_expenses: 120, net_income: 380,
    filter_note: 'Finance follows the selected date range only.',
    daily_ledger: [{ date: '2026-11-02', revenue: 500, expenses: 120, net: 380 }],
    monthly_ledger: [{ month: '2026-11', revenue: 500, expenses: 120, net: 380 }],
  },
  booked_value: {
    currency: 'EGP', total_booked: 1200, unpriced_appointments: 1,
    note: 'Booked value is the saved appointment-time price snapshot; it is not collected revenue.',
  },
  charts: {
    daily_volume: [{ date: '2026-11-02', total: 4, confirmed: 1, completed: 2, cancelled: 1, pending: 0 }],
    booked_value_daily: [{ date: '2026-11-02', booked_total: 1200, unpriced_visits: 1 }],
    doctor_performance: [{ doctor_slug: 'dr-test', doctor_name_ar: 'د. تجربة', doctor_name_en: 'Dr Test', appointment_count: 4, completed_count: 2, booked_total: 1200, unpriced_count: 1 }],
    service_booked_value: [{ service_slug: 'svc-test', service_name_ar: '<script>alert(1)</script>', service_name_en: '<script>alert(1)</script>', item_count: 4, booked_total: 1200, unpriced_items: 0 }],
  },
};

describe('admin analytics export seam (issue #52)', () => {
  test('spreadsheet export uses the displayed filters, recorded totals, and daily/monthly ledgers', async () => {
    let exported;
    await exportClinicAnalytics('xlsx', report, 'en', {
      spreadsheet: (rows, filename) => { exported = { rows, filename }; },
      printPdf: () => assert.fail('XLSX export should not invoke the PDF adapter'),
    });

    assert.equal(exported.filename, 'pure-smile-report-2026-11-01-2026-11-30.xlsx');
    assert.ok(exported.rows.some((row) => row[0] === 'Doctor' && row[1] === 'dr-test'));
    assert.ok(exported.rows.some((row) => row[0] === 'Service' && row[1] === 'svc-test'));
    assert.ok(exported.rows.some((row) => row[0] === 'Appointment status' && row[1] === 'completed'));
    assert.ok(exported.rows.some((row) => row[0] === 'Recorded revenue' && row[1] === 500));
    assert.ok(exported.rows.some((row) => row[0] === 'Recorded expenses' && row[1] === 120));
    assert.ok(exported.rows.some((row) => row[0] === '2026-11-02' && row[3] === 380));
    assert.ok(exported.rows.some((row) => row[0] === '2026-11' && row[3] === 380));
    // Issue #87: booked value rows carry the explicit not-revenue wording and
    // stay in metrics of their own section, separated from ledger amounts.
    assert.ok(exported.rows.some((row) => String(row[0]).includes('not collected revenue') && row[1] === 1200));
    assert.ok(exported.rows.some((row) => row[0] === 'Appointments without a saved price' && row[1] === 1));
    assert.ok(exported.rows.some((row) => row[0] === '2026-11-02' && row[1] === 1200 && row[2] === 1));
    assert.ok(exported.rows.some((row) => row[0] === 'Dr Test' && row[3] === 1200));
    assert.ok(exported.rows.some((row) => row[0] === '<script>alert(1)</script>' && row[2] === 1200));
  });

  test('PDF report escapes report text and preserves Arabic document direction', async () => {
    let html;
    await exportClinicAnalytics('pdf', report, 'ar', {
      spreadsheet: () => assert.fail('PDF export should not invoke the spreadsheet adapter'),
      printPdf: (value) => { html = value; },
    });

    assert.match(html, /lang="ar" dir="rtl"/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<td><script>alert/);
    assert.match(html, /380/);
  });
});

