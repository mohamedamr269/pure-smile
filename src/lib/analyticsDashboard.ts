export type AnalyticsDatePreset = 'today' | 'last7' | 'last30' | 'thisMonth' | 'custom';

const cairoDay = (date: Date): string => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(date);

const shiftDay = (day: string, amount: number): string => {
  const date = new Date(`${day}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
};

export function analyticsDateRange(
  preset: AnalyticsDatePreset,
  now = new Date(),
  customFrom = '',
  customTo = '',
): { fromDate: string; toDate: string } {
  if (preset === 'custom') return { fromDate: customFrom, toDate: customTo };
  const today = cairoDay(now);
  if (preset === 'today') return { fromDate: today, toDate: today };
  if (preset === 'last7') return { fromDate: shiftDay(today, -6), toDate: today };
  if (preset === 'last30') return { fromDate: shiftDay(today, -29), toDate: today };
  return { fromDate: `${today.slice(0, 7)}-01`, toDate: today };
}

/** Previous inclusive date window with the same number of calendar days. */
export function previousEquivalentDateRange(fromDate: string, toDate: string): { fromDate: string; toDate: string } | null {
  if (!validDay(fromDate) || !validDay(toDate) || fromDate > toDate) return null;
  const day = 24 * 60 * 60 * 1000;
  const start = Date.parse(`${fromDate}T00:00:00.000Z`);
  const end = Date.parse(`${toDate}T00:00:00.000Z`);
  const span = Math.round((end - start) / day) + 1;
  const asDate = (value: number) => new Date(value).toISOString().slice(0, 10);
  return { fromDate: asDate(start - span * day), toDate: asDate(start - day) };
}

export function analyticsAxisTicks(max: number, integerValues: boolean): number[] {
  const safeMax = Math.max(1, max);
  const middle = integerValues ? Math.ceil(safeMax / 2) : safeMax / 2;
  return [...new Set([0, middle, safeMax])];
}

/** Split an observed daily series at unknown dates so lines never imply missing values. */
export function observedSeriesSegments(values: Array<number | null>): Array<Array<{ index: number; value: number }>> {
  const segments: Array<Array<{ index: number; value: number }>> = [];
  values.forEach((value, index) => {
    if (value == null) return;
    const last = segments[segments.length - 1];
    if (index === 0 || values[index - 1] == null) segments.push([{ index, value }]);
    else last?.push({ index, value });
  });
  return segments;
}

function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Keep calendar spacing while marking absent observations as unknown instead of inventing zero values. */
type SparseDailyRow<T, DateKey extends keyof T> = { [K in keyof T]: K extends DateKey ? T[K] : T[K] | null };

export function dailySeriesWithGaps<T extends Record<string, string | number>>(
  rows: T[],
  fromDate: string,
  toDate: string,
  dateKey: keyof T,
): Array<SparseDailyRow<T, typeof dateKey>> {
  if (!validDay(fromDate) || !validDay(toDate) || fromDate > toDate) return [];
  const byDay = new Map(rows.map((row) => [String(row[dateKey]), row]));
  const template = rows[0];
  const result: Array<SparseDailyRow<T, typeof dateKey>> = [];
  for (let day = fromDate, count = 0; day <= toDate && count < 3700; day = shiftDay(day, 1), count += 1) {
    const existing = byDay.get(day);
    if (existing) {
      result.push(existing as SparseDailyRow<T, typeof dateKey>);
      continue;
    }
    if (!template) continue;
    const empty = Object.fromEntries(Object.entries(template).map(([key, value]) => [
      key,
      key === dateKey ? day : typeof value === 'number' ? null : null,
    ])) as T;
    result.push(empty as SparseDailyRow<T, typeof dateKey>);
  }
  return result;
}

export function localizedCairoDate(value: string, language: 'ar' | 'en'): string {
  if (!validDay(value)) return value;
  return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone: 'Africa/Cairo', day: 'numeric', month: 'short', year: 'numeric',
  }).format(new Date(`${value}T12:00:00.000Z`));
}
