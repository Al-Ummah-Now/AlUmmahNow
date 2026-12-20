/**
 * Several series per day as stacked bars, server-rendered SVG in the style of TimeSeriesChart
 * (shared rules, docs: analytics-charts): a 0-based value axis on round ticks (shared niceScale)
 * on the reading side (right in Arabic) with time running from it, a hairline of the surface
 * between segments so neighbouring colours stay apart, a legend with each series' total, a tooltip
 * per day (ChartTips: hover, focus with the arrow keys, or tap: the day, each series, the total) and
 * a <details> table as the text alternative. No hooks of its own.
 */
import { labelIndices, metaSeparator, niceScale, numberFormat } from '@al-ummah/shared-types';
import { ChartTips, Tip } from '@/components/help/Tip';
import { stackTable } from '@/components/stack-table';
import type { HelpId } from '@/lib/help/ids';
import { CellValue } from '@/components/list/Cell';

export interface StackedSeries {
  key: string;
  label: string;
  /** A CSS colour, normally var(--chart-N). */
  color: string;
  /** One value per day, aligned with `days`. */
  values: readonly number[];
}

export interface StackedBarChartProps {
  /** The chart's help id: the day tooltips and the legend link to its guide section. */
  help?: HelpId;
  title: string;
  days: readonly string[];
  series: readonly StackedSeries[];
  locale: string;
  format: (value: number) => string;
  dayLabel: (day: string) => string;
  labels: { chart: string; table: string; day: string; total: string; empty: string; tableUnit?: string };
  /** A horizontal reference line (e.g. the daily share of the budget), keyed in the legend. */
  reference?: { value: number; label: string };
  /**
   * The value axis's unit (e.g. "USD"). When set, ticks are bare numbers (up to two decimals, so
   * $0.50 steps never print as two "$1" ticks) with the unit once above the axis; a long currency
   * name on every tick crowds and clips the axis in Arabic.
   */
  axisUnit?: string;
  /** Added to the day's tooltip as "dayNoteLabel: note" (e.g. which UTC days the bar holds). */
  dayNote?: (index: number) => string | undefined;
  /** The table column for `dayNote`, so the note is in the text alternative too. */
  dayNoteLabel?: string;
  /** The tooltip's note for a day, already labelled (e.g. "UTC days: Nov 21, Nov 22"); replaces "dayNoteLabel: dayNote". */
  dayNoteTitle?: (index: number) => string | undefined;
  /** The table's amounts, when they differ from the chart's (e.g. plain numbers under one currency caption, `labels.tableUnit`). */
  tableFormat?: (v: number) => string;
  /** A bar chosen by tap or click; drawn outlined. */
  selected?: number;
  onSelect?: (index: number) => void;
  testId: string;
}

/**
 * Two geometries in viewBox units, chosen by CSS: the SVG scales to its box, so the desktop one
 * (640 wide) on a ~320px phone would draw 11-unit text near 6px and the plot ~110px tall. The phone
 * one is about as wide as the box, so its text renders at about 11px and the plot stays tall.
 */
interface Geometry {
  w: number;
  h: number;
  axis: number;
  dayLabels: number;
  className: string;
}
const DESKTOP: Geometry = { w: 640, h: 220, axis: 64, dayLabels: 5, className: 'hidden sm:block' };
const PHONE: Geometry = { w: 330, h: 230, axis: 40, dayLabels: 3, className: 'sm:hidden' };
const PAD = 8;
const TOP = 12;
const UNIT_TOP = 32;
const BOTTOM = 26;

export function StackedBarChart({ help, title, days, series, locale, format, dayLabel, labels, reference, axisUnit, dayNote, dayNoteLabel, dayNoteTitle, tableFormat, selected, onSelect, testId }: StackedBarChartProps) {
  const rtl = /^ar\b/.test(locale);
  const totals = days.map((_, i) => series.reduce((s, x) => s + (x.values[i] ?? 0), 0));
  const top = Math.max(0, ...totals, reference?.value ?? 0);
  const scale = niceScale(top > 0 ? [top] : [], { target: 4 });
  const tickNumber = numberFormat(locale, { maximumFractionDigits: 2 });
  const n = days.length;
  // Nothing spent: the reference line alone is not data
  const empty = !totals.some((v) => v > 0);
  const seriesTotal = (s: StackedSeries) => s.values.reduce((a, b) => a + b, 0);

  const plot = (g: Geometry, main: boolean) => {
    const plotStart = rtl ? PAD : g.axis;
    const plotEnd = rtl ? g.w - g.axis : g.w - PAD;
    const slot = n > 0 ? (plotEnd - plotStart) / n : 0;
    const barW = Math.max(2, slot * 0.72);
    const x = (i: number) => (rtl ? plotEnd - (i + 1) * slot : plotStart + i * slot) + (slot - barW) / 2;
    const top0 = axisUnit ? UNIT_TOP : TOP;
    const y = (v: number) => top0 + (1 - v / scale.top) * (g.h - top0 - BOTTOM);
    const ticksAt = labelIndices(n, g.dayLabels);
    // Test ids and the accessible name only on the desktop copy; the phone copy is the same data
    const tid = (id: string) => (main ? id : undefined);
    return (
      <svg
        key={g.w}
        viewBox={`0 0 ${g.w} ${g.h}`}
        className={`h-auto w-full text-fg-muted ${g.className}`}
        // Day labels are centred on their bars, so the end ones may reach into the panel's padding
        style={{ direction: 'ltr', overflow: 'visible' }}
        role="group"
        aria-label={labels.chart}
        data-geometry={main ? 'desktop' : 'phone'}
      >
        {scale.ticks.map((v) => (
          <g key={v}>
            <line x1={plotStart} x2={plotEnd} y1={y(v)} y2={y(v)} style={{ stroke: v === 0 ? 'var(--fg-muted)' : 'var(--border)' }} strokeDasharray={v === 0 ? undefined : '3 3'} strokeWidth="1" />
            <text x={rtl ? plotEnd + 6 : plotStart - 6} y={y(v)} textAnchor={rtl ? 'start' : 'end'} dominantBaseline="middle" fontSize="11" fill="currentColor" data-value={main ? tickNumber.format(v) : undefined}>
              {axisUnit ? tickNumber.format(v) : format(v)}
            </text>
          </g>
        ))}
        {axisUnit && (
          <text x={rtl ? g.w - 2 : 2} y={4} textAnchor={rtl ? 'end' : 'start'} dominantBaseline="hanging" fontSize="11" fill="currentColor" data-testid={tid(`${testId}-unit`)}>
            {axisUnit}
          </text>
        )}
        {!empty &&
          days.map((day, i) => {
            let base = 0;
            const note = dayNoteTitle ? dayNoteTitle(i) : dayNote?.(i) && (dayNoteLabel ? `${dayNoteLabel}: ${dayNote(i)}` : dayNote(i));
            // The day's tooltip: the day, each series it has, the total, then its note
            const tip = [
              dayLabel(day),
              ...series.filter((s) => (s.values[i] ?? 0) > 0).map((s) => `${s.label}: ${format(s.values[i] ?? 0)}`),
              `${labels.total}: ${format(totals[i])}`,
              note,
            ].filter(Boolean) as string[];
            return (
              <g
                key={day}
                data-testid={tid(`${testId}-bar`)}
                data-day={main ? day : undefined}
                data-total={main ? totals[i].toFixed(2) : undefined}
                role="img"
                aria-label={tip.join(metaSeparator(locale))}
                data-help-exempt="plot mark rendered inside ChartTips"
                data-tip={tip.join('\n')}
                tabIndex={i === n - 1 ? 0 : -1}
                data-selected={main && selected === i ? 'true' : undefined}
                onClick={onSelect ? () => onSelect(i) : undefined}
                style={onSelect ? { cursor: 'pointer' } : undefined}
              >
                {/* The whole column is the hover and tap target, not just the (maybe tiny) bar */}
                <rect x={x(i) - (slot - barW) / 2} y={top0} width={slot} height={g.h - top0 - BOTTOM} fill="transparent" />
                {series.map((s) => {
                  const v = s.values[i] ?? 0;
                  if (v <= 0) return null;
                  const y0 = y(base);
                  base += v;
                  const y1 = y(base);
                  return (
                    <rect key={s.key} x={x(i)} y={y1} width={barW} height={Math.max(0.5, y0 - y1)} style={{ fill: s.color, stroke: 'var(--surface)' }} strokeWidth="0.75" />
                  );
                })}
                {selected === i && totals[i] > 0 && (
                  <rect x={x(i) - 1.5} y={y(totals[i]) - 1.5} width={barW + 3} height={y(0) - y(totals[i]) + 3} fill="none" style={{ stroke: 'var(--fg)' }} strokeWidth="1.5" rx="1.5" pointerEvents="none" />
                )}
              </g>
            );
          })}
        {reference && reference.value > 0 && !empty && (
          <g data-testid={tid(`${testId}-reference`)}>
            <line x1={plotStart} x2={plotEnd} y1={y(reference.value)} y2={y(reference.value)} style={{ stroke: 'var(--danger-fg)' }} strokeDasharray="6 4" strokeWidth="1.5" pointerEvents="none" />
          </g>
        )}
        {ticksAt.map((i) => (
          <text
            key={days[i]}
            x={x(i) + barW / 2}
            y={g.h - 8}
            fontSize="11"
            fill="currentColor"
            data-tick={main ? days[i] : undefined}
            textAnchor="middle"
          >
            {dayLabel(days[i])}
          </text>
        ))}
      </svg>
    );
  };

  return (
    <figure className="m-0" data-testid={testId}>
      <figcaption className="mb-2 font-medium text-fg">{title}</figcaption>
      <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm" data-testid={`${testId}-legend`}>
        {series.map((s) => (
          <Tip as="li" key={s.key} help={help} text={help ? undefined : s.label} detail={`${s.label}: ${format(seriesTotal(s))}`} className="inline-flex items-center gap-1.5 text-fg-muted">
            <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />
            <span className="text-fg">{s.label}</span>
            <span className="tabular-nums">{format(seriesTotal(s))}</span>
          </Tip>
        ))}
        {reference && reference.value > 0 && (
          <Tip as="li" help={help} text={help ? undefined : reference.label} detail={`${reference.label}: ${format(reference.value)}`} className="inline-flex items-center gap-1.5 text-fg-muted" data-testid={`${testId}-reference-key`}>
            <span aria-hidden="true" className="inline-block w-4 border-t-2 border-dashed" style={{ borderColor: 'var(--danger-fg)' }} />
            <span className="text-fg">{reference.label}</span>
          </Tip>
        )}
      </ul>
      <ChartTips help={help} className="relative" testId={`${testId}-plot`}>
        {plot(DESKTOP, true)}
        {plot(PHONE, false)}
        {empty && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-fg-muted" data-testid={`${testId}-empty`}>
            {labels.empty}
          </p>
        )}
      </ChartTips>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-fg-muted underline">{labels.table}</summary>
        <div className="relative overflow-x-auto">
          <table {...stackTable.table} className={`mt-2 w-full md:whitespace-nowrap ${stackTable.className}`}>
            {labels.tableUnit && <caption className="mt-1 text-start text-xs text-fg-muted">{labels.tableUnit}</caption>}
            <thead {...stackTable.rowgroup}>
              <tr {...stackTable.row} className="text-fg-muted">
                <th {...stackTable.columnheader} scope="col" className="p-1 text-start font-medium">{labels.day}</th>
                {series.map((s) => (
                  <th {...stackTable.columnheader} key={s.key} scope="col" className="p-1 text-end font-medium">{s.label}</th>
                ))}
                <th {...stackTable.columnheader} scope="col" className="p-1 text-end font-medium">{labels.total}</th>
                {dayNote && dayNoteLabel && <th {...stackTable.columnheader} scope="col" className="p-1 text-end font-medium">{dayNoteLabel}</th>}
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {days.map((day, i) => (
                <tr {...stackTable.row} key={day} className="border-t border-border">
                  <th {...stackTable.rowheader} scope="row" className="p-1 text-start font-normal">{dayLabel(day)}</th>
                  {series.map((s) => (
                    <td {...stackTable.cell(s.label)} key={s.key} className="p-1 text-end tabular-nums"><CellValue value={(tableFormat ?? format)(s.values[i] ?? 0)} /></td>
                  ))}
                  <td {...stackTable.cell(labels.total)} className="p-1 text-end tabular-nums font-medium"><CellValue value={(tableFormat ?? format)(totals[i])} /></td>
                  {dayNote && dayNoteLabel && <td {...stackTable.cell(dayNoteLabel)} className="p-1 text-end"><CellValue value={dayNote(i) ?? ''} /></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
