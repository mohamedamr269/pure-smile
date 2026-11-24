import { bilingual } from '../lib/language-context';
import type { AnalyticsDatePreset } from '../lib/analyticsDashboard';
import { Loader2, RefreshCw } from 'lucide-react';

type Props = {
  language: 'ar' | 'en';
  preset: AnalyticsDatePreset;
  fromDate: string;
  toDate: string;
  onPresetChange: (preset: AnalyticsDatePreset) => void;
  onFromDateChange: (value: string) => void;
  onToDateChange: (value: string) => void;
  onRefresh: () => void;
  loading: boolean;
  refreshLabel: string;
};

const PRESETS: Array<{ key: AnalyticsDatePreset; ar: string; en: string }> = [
  { key: 'today', ar: 'اليوم', en: 'Today' },
  { key: 'last7', ar: 'آخر 7 أيام', en: 'Last 7 days' },
  { key: 'last30', ar: 'آخر 30 يومًا', en: 'Last 30 days' },
  { key: 'thisMonth', ar: 'هذا الشهر', en: 'This month' },
  { key: 'custom', ar: 'مخصص', en: 'Custom' },
];

export default function AnalyticsDateFilter({
  language, preset, fromDate, toDate, onPresetChange, onFromDateChange, onToDateChange,
  onRefresh, loading, refreshLabel,
}: Props) {
  return (
    <div className="space-y-2 sm:col-span-2" data-testid="analytics-date-filter">
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label={bilingual(language, 'نطاق التاريخ', 'Date range')}>
        {PRESETS.map((item) => (
          <button
            key={item.key}
            type="button"
            aria-pressed={preset === item.key}
            className={`rounded-md px-2 py-1 text-[11px] font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-600 ${preset === item.key ? 'bg-primary-600 text-white' : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'}`}
            onClick={() => onPresetChange(item.key)}
          >
            {bilingual(language, item.ar, item.en)}
          </button>
        ))}
        <button className="btn-outline ms-auto text-xs" disabled={loading} onClick={onRefresh}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCw className="h-4 w-4" aria-hidden />}
          {refreshLabel}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs">
          {bilingual(language, 'من تاريخ (القاهرة)', 'From date (Cairo)')}
          <input type="date" className="input-field mt-1" value={fromDate} onChange={(event) => onFromDateChange(event.target.value)} />
        </label>
        <label className="text-xs">
          {bilingual(language, 'إلى تاريخ (القاهرة)', 'Through date (Cairo)')}
          <input type="date" className="input-field mt-1" min={fromDate} value={toDate} onChange={(event) => onToDateChange(event.target.value)} />
        </label>
      </div>
    </div>
  );
}
