/**
 * One series over time as a line, server-rendered SVG in the style of the
 * Errors and Delivery charts (shared rules, docs: analytics-charts):
 * a 0-based value axis on round ticks (shared niceScale), the value axis on
 * the reading side (right in Arabic) with time running from it, a missing
 * point is a gap, each point has a tooltip (ChartTips: hover, focus with the
 * arrow keys, or tap), and a <details> table is the text alternative. No hooks
 * of its own: usable from server and client components.
 */
import { labelIndices, niceScale, numberFormat } from '@al-ummah/shared-types';
import { ChartTips } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { CellValue } from '@/components/list/Cell';

export interface TimeSeriesPoint {
  /** Hour ('2026-11-12T14:00:00Z') or day ('2026-11-12') */
  t: string;
  value: number | null;
}

export interface TimeSeriesChartProps {
  /** The chart's help id: the point tooltips link to its guide section. */
  help?: HelpId;
  title: string;
  points: readonly TimeSeriesPoint[];
  locale: string;
  /** Formats a value for the axis, the hover titles and the table. */
  format: (value: number) => string;
  /** Formats a point's time (axis labels and table rows). */
  timeLabel: (t: string) => string;
  /** Integer-only ticks (counts). */
  integer?: boolean;
  labels: { chart: string; table: string; time: string; value: string; empty: string; noValue: string };
  testId: string;
}

/**
 * Two geometries in viewBox units, chosen by CSS: the SVG scales to its box, so the desktop one
 * (640 wide) on a ~320px phone would draw 11-unit text near 6px. The phone one is about as wide as
 * the box, so its text renders at about 11px.
 */
interface Geometry {
  w: number;
  h: number;
  axis: number;
  timeLabels: number;
  className: string;
}
const DESKTOP: Geometry = { w: 640, h: 200, axis: 64, timeLabels: 5, className: 'hidden sm:block' };
const PHONE: Geometry = { w: 330, h: 200, axis: 48, timeLabels: 3, className: 'sm:hidden' };
const PAD = 10;
const TOP = 12;
const BOTTOM = 28;
const COLOR = 'var(--chart-1)';

export function TimeSeriesChart({ help, title, points, locale, format, timeLabel, integer = false, labels, testId }: TimeSeriesChartProps) {
  const rtl = /^ar\b/.test(locale);
  const present = points.map((p) => p.value).filter((v): v is number => v !== null && Number.isFinite(v));
  // The newest point with a value takes the chart's one tab stop
  const lastPoint = points.reduce((at, p, i) => (p.value !== null && Number.isFinite(p.value) ? i : at), -1);
  const scale = niceScale(present, { target: 4, integer });
  const tickNumber = numberFormat(locale, { maximumFractionDigits: 2 });

  const empty = present.length === 0;
  const valueText = (v: number | null) => (v === null ? labels.noValue : format(v));

  // The value axis is as wide as its longest label (11px text, about 6.5 units a character, plus the 6-unit gap):
  // a fixed width cut «1,000 ms» and «10K GB-s» at the phone's edge (2026-11-30, Operations at 390px)
  const longestTick = Math.max(0, ...scale.ticks.map((v) => format(v).length));
  const axisFor = (g: Geometry) => Math.max(g.axis, Math.ceil(longestTick * 6.5) + 10);

  const plot = (g: Geometry, main: boolean) => {
    const axis = axisFor(g);
    const plotStart = rtl ? PAD : axis;
    const plotEnd = rtl ? g.w - axis : g.w - PAD;
    const n = points.length;
    const step = n > 1 ? (plotEnd - plotStart) / (n - 1) : 0;
    const x = (i: number) => (n > 1 ? (rtl ? plotEnd - i * step : plotStart + i * step) : (plotStart + plotEnd) / 2);
    const y = (v: number) => TOP + (1 - v / scale.top) * (g.h - TOP - BOTTOM);

    // Runs of consecutive points with a value: one polyline each (a missing point is a gap)
    const runs: string[] = [];
    let current: string[] = [];
    points.forEach((p, i) => {
      if (p.value === null || !Number.isFinite(p.value)) {
        if (current.length > 1) runs.push(current.join(' '));
        current = [];
        return;
      }
      current.push(`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`);
    });
    if (current.length > 1) runs.push(current.join(' '));

    const ticksAt = labelIndices(n, g.timeLabels);
    return (
        <svg key={g.w} viewBox={`0 0 ${g.w} ${g.h}`} className={`h-auto w-full text-fg-muted ${g.className}`}
        data-geometry={main ? 'desktop' : 'phone'} style={{ direction: 'ltr' }} role="group" aria-label={labels.chart}>
          {scale.ticks.map((v) => (
            <g key={v}>
              <line
                x1={plotStart}
                x2={plotEnd}
                y1={y(v)}
                y2={y(v)}
                style={{ stroke: v === 0 ? 'var(--fg-muted)' : 'var(--border)' }}
                strokeDasharray={v === 0 ? undefined : '3 3'}
                strokeWidth="1"
              />
              <text
                x={rtl ? plotEnd + 6 : plotStart - 6}
                y={y(v)}
                textAnchor={rtl ? 'start' : 'end'}
                dominantBaseline="middle"
                fontSize="11"
                fill="currentColor"
                data-testid={main ? `${testId}-y-tick` : undefined}
                data-value={main ? tickNumber.format(v) : undefined}
              >
                {format(v)}
              </text>
            </g>
          ))}
          {ticksAt.map((i, order) => (
            <text
              key={points[i].t}
              x={x(i)}
              y={g.h - 8}
              fontSize="11"
              fill="currentColor"
              textAnchor={order === 0 ? (rtl ? 'end' : 'start') : order === ticksAt.length - 1 ? (rtl ? 'start' : 'end') : 'middle'}
              data-testid={main ? `${testId}-x-tick` : undefined}
            >
              {timeLabel(points[i].t)}
            </text>
          ))}
          {!empty && (
            <g data-testid={main ? `${testId}-series` : undefined}>
              {runs.map((pts, k) => (
                <polyline key={k} points={pts} fill="none" style={{ stroke: COLOR }} strokeWidth="2" strokeLinejoin="round" />
              ))}
              {points.map((p, i) => {
                if (p.value === null || !Number.isFinite(p.value)) return null;
                const tip = `${timeLabel(p.t)}: ${valueText(p.value)}`;
                // A wider transparent circle is the hover and tap target; the point stays small
                return (
                  <g key={p.t} role="img" aria-label={tip} data-help-exempt="plot mark rendered inside ChartTips" data-tip={tip} tabIndex={i === lastPoint ? 0 : -1}>
                    <circle cx={x(i)} cy={y(p.value)} r={Math.max(3, Math.min(10, step / 2))} fill="transparent" />
                    <circle cx={x(i)} cy={y(p.value)} r={n > 60 ? 1.5 : 3} style={{ fill: COLOR }} />
                  </g>
                );
              })}
            </g>
          )}
        </svg>
    );
  };

  return (
    <figure className="m-0" data-testid={testId}>
      <figcaption className="mb-2 font-medium text-fg">{title}</figcaption>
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
        <table className="mt-2 w-full">
          <thead>
            <tr className="text-fg-muted">
              <th scope="col" className="p-1 text-start font-medium">{labels.time}</th>
              <th scope="col" className="p-1 text-end font-medium">{labels.value}</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.t} className="border-t border-border">
                <th scope="row" className="p-1 text-start font-normal">{timeLabel(p.t)}</th>
                <td className="p-1 text-end tabular-nums"><CellValue value={valueText(p.value)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
