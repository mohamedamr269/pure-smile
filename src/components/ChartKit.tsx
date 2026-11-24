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

export type ChartSeries = {
  key: string;
  label: string;
  color: string;
  values: number[];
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

function Legend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <ul className="mb-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-600">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: item.color }} aria-hidden />
          {item.label}
        </li>
      ))}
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
  rows: Array<{ key: string; label: string; color: string; value: number }>;
  positionPct: number;
  formatValue: ValueFormat;
  language: 'ar' | 'en';
}) {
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
                <span className="font-semibold text-neutral-800">{formatValue(row.value)}</span>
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
  rows: Array<{ label: string; values: number[] }>;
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
                  <td key={columns[index] ?? index} className="py-1 pe-2">{formatValue(value)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function tooltipRows(series: ChartSeries[], index: number): Array<{ key: string; label: string; color: string; value: number }> {
  const rows = series
    .map((item) => ({ key: item.key, label: item.label, color: item.color, value: item.values[index] ?? 0 }));
  // Multi-series charts hide zero rows to stay readable; a single-series
  // chart always shows its value, even when it is zero (an unpriced day).
  return series.length > 1 ? rows.filter((row) => row.value !== 0) : rows;
}

function categoryAriaLabel(category: string, series: ChartSeries[], index: number, formatValue: ValueFormat): string {
  const parts = series.map((item) => `${item.label}: ${formatValue(item.values[index] ?? 0)}`);
  return `${category} — ${parts.join(', ')}`;
}

function scaleMax(series: ChartSeries[]): number {
  const max = Math.max(0, ...series.flatMap((item) => item.values));
  if (max <= 0) return 10;
  // Round up to a comfortable axis maximum.
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const top = Math.ceil(max / magnitude) * magnitude;
  return top > max ? top : top + magnitude;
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
}: {
  categories: string[];
  series: ChartSeries[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<number | null>(null);
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (categories.length === 0) return <EmptyState message={emptyMessageBilingual} />;

  const yMax = scaleMax(series);
  const band = (VIEW_W - PLOT.left - PLOT.right) / categories.length;
  const visibleTicks = categoryTickIndices(categories.length, band);
  const plotH = VIEW_H - PLOT.top - PLOT.bottom;
  const innerBar = Math.min(band / Math.max(1, series.length), 26);
  const barW = Math.max(3, Math.min(innerBar - 3, 22));

  return (
    <div>
      <Legend items={series.map((item) => ({ label: item.label, color: item.color }))} />
      <div className="relative">
        {hovered !== null && (
          <HoverTooltip
            category={categories[hovered]}
            rows={tooltipRows(series, hovered)}
            positionPct={((hovered + 0.5) / categories.length) * 100}
            formatValue={valueFormat}
            language={language}
          />
        )}
        <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className="block h-auto w-full" role="img" aria-label={ariaLabel}>
          {[0, yMax / 2, yMax].map((tick) => {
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
            const groupWidth = barW * series.length + 3 * (series.length - 1);
            const anchorX = x0 + (band - groupWidth) / 2;
            return (
              <g
                key={category}
                tabIndex={0}
                role="group"
                aria-label={categoryAriaLabel(category, series, index, valueFormat)}
                onMouseEnter={() => setHovered(index)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered(null)}
                className="cursor-default outline-none focus-visible:opacity-80"
              >
                <rect x={x0} y={PLOT.top} width={band} height={plotH} fill={hovered === index ? '#f8fafc' : 'transparent'} />
                {series.map((item, seriesIndex) => {
                  const value = item.values[index];
                  if (value === 0) return null;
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
        columns={categories}
        rows={series.map((item) => ({ label: item.label, values: item.values }))}
        formatValue={valueFormat}
      />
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
}: {
  categories: string[];
  series: ChartSeries[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<number | null>(null);
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (categories.length === 0) return <EmptyState message={emptyMessageBilingual} />;

  const yMax = scaleMax(series);
  const band = (VIEW_W - PLOT.left - PLOT.right) / categories.length;
  const plotH = VIEW_H - PLOT.top - PLOT.bottom;
  const pointsFor = (values: number[]) =>
    values.map((value, index) => `${PLOT.left + band * index + band / 2},${PLOT.top + plotH * (1 - value / yMax)}`);

  return (
    <div>
      <Legend items={series.map((item) => ({ label: item.label, color: item.color }))} />
      <div className="relative">
        {hovered !== null && (
          <HoverTooltip
            category={categories[hovered]}
            rows={tooltipRows(series, hovered)}
            positionPct={((hovered + 0.5) / categories.length) * 100}
            formatValue={valueFormat}
            language={language}
          />
        )}
        <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className="block h-auto w-full" role="img" aria-label={ariaLabel}>
          {[0, yMax / 2, yMax].map((tick) => {
            const y = PLOT.top + plotH * (1 - tick / yMax);
            return (
              <g key={tick}>
                <line x1={PLOT.left} x2={VIEW_W - PLOT.right} y1={y} y2={y} stroke="#e5e7eb" strokeWidth={1} />
                <text x={PLOT.left - 6} y={y + 4} textAnchor="end" fontSize={10} fill="#6b7280">{valueFormat(Number(tick.toPrecision(3)))}</text>
              </g>
            );
          })}
          {categories.map((category, index) => (
            // Full-height hit zone per category: keyboard focusable and stable
            // under a fat finger. First/last halves extend to the plot edges.
            <g
              key={category}
              tabIndex={0}
              role="group"
              aria-label={categoryAriaLabel(category, series, index, valueFormat)}
              onMouseEnter={() => setHovered(index)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(null)}
              className="outline-none"
            >
              <rect x={PLOT.left + band * index} y={PLOT.top} width={band} height={plotH} fill={hovered === index ? '#f8fafc' : 'transparent'} />
            </g>
          ))}
          {series.map((item) => (
            <polyline key={item.key} points={pointsFor(item.values).join(' ')} fill="none" stroke={item.color} strokeWidth={2.5} strokeLinejoin="round" />
          ))}
          {series.map((item) => (
            item.values.map((value, index) => (
              <circle key={`${item.key}-${categories[index]}`} cx={PLOT.left + band * index + band / 2} cy={PLOT.top + plotH * (1 - value / yMax)} r={hovered === index ? 4.5 : 3} fill={item.color} stroke="#fff" strokeWidth={1.5} />
            ))
          ))}
          {categories.map((category, index) => (
            // Sparse date labels: every ~8th tick keeps monthly ranges readable.
            (categories.length <= 8 || index % 8 === 0 || index === categories.length - 1) ? (
              <text key={`label-${category}`} x={PLOT.left + band * index + band / 2} y={VIEW_H - 10} textAnchor="middle" fontSize={9} fill="#6b7280">{shortLabel(category)}</text>
            ) : null
          ))}
        </svg>
      </div>
      <ExactValuesTable
        caption={tableCaption}
        columns={categories.map(shortLabel)}
        rows={series.map((item) => ({ label: item.label, values: item.values }))}
        formatValue={valueFormat}
      />
    </div>
  );
}

export function DonutChart({
  slices,
  formatValue,
  emptyMessage,
  tableCaption,
  ariaLabel,
}: {
  slices: DonutSlice[];
  formatValue?: ValueFormat;
  emptyMessage?: string;
  tableCaption: string;
  ariaLabel: string;
}) {
  const { language } = useLanguage();
  const [hovered, setHovered] = useState<string | null>(null);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const emptyMessageBilingual = emptyMessage ?? bilingual(language, 'لا توجد بيانات ضمن النطاق المحدد.', 'No data in the selected range.');
  const valueFormat = formatValue ?? defaultFormat(language);

  if (slices.length === 0 || total === 0) return <EmptyState message={emptyMessageBilingual} />;

  let cumulative = 0;
  const arcs = slices.map((slice) => {
    const start = (cumulative / total) * 100;
    cumulative += slice.value;
    return { ...slice, start, share: (slice.value / total) * 100 };
  });
  const visible = arcs.filter((arc) => arc.share > 0);

  return (
    <div>
      <Legend items={slices.map((slice) => ({ label: slice.label, color: slice.color }))} />
      <div className="relative flex items-center justify-center">
        {hovered !== null && slices.find((slice) => slice.key === hovered) !== undefined && (
          <HoverTooltip
            category={(slices.find((slice) => slice.key === hovered) as DonutSlice).label}
            rows={[{
              key: hovered,
              label: bilingual(language, 'القيمة', 'Value'),
              color: (slices.find((slice) => slice.key === hovered) as DonutSlice).color,
              value: (slices.find((slice) => slice.key === hovered) as DonutSlice).value,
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
              role="group"
              aria-label={`${arc.label}: ${valueFormat(arc.value)}`}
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
              className="cursor-default outline-none"
            >
              <title>{`${arc.label}: ${valueFormat(arc.value)}`}</title>
            </circle>
          ))}
        </svg>
      </div>
      <ExactValuesTable
        caption={tableCaption}
        columns={[bilingual(language, 'القيمة', 'Value')]}
        rows={slices.map((slice) => ({ label: slice.label, values: [slice.value] }))}
        formatValue={valueFormat}
      />
    </div>
  );
}
