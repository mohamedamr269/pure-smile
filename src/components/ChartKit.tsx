// Interactive chart kit for the administrator analytics panel (issue #87).
//
// Dependency-free responsive SVG charts (VS Code Vite starter ships no chart
// library). Every chart carries:
//   * hover/focus tooltips with the exact values,
//   * per-element accessible labels (category + series + exact value),
//   * a collapsible exact-value table for touch users and assistive
//     technology,
//   * an explicit empty state when the filtered range holds no data.
//
// Time axes stay left-to-right in both languages (dates read naturally that
// way); labels, tooltips, and the summary are bilingual.

import { useState } from 'react';
import { bilingual, useLanguage } from '../lib/language-context';
import { analyticsAxisTicks, observedSeriesSegments } from '../lib/analyticsDashboard';

export type ChartSeries = {
  key: string;
  label: string;
  color: string;
  values: Array<number | null>;
};

export type DonutSlice = {
  key: string;
  label: string;
  value: number;
  color: string;
};

type ValueFormat = (value: number) => string;

const PLOT = { top: 12, right: 8, bottom: 30, left: 52 };
const VIEW_W = 420;
const VIEW_H = 240;

function EmptyState({ message }: { message: string }) {
  return <div className="flex h-40 items-center justify-center rounded-lg border border-dashed border-neutral-300 text-sm text-neutral-500">{message}</div>;
}

function Legend({
  items,
  visibleKeys,
  onToggle,
  label,
}: {
  items: Array<{ key: string; label: string; color: string }>;
  visibleKeys: Set<string>;
  onToggle: (key: string) => void;
  label: string;
}) {
  return (
    <ul className="mb-1 flex flex-wrap gap-1 text-xs text-neutral-600" role="group" aria-label={label}>
      {items.map((item) => {
        const visible = visibleKeys.has(item.key);
        return (
        <li key={item.key}>
          <button type="button" aria-pressed={visible} onClick={() => onToggle(item.key)}
            className="inline-flex items-center gap-1.5 rounded px-1.5 py-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-700">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: item.color, opacity: visible ? 1 : 0.25 }} aria-hidden />
            <span className={visible ? '' : 'line-through opacity-60'}>{item.label}</span>
          </button>
        </li>
        );
      })}
    </ul>
  );
}

// Absolute tooltip box anchored at the hovered category column.
function HoverTooltip({
  category,
  rows,
  positionPct,
  formatValue,
  language,
}: {
  category: string;
  rows: Array<{ key: string; label: string; color: string; value: number | null; share?: number }>;
  positionPct: number;
  formatValue: ValueFormat;
  language: 'ar' | 'en';
}) {
  const formatShare = new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 1 });
  return (
    <div
      className="pointer-events-none absolute top-1 z-10 -translate-x-1/2 rounded-lg border border-neutral-200 bg-white/95 px-3 py-2 text-xs shadow-md"
      style={{ left: `${positionPct}%` }}
      role="status"
    >
      <p className="font-semibold text-neutral-700">{category}</p>
      {rows.length === 0
        ? <p className="text-neutral-500">{bilingual(language, 'لا قيم', 'No values')}</p>
        : (
          <ul className="mt-0.5 space-y-0.5">
            {rows.map((row) => (
              <li key={row.key} className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: row.color }} aria-hidden />
                <span className="text-neutral-600">{row.label}</span>
                <span className="font-semibold text-neutral-800">{row.value == null ? bilingual(language, 'لا توجد ملاحظة', 'No observation') : formatValue(row.value)}</span>
                {row.share != null && <span className="text-neutral-500">{formatShare.format(row.share)}%</span>}
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}

// Collapsible exact-value table: the accessible summary for touch and AT.
function ExactValuesTable({
  caption,
  columns,
  rows,
  formatValue,
}: {
  caption: string;
  columns: string[];
  rows: Array<{ label: string; values: Array<number | null> }>;
  formatValue: ValueFormat;
}) {
  return (
    <details className="mt-1 text-xs">
      <summary className="cursor-pointer text-neutral-500 hover:text-neutral-800">{caption}</summary>
      <div className="mt-1 overflow-x-auto">
        <table className="w-full min-w-72 border-collapse text-neutral-700">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              <th scope="col" className="border-b py-1 pe-2 text-start font-medium"> </th>
              {columns.map((column) => (
                <th key={column} scope="col" className="border-b py-1 pe-2 text-start font-medium">{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row" className="py-1 pe-2 text-start font-medium">{row.label}</th>
                {row.values.map((value, index) => (
                  <td key={columns[index] ?? index} className="py-1 pe-2">{value == null ? '—' : formatValue(value)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function toggleKey(keys: Set<string>, key: string): Set<string> {
  const next = new Set(keys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function tooltipRows(series: ChartSeries[], index: number): Array<{ key: string; label: string; color: string; value: number | null; share?: number }> {
  const categoryTotal = series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0);
  const rows = series.map((item) => {
    const value = item.values[index];
    return { key: item.key, label: item.label, color: item.color, value,
      ...(value != null && series.length > 1 && categoryTotal > 0 ? { share: Math.round((value / categoryTotal) * 1000) / 10 } : {}) };
  });
  return rows.filter((row) => row.value == null || series.length === 1 || row.value !== 0);
}

function categoryAriaLabel(category: string, series: ChartSeries[], index: number, formatValue: ValueFormat): string {
  const parts = series.map((item) => `${item.label}: ${item.values[index] == null ? 'no observation' : formatValue(item.values[index] as number)}`);
  return `${category} — ${parts.join(', ')}`;
}

function scaleMax(series: ChartSeries[]): number {
  const max = Math.max(0, ...series.flatMap((item) => item.values.filter((value): value is number => value != null)));
  if (max <= 0) return 10;
  // Round up to a comfortable axis maximum.
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const top = Math.ceil(max / magnitude) * magnitude;
  return top > max ? top : top + magnitude;
}

function axisTicks(yMax: number, series: ChartSeries[]): number[] {
  const integerCounts = series.length > 0 && series.every((item) => item.values.every((value) => value == null || Number.isInteger(value)));
  return analyticsAxisTicks(yMax, integerCounts);
}

// One shared default formatter (bilingual number style) for every chart.
function defaultFormat(language: 'ar' | 'en'): ValueFormat {
  return (value: number) => new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 2 }).format(value);
}

const TICK_CHAR_LIMIT = 12;
const MIN_CATEGORY_TICK_GAP = 64;

function shortLabel(value: string): string {
  if (value.length <= TICK_CHAR_LIMIT) return value;
  // Dates collapse to their variable part; long names truncate.
  return value.length > 5 && /^\d{4}-/.test(value) ? value.slice(5) : `${value.slice(0, TICK_CHAR_LIMIT - 1)}…`;
}

function categoryTickIndices(count: number, band: number): Set<number> {
  const interval = Math.max(1, Math.ceil(MIN_CATEGORY_TICK_GAP / band));
  const indices = new Set<number>();
  for (let index = 0; index < count; index += interval) indices.add(index);
  if (count > 0) {
    const last = count - 1;
    const selected = [...indices];
    const previous = selected[selected.length - 1];
    if (previous !== undefined && previous !== last && (last - previous) * band < MIN_CATEGORY_TICK_GAP) {
      indices.delete(previous);
    }
    indices.add(last);
  }
  return indices;
}

function categoryTickLabel(value: string, band: number): string {
  const maxCharacters = Math.max(4, Math.min(TICK_CHAR_LIMIT, Math.floor((band * 2 - 8) / 5.5)));
  const characters = Array.from(value);
  if (characters.length <= maxCharacters) return value;
  return `${characters.slice(0, maxCharacters - 1).join('')}…`;
}

export function BarChart({
  categories,
  series,
  formatValue,
  emptyMessage,
  tableCaption,
  ariaLabel,
  onCategorySelect,
}: {
  categories: string[];
  series: ChartSeries[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
  onCategorySelect?: (index: number) => void;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<number | null>(null);
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(() => new Set(series.map((item) => item.key)));
  const visibleSeries = series.filter((item) => visibleKeys.has(item.key));
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (categories.length === 0) return <EmptyState message={emptyMessageBilingual} />;

  const yMax = scaleMax(visibleSeries);
  const band = (VIEW_W - PLOT.left - PLOT.right) / categories.length;
  const visibleTicks = categoryTickIndices(categories.length, band);
  const plotH = VIEW_H - PLOT.top - PLOT.bottom;
  const innerBar = Math.min(band / Math.max(1, visibleSeries.length), 26);
  const barW = Math.max(3, Math.min(innerBar - 3, 22));

  return (
    <div>
      <Legend items={series.map((item) => ({ key: item.key, label: item.label, color: item.color }))}
        visibleKeys={visibleKeys} onToggle={(key) => setVisibleKeys((current) => toggleKey(current, key))}
        label={bilingual(language, 'إظهار أو إخفاء سلاسل الرسم', 'Show or hide chart series')} />
      {visibleSeries.length === 0 ? <EmptyState message={emptyMessageBilingual} /> : <>
      <div className="relative">
        {hovered !== null && (
          <HoverTooltip
            category={categories[hovered]}
            rows={tooltipRows(visibleSeries, hovered)}
            positionPct={((hovered + 0.5) / categories.length) * 100}
            formatValue={valueFormat}
            language={language}
          />
        )}
        <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className="block h-auto w-full" role="img" aria-label={ariaLabel}>
          {axisTicks(yMax, visibleSeries).map((tick) => {
            const y = PLOT.top + plotH * (1 - tick / yMax);
            return (
              <g key={tick}>
                <line x1={PLOT.left} x2={VIEW_W - PLOT.right} y1={y} y2={y} stroke="#e5e7eb" strokeWidth={1} />
                <text x={PLOT.left - 6} y={y + 4} textAnchor="end" fontSize={10} fill="#6b7280">{valueFormat(Number(tick.toPrecision(3))) }</text>
              </g>
            );
          })}
          {categories.map((category, index) => {
            const x0 = PLOT.left + band * index;
            const groupWidth = barW * visibleSeries.length + 3 * (visibleSeries.length - 1);
            const anchorX = x0 + (band - groupWidth) / 2;
            return (
              <g
                key={category}
                tabIndex={0}
                aria-label={categoryAriaLabel(category, visibleSeries, index, valueFormat)}
                onMouseEnter={() => setHovered(index)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered(null)}
                onClick={() => onCategorySelect?.(index)}
                onKeyDown={onCategorySelect ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onCategorySelect(index);
                  }
                } : undefined}
                aria-keyshortcuts={onCategorySelect ? 'Enter Space' : undefined}
                role={onCategorySelect ? 'button' : 'group'}
                className="cursor-default outline-none focus-visible:opacity-80"
              >
                <rect x={x0} y={PLOT.top} width={band} height={plotH} fill={hovered === index ? '#f8fafc' : 'transparent'} />
                {visibleSeries.map((item, seriesIndex) => {
                  const value = item.values[index];
                  if (value == null || value === 0) return null;
                  const barH = plotH * (value / yMax);
                  return (
                    <rect
                      key={item.key}
                      x={anchorX + seriesIndex * (barW + 3)}
                      y={PLOT.top + plotH - barH}
                      width={barW}
                      height={Math.max(1, barH)}
                      fill={item.color}
                      rx={2}
                    />
                  );
                })}
              </g>
            );
          })}
          {categories.map((category, index) => visibleTicks.has(index) ? (
            <text
              key={`label-${index}`}
              x={PLOT.left + band * index + band / 2}
              y={VIEW_H - 10}
              textAnchor="middle"
              fontSize={10}
              fill="#6b7280"
              direction={language === 'ar' ? 'rtl' : 'ltr'}
              unicodeBidi="plaintext"
            >
              <title>{category}</title>
              {categoryTickLabel(category, band)}
            </text>
          ) : null)}
        </svg>
      </div>
      <ExactValuesTable
        caption={tableCaption}
        rows={visibleSeries.map((item) => ({ label: item.label, values: item.values }))}
        columns={categories}
        formatValue={valueFormat}
      />
      </>}
    </div>
  );
}

export function LineChart({
  categories,
  series,
  formatValue,
  emptyMessage,
  tableCaption,
  ariaLabel,
  onCategorySelect,
  rangeBrush = false,
}: {
  categories: string[];
  series: ChartSeries[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
  onCategorySelect?: (index: number) => void;
  rangeBrush?: boolean;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<number | null>(null);
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(() => new Set(series.map((item) => item.key)));
  const visibleSeries = series.filter((item) => visibleKeys.has(item.key));
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (categories.length === 0) return <EmptyState message={emptyMessageBilingual} />;

  const startIndex = Math.min(selectedRange?.start ?? 0, categories.length - 1);
  const endIndex = Math.max(startIndex, Math.min(selectedRange?.end ?? categories.length - 1, categories.length - 1));
  const visibleCategories = categories.slice(startIndex, endIndex + 1);
  const rangedSeries = visibleSeries.map((item) => ({ ...item, values: item.values.slice(startIndex, endIndex + 1) }));
  const yMax = scaleMax(rangedSeries);
  const band = (VIEW_W - PLOT.left - PLOT.right) / visibleCategories.length;
  const plotH = VIEW_H - PLOT.top - PLOT.bottom;
  const segmentsFor = (values: Array<number | null>) => observedSeriesSegments(values)
    .map((segment) => segment.map(({ index, value }) => `${PLOT.left + band * index + band / 2},${PLOT.top + plotH * (1 - value / yMax)}`));

  return (
    <div>
      <Legend items={series.map((item) => ({ key: item.key, label: item.label, color: item.color }))}
        visibleKeys={visibleKeys} onToggle={(key) => setVisibleKeys((current) => toggleKey(current, key))}
        label={bilingual(language, 'إظهار أو إخفاء سلاسل الرسم', 'Show or hide chart series')} />
      {visibleSeries.length === 0 ? <EmptyState message={emptyMessageBilingual} /> : <>
      {rangeBrush && categories.length >= 14 && (
        <fieldset className="mb-3 rounded-lg border border-neutral-200 p-3" data-testid="chart-range-brush">
          <legend className="px-1 text-xs font-medium">{bilingual(language, 'تحديد نطاق داخل الرسم', 'Focus chart range')}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs">{bilingual(language, 'من', 'From')} {categories[startIndex]}
              <input type="range" min={0} max={endIndex} step={1} value={startIndex} aria-label={bilingual(language, 'بداية نطاق الرسم', 'Chart range start')}
                className="block w-full accent-sky-700" onChange={(event) => {
                  const start = Number(event.target.value);
                  setSelectedRange({ start, end: Math.max(start, endIndex) });
                }} />
            </label>
            <label className="text-xs">{bilingual(language, 'إلى', 'To')} {categories[endIndex]}
              <input type="range" min={startIndex} max={categories.length - 1} step={1} value={endIndex} aria-label={bilingual(language, 'نهاية نطاق الرسم', 'Chart range end')}
                className="block w-full accent-sky-700" onChange={(event) => {
                  const end = Number(event.target.value);
                  setSelectedRange({ start: Math.min(startIndex, end), end });
                }} />
            </label>
          </div>
        </fieldset>
      )}
      <div className="relative">
        {hovered !== null && (
          <HoverTooltip
            category={visibleCategories[hovered]}
            rows={tooltipRows(rangedSeries, hovered)}
            positionPct={((hovered + 0.5) / visibleCategories.length) * 100}
            formatValue={valueFormat}
            language={language}
          />
        )}
        <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className="block h-auto w-full" role="img" aria-label={ariaLabel}>
          {axisTicks(yMax, rangedSeries).map((tick) => {
            const y = PLOT.top + plotH * (1 - tick / yMax);
            return (
              <g key={tick}>
                <line x1={PLOT.left} x2={VIEW_W - PLOT.right} y1={y} y2={y} stroke="#e5e7eb" strokeWidth={1} />
                <text x={PLOT.left - 6} y={y + 4} textAnchor="end" fontSize={10} fill="#6b7280">{valueFormat(Number(tick.toPrecision(3)))}</text>
              </g>
            );
          })}
          {visibleCategories.map((category, index) => (
            // Full-height hit zone per category: keyboard focusable and stable
            // under a fat finger. First/last halves extend to the plot edges.
            <g
              key={category}
              tabIndex={0}
              role={onCategorySelect ? 'button' : 'group'}
              aria-label={categoryAriaLabel(category, rangedSeries, index, valueFormat)}
              onMouseEnter={() => setHovered(index)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(null)}
              onClick={() => onCategorySelect?.(index)}
              onKeyDown={onCategorySelect ? (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onCategorySelect(index);
                }
              } : undefined}
              className="outline-none"
            >
              <rect x={PLOT.left + band * index} y={PLOT.top} width={band} height={plotH} fill={hovered === index ? '#f8fafc' : 'transparent'} />
            </g>
          ))}
          {rangedSeries.flatMap((item) => segmentsFor(item.values)
            .filter((points) => points.length > 1)
            .map((points, index) => <polyline key={`${item.key}-${index}`} points={points.join(' ')} fill="none" stroke={item.color} strokeWidth={2.5} strokeLinejoin="round" />))}
          {rangedSeries.map((item) => (
            item.values.map((value, index) => (
              value == null ? null : <circle key={`${item.key}-${visibleCategories[index]}`} cx={PLOT.left + band * index + band / 2} cy={PLOT.top + plotH * (1 - value / yMax)} r={hovered === index ? 4.5 : 3} fill={item.color} stroke="#fff" strokeWidth={1.5} />
            ))
          ))}
          {visibleCategories.map((category, index) => (
            // Sparse date labels: every ~8th tick keeps monthly ranges readable.
            (visibleCategories.length <= 8 || index % 8 === 0 || index === visibleCategories.length - 1) ? (
              <text key={`label-${category}`} x={PLOT.left + band * index + band / 2} y={VIEW_H - 10} textAnchor="middle" fontSize={9} fill="#6b7280">{shortLabel(category)}</text>
            ) : null
          ))}
        </svg>
      </div>
      <ExactValuesTable
        caption={tableCaption}
        columns={visibleCategories.map(shortLabel)}
        rows={rangedSeries.map((item) => ({ label: item.label, values: item.values }))}
        formatValue={valueFormat}
      />
      </>}
    </div>
  );
}

export function DonutChart({
  slices,
  formatValue,
  emptyMessage,
  tableCaption,
  ariaLabel,
  onSliceSelect,
}: {
  slices: DonutSlice[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
  onSliceSelect?: (key: string) => void;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<string | null>(null);
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(() => new Set(slices.map((slice) => slice.key)));
  const visibleSlices = slices.filter((slice) => visibleKeys.has(slice.key));
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (slices.length === 0) return <EmptyState message={emptyMessageBilingual} />;

  let cumulative = 0;
  const arcs = slices.map((slice) => {
    const start = (cumulative / total) * 100;
    cumulative += slice.value;
    return { ...slice, start, share: total > 0 ? (slice.value / total) * 100 : 0 };
  });
  const visible = arcs.filter((arc) => visibleKeys.has(arc.key) && arc.share > 0);

  return (
    <div>
      <Legend items={slices.map((slice) => ({ key: slice.key, label: slice.label, color: slice.color }))}
        visibleKeys={visibleKeys} onToggle={(key) => setVisibleKeys((current) => toggleKey(current, key))}
        label={bilingual(language, 'إظهار أو إخفاء الحالات', 'Show or hide statuses')} />
      {visibleSlices.length === 0 || total === 0 ? <EmptyState message={emptyMessageBilingual} /> : <>
      <div className="relative flex items-center justify-center">
        {hovered !== null && slices.find((slice) => slice.key === hovered) !== undefined && (
          <HoverTooltip
            category={(slices.find((slice) => slice.key === hovered) as DonutSlice).label}
            rows={[{
              key: hovered,
              label: bilingual(language, 'القيمة', 'Value'),
              color: (slices.find((slice) => slice.key === hovered) as DonutSlice).color,
              value: (slices.find((slice) => slice.key === hovered) as DonutSlice).value,
              share: arcs.find((slice) => slice.key === hovered)?.share,
            }]}
            positionPct={50}
            formatValue={valueFormat}
            language={language}
          />
        )}
        <svg viewBox="0 0 140 140" className="h-44 w-44" role="img" aria-label={ariaLabel}>
          {visible.map((arc) => (
            <circle
              key={arc.key}
              tabIndex={0}
              role={onSliceSelect ? 'button' : 'group'}
              aria-label={`${arc.label}: ${valueFormat(arc.value)} (${new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { maximumFractionDigits: 1 }).format(arc.share)}%)`}
              cx={70}
              cy={70}
              r={46}
              fill="none"
              stroke={arc.color}
              strokeWidth={hovered === arc.key ? 26 : 20}
              opacity={hovered && hovered !== arc.key ? 0.4 : 1}
              strokeDasharray={`${Math.max(0, arc.share - 0.4)} ${100 - Math.max(0, arc.share - 0.4)}`}
              strokeDashoffset={-arc.start}
              pathLength={100}
              transform="rotate(-90 70 70)"
              onMouseEnter={() => setHovered(arc.key)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(arc.key)}
              onBlur={() => setHovered(null)}
              onClick={() => onSliceSelect?.(arc.key)}
              onKeyDown={onSliceSelect ? (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSliceSelect(arc.key);
                }
              } : undefined}
              className="cursor-default outline-none"
            >
              <title>{`${arc.label}: ${valueFormat(arc.value)}`}</title>
            </circle>
          ))}
        </svg>
        <div className="pointer-events-none absolute flex flex-col items-center text-center">
          <strong className="text-lg tabular-nums">{valueFormat(total)}</strong>
          <span className="text-[10px] text-neutral-500">{bilingual(language, 'الإجمالي', 'Total')}</span>
        </div>
      </div>
      <ExactValuesTable
        caption={tableCaption}
        columns={[bilingual(language, 'القيمة', 'Value')]}
        rows={slices.map((slice) => ({ label: slice.label, values: [slice.value] }))}
        formatValue={valueFormat}
      />
      <p className="mt-2 text-[10px] text-neutral-500">{bilingual(language, 'الإجمالي ونسب الحالات محسوبة من كل الحالات؛ إخفاء حالة يغيّر العرض فقط.', 'Total and status shares use all statuses; hiding a status changes the display only.')}</p>
      </>}
    </div>
  );
}
