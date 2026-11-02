import type { ClinicAnalytics } from './clinicOperations';

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}

export function clinicAnalyticsExportRows(report: ClinicAnalytics, language: 'ar' | 'en'): Array<Array<string | number>> {
  const ar = language === 'ar';
  const rows: Array<Array<string | number>> = [
    [ar ? 'تقرير Pure Smile' : 'Pure Smile report'],
    [ar ? 'الفترة' : 'Date range', `${report.date_range.from} – ${report.date_range.to}`],
    [ar ? 'العملة' : 'Currency', ar ? 'ج.م' : 'EGP'],
    [ar ? 'الطبيب' : 'Doctor', report.filters.doctor ?? (ar ? 'الكل' : 'All')],
    [ar ? 'الخدمة' : 'Service', report.filters.service ?? (ar ? 'الكل' : 'All')],
    [ar ? 'حالة الحجز' : 'Appointment status', report.filters.status ?? (ar ? 'الكل' : 'All')],
    [ar ? 'عدد المواعيد' : 'Appointments', report.summary.total_appointments],
    [ar ? 'المرضى الفريدون' : 'Unique patients', report.summary.unique_patients],
    [ar ? 'الحالة' : 'Status', ar ? 'العدد' : 'Count'],
    ...Object.entries(report.summary.status_breakdown).map(([status, count]) => [status, count] as Array<string | number>),
    [ar ? 'الإيرادات المسجلة' : 'Recorded revenue', report.finance.total_revenue],
    [ar ? 'المصروفات المسجلة' : 'Recorded expenses', report.finance.total_expenses],
    [ar ? 'الصافي المسجل' : 'Recorded net', report.finance.net_income],
    [ar ? 'ملاحظة دفتر الحسابات' : 'Ledger filter note', report.finance.filter_note ?? ''],
    [],
    [ar ? 'الطبيب' : 'Doctor', ar ? 'الزيارات المكتملة' : 'Completed visits'],
    ...report.completed_visits_per_doctor.map((doctor) => [
      ar ? doctor.doctor_name_ar : doctor.doctor_name_en, doctor.completed_count,
    ]),
    [],
    [ar ? 'الخدمة' : 'Service', ar ? 'عدد الطلبات' : 'Requested volume'],
    ...report.service_volumes.map((service) => [
      ar ? service.service_name_ar : service.service_name_en, service.volume,
    ]),
    [],
    [ar ? 'التاريخ' : 'Date', ar ? 'الإيرادات' : 'Revenue', ar ? 'المصروفات' : 'Expenses', ar ? 'الصافي' : 'Net'],
    ...report.finance.daily_ledger.map((day) => [day.date, day.revenue, day.expenses, day.net]),
    [],
    [ar ? 'الشهر' : 'Month', ar ? 'الإيرادات' : 'Revenue', ar ? 'المصروفات' : 'Expenses', ar ? 'الصافي' : 'Net'],
    ...report.finance.monthly_ledger.map((month) => [month.month, month.revenue, month.expenses, month.net]),
  ];
  return rows;
}

export type AnalyticsExportAdapter = {
  spreadsheet: (rows: Array<Array<string | number>>, filename: string) => void | Promise<void>;
  printPdf: (html: string) => void;
};

export async function exportClinicAnalytics(
  format: 'xlsx' | 'pdf',
  report: ClinicAnalytics,
  language: 'ar' | 'en',
  adapter: AnalyticsExportAdapter = browserAnalyticsExportAdapter(),
): Promise<void> {
  const rows = clinicAnalyticsExportRows(report, language);
  if (format === 'xlsx') {
    await adapter.spreadsheet(rows, `pure-smile-report-${report.date_range.from}-${report.date_range.to}.xlsx`);
    return;
  }

  const ar = language === 'ar';
  const htmlRows = rows.filter((row) => row.length > 0).map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('');
  adapter.printPdf(`<!doctype html><html lang="${ar ? 'ar' : 'en'}" dir="${ar ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>${ar ? 'تقرير Pure Smile' : 'Pure Smile report'}</title><style>body{font-family:Arial,sans-serif;padding:24px;color:#172033}h1{font-size:22px}table{border-collapse:collapse;width:100%}td{border:1px solid #d1d5db;padding:8px;text-align:start}@media print{body{padding:0}}</style></head><body><h1>${ar ? 'تقرير Pure Smile' : 'Pure Smile report'}</h1><table>${htmlRows}</table><script>window.addEventListener('load',()=>window.print())</script></body></html>`);
}

function browserAnalyticsExportAdapter(): AnalyticsExportAdapter {
  return {
    async spreadsheet(rows, filename) {
      const XLSX = await import('xlsx');
      const worksheet = XLSX.utils.aoa_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Clinic Report');
      XLSX.writeFile(workbook, filename);
    },
    printPdf(html) {
      const printWindow = window.open('', '_blank');
      if (!printWindow) throw new Error('Popup blocked');
      printWindow.opener = null;
      printWindow.document.open();
      printWindow.document.write(html);
      printWindow.document.close();
    },
  };
}

