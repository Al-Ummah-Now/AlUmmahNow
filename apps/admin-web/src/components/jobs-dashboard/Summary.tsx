'use client';

/** The four figures and the pipelines table of the jobs dashboard. */
import { useState } from 'react';
import { JOB_PIPELINES, type JobPipeline, type JobsSummary } from '@al-ummah/shared-types';
import { ChartTips } from '@/components/help/Tip';
import { HelpCard } from '@/components/help/HelpCard';
import { useTimeZone } from '@/components/LocalTime';
import { linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatHourTick } from '@/i18n/translate';
import type { HelpId } from '@/lib/help/ids';
import { count, money, share, wait } from '@/lib/jobs/numbers';
import { pipelineText, stateText } from '@/lib/jobs/words';
import { panelClass } from './parts';

const COLUMNS = ['running', 'queued', 'failed', 'dlq'] as const;
const SHOWN = 6;

/** The whole hours of the last day: the one still under way would always look like a drop */
function Trend({ hours: day, of, label, help }: { hours: JobsSummary['hours']; of: 'ended' | 'failed'; label: string; help: HelpId }) {
  const { t, locale } = useLanguage();
  const zone = useTimeZone();
  const hours = day.slice(0, -1);
  const values = hours.map((h) => (of === 'failed' ? h.failed : h.succeeded + h.failed));
  const top = Math.max(1, ...values);
  return (
    <ChartTips help={help} as="span" className="hidden w-20 xl:block" role="group" aria-label={label}>
      <svg viewBox={`0 0 ${5 * hours.length} 40`} className={of === 'failed' ? 'text-danger-fg' : 'text-link'}>
        <polyline points={values.map((v, i) => `${5 * i + 2.5},${(38 - (36 * v) / top).toFixed(1)}`).join(' ')} stroke="currentColor" fill="none" strokeWidth="2" strokeLinejoin="round" aria-hidden="true" />
        {hours.map((h, i) => {
          const text = t('jobsDash.tiles.hour', { hour: formatHourTick(h.at, locale, zone), done: count(locale, h.succeeded), failed: count(locale, h.failed) });
          return <rect key={h.at} x={5 * i} y="0" width="5" height="40" fill="transparent" role="img" aria-label={text} data-tip={text} tabIndex={i === hours.length - 1 ? 0 : -1} />;
        })}
      </svg>
    </ChartTips>
  );
}

function Tile({ help, title, value, note, testId, children }: { help: HelpId; title: string; value: string; note: string; testId: string; children?: React.ReactNode }) {
  return (
    <HelpCard help={help} className={`${panelClass} p-4`} data-testid={testId}>
      <h3 className="font-medium">{title}</h3>
      <div className="my-1 flex flex-wrap items-center justify-between gap-1 text-xl font-bold lg:text-2xl">
        <span data-testid={`${testId}-value`}>{value}</span>
        {children}
      </div>
      <p className="text-xs text-fg-muted">{note}</p>
    </HelpCard>
  );
}

export function SummaryTiles({ summary, now }: { summary: JobsSummary; now: number }) {
  const { t, locale } = useLanguage();
  const { totals, hours } = summary;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="jobs-tiles">
      <Tile help="operations.jobs-throughput" title={t('jobsDash.tiles.throughput')} value={count(locale, totals.succeeded + totals.failed)} note={t('jobsDash.tiles.throughputNote')} testId="jobs-throughput">
        <Trend hours={hours} of="ended" label={t('jobsDash.tiles.throughputChart')} help="operations.jobs-throughput" />
      </Tile>
      <Tile help="operations.jobs-failure-rate" title={t('jobsDash.tiles.failureRate')} value={totals.failureRate === null ? t('jobsDash.none') : share(locale, totals.failureRate)} note={t('jobsDash.tiles.failureRateNote')} testId="jobs-failure-rate">
        <Trend hours={hours} of="failed" label={t('jobsDash.tiles.failureChart')} help="operations.jobs-failure-rate" />
      </Tile>
      <Tile help="operations.jobs-oldest-wait" title={t('jobsDash.tiles.oldestWait')} value={totals.oldest ? wait(locale, now - totals.oldest.at) : t('jobsDash.none')} note={totals.oldest ? pipelineText(t, totals.oldest.pipeline) : t('jobsDash.tiles.queueClear')} testId="jobs-oldest-wait" />
      <Tile help="operations.jobs-spend" title={t('jobsDash.tiles.spend')} value={money(locale, totals.spendMicros)} note={t('jobsDash.tiles.spendNote')} testId="jobs-spend" />
    </div>
  );
}

export function PipelinesTable({ summary, now, onPick }: { summary: JobsSummary; now: number; onPick: (pipeline: JobPipeline, state?: (typeof COLUMNS)[number]) => void }) {
  const { t, locale } = useLanguage();
  const [all, setAll] = useState(false);
  const rows = JOB_PIPELINES.map((p) => summary.pipelines.find((s) => s.pipeline === p)).filter((s) => s !== undefined);
  return (
    <HelpCard help="operations.jobs-pipelines" className={panelClass} data-testid="jobs-pipelines">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4">
        <h3 className="text-lg font-semibold">{t('jobsDash.table.title')}</h3>
        <button type="button" className={`${linkClass} ms-auto me-8`} aria-expanded={all} onClick={() => setAll(!all)} data-testid="jobs-pipelines-all">
          {all ? t('jobsDash.table.fewer') : t('jobsDash.table.all', { count: count(locale, rows.length) })}
        </button>
      </div>
      {/* The roles keep it a table where it is laid out as blocks (below lg) */}
      <div className="relative">
        <table role="table" className="w-full text-end max-lg:block">
          <thead role="rowgroup" className="bg-surface-2 text-fg-muted max-lg:sr-only">
            <tr role="row">
              {[t('jobsDash.table.pipeline'), ...COLUMNS.map((s) => stateText(t, s)), t('jobsDash.tiles.oldestWait'), t('jobsDash.tiles.spend')].map((h) => (
                <th role="columnheader" scope="col" className="px-3 py-2 text-end font-medium first:text-start" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup" className="divide-y divide-border max-lg:block">
            {rows.slice(0, all ? undefined : SHOWN).map((row) => {
              const name = pipelineText(t, row.pipeline);
              return (
                <tr role="row" key={row.pipeline} className="hover:bg-surface-hover max-lg:grid max-lg:grid-cols-2 max-lg:p-2" data-testid={`jobs-pipeline-${row.pipeline}`}>
                  <th role="rowheader" scope="row" className="col-span-2 px-3 py-2 text-start font-medium">
                    <button type="button" className={`${linkClass} text-start`} onClick={() => onPick(row.pipeline)}>
                      {name}
                    </button>
                  </th>
                  {COLUMNS.map((s) => (
                    <td role="cell" key={s} className="px-3 py-1 max-lg:flex max-lg:justify-between">
                      <span className="text-fg-muted lg:hidden">{stateText(t, s)}</span>
                      {row[s] ? (
                        <button
                          type="button"
                          aria-label={t('jobsDash.table.count', { pipeline: name, state: stateText(t, s), count: count(locale, row[s]) })}
                          className={s === 'failed' || s === 'dlq' ? 'rounded bg-danger-bg px-2 font-semibold text-danger-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus' : linkClass}
                          onClick={() => onPick(row.pipeline, s)}
                          data-testid={`jobs-count-${row.pipeline}-${s}`}
                        >
                          {count(locale, row[s])}
                        </button>
                      ) : (
                        <span className="text-fg-muted">{count(locale, 0)}</span>
                      )}
                    </td>
                  ))}
                  {[
                    [t('jobsDash.tiles.oldestWait'), row.oldestQueuedAt === null ? t('jobsDash.none') : wait(locale, now - row.oldestQueuedAt)],
                    [t('jobsDash.tiles.spend'), money(locale, row.spendMicros)],
                  ].map(([label, value]) => (
                    <td role="cell" key={label} className="px-3 py-1 max-lg:flex max-lg:flex-wrap max-lg:justify-between max-lg:gap-x-2">
                      <span className="text-fg-muted lg:hidden">{label}</span>
                      <span className="max-lg:ms-auto">{value}</span>
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </HelpCard>
  );
}
