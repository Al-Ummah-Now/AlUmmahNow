'use client';

/**
 * Operations › Shorts jobs (wiki AUN-SHORTS-SUGGEST, AUN-SHORTS-EXTRACT): the range's numbers for
 * Short suggestion runs and Shorts exports, this month's allowances, the jobs with their state, reason
 * and last log line, Retry and Cancel, and a job's own page with its current attempt's log (earlier
 * attempts behind a dialog, owner rule 2026-11-28: lists show the current attempt only).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import {
  ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES,
  ADMIN_SHORTS_ACTIVE_RUN_STATUSES,
  ADMIN_SHORTS_JOB_RANGES,
  formatClock,
  formatDurationWords,
  formatMoney,
  formatPercent,
  type AdminShortExtraction,
  type AdminShortsJob,
  type AdminShortsJobDetail,
  type AdminShortsJobKind,
  type AdminShortsJobRange,
  type AdminShortsJobsSummary,
  type AdminShortSuggestionRun,
  type AdminShortsReasonCount,
  type ShortsJobLogEntry,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatMonth, formatNumber, type MessageKey, type Translator } from '@/i18n/translate';
import { linkClass, ErrorAlert } from '@/components/ui';
import { LocalTime } from '@/components/LocalTime';
import { DateField } from '@/components/DateField';
import { stackTable } from '@/components/stack-table';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import type { HelpId } from '@/lib/help/ids';
import { cancelShortsJob, getShortsJobLog, retryShortsJob } from '@/lib/api/shorts-jobs';
import type { ActionResult } from '@/lib/api/errors';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import { ActionFeedback, ConfirmDialog, useContentAction } from './actions';
import { Chip, MetaLine, MonoId, smallButtonClass, thClass, tdClass, wideOnly, tableWrapClass, type ChipTone } from './parts';
import { CellValue } from '@/components/list/Cell';

/** How often a page with a running job re-reads (Shorts jobs send no live updates). */
const REFRESH_MS = 15_000;

type Loc = 'en' | 'ar';
type Shown = 'waiting' | 'running' | 'ready' | 'failed' | 'cancelled';
const TONE: Record<Shown, ChipTone> = { waiting: 'warn', running: 'info', ready: 'good', failed: 'bad', cancelled: 'neutral' };

export const jobHref = (job: { kind: AdminShortsJobKind; id: string }) => `/operations/shorts-jobs/${job.kind === 'suggest' ? 'runs' : 'extracts'}/${encodeURIComponent(job.id)}`;

export function isActive(job: AdminShortsJob): boolean {
  return job.kind === 'suggest' ? ADMIN_SHORTS_ACTIVE_RUN_STATUSES.includes(job.status) : ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES.includes(job.status);
}

/** A run cancelled by an admin or a creator is a failed row with reason `cancelled`: shown as Cancelled. */
function shown(job: AdminShortsJob): Shown {
  if (job.status === 'failed' && job.error === 'cancelled') return 'cancelled';
  if (job.status === 'ready' || job.status === 'failed' || job.status === 'cancelled') return job.status;
  if (job.status === 'waiting_captions' || job.status === 'waiting_audio' || job.status === 'queued') return 'waiting';
  return 'running';
}

/** A reason code in words; an unknown code shows as "Other" with the code beside it. */
export function reasonText(t: Translator, code: string): string {
  const key = `shortsJobs.reasons.${code}` as MessageKey;
  const text = t(key);
  return text === key ? t('shortsJobs.reasons.other', { code }) : text;
}

/** A total as Costs › AI spend shows it (cents; below a cent up to four places), so both pages agree. */
const money = (locale: Loc, usd: number) => formatMoney(locale, usd, 'USD', usd > 0 && usd < 0.01 ? { minimumFractionDigits: 2, maximumFractionDigits: 4 } : undefined);
/** One job's AI cost is often a fraction of a cent: four places, like a captions job's. */
const jobMoney = (locale: Loc, usd: number) => formatMoney(locale, usd, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const seconds = (locale: Loc, s: number | null) => (s === null ? null : formatDurationWords(locale, s));
const percent = (locale: Loc, ratio: number | null) => (ratio === null ? null : formatPercent(locale, ratio));
const minutesText = (t: Translator, _locale: Loc, minutes: number) => t('shortsJobs.minutes', { count: minutes });
/** "Attempt 2, try 3"; a run that never reached the AI (waiting for subtitles, or failed before) has no try to count */
const attemptText = (t: Translator, locale: Loc, round: number, attempt: number) =>
  attempt > 0
    ? t('shortsJobs.roundAttempt', { round: formatNumber(round, locale), attempt: formatNumber(attempt, locale) })
    : t('shortsJobs.roundNotStarted', { round: formatNumber(round, locale) });

function Tile({ help, label, value, note, testId, children }: { help: HelpId; label: string; value: React.ReactNode; note?: React.ReactNode; testId: string; children?: React.ReactNode }) {
  return (
    <HelpCard as="div" help={help} className="min-w-0 rounded-lg border border-border bg-surface p-4" data-testid={testId}>
      <p className="text-sm text-fg-muted">{label}</p>
      <div className="mt-1 text-lg font-semibold text-fg tabular-nums [overflow-wrap:anywhere]" data-testid={`${testId}-value`}>{value}</div>
      {note && <p className="mt-1 text-xs text-fg-subtle [text-wrap:pretty]">{note}</p>}
      {children}
    </HelpCard>
  );
}

const dash = '—';

function Reasons({ reasons, testId }: { reasons: AdminShortsReasonCount[]; testId: string }) {
  const { t, locale } = useLanguage();
  if (!reasons.length) return <p className="mt-2 text-sm text-fg-muted" data-testid={`${testId}-none`}>{t('shortsJobs.noFailures')}</p>;
  return (
    <ul className="mt-2 space-y-1 text-sm" data-testid={testId}>
      {reasons.map((r) => (
        <li key={r.reason} className="flex items-baseline justify-between gap-3" data-reason={r.reason}>
          <span className="min-w-0 text-fg [overflow-wrap:anywhere]">{reasonText(t, r.reason)}</span>
          <span className="tabular-nums font-medium text-fg">{formatNumber(r.count, locale)}</span>
        </li>
      ))}
    </ul>
  );
}

/** The range picker: presets and a custom range of UTC days. */
export function ShortsRangePicker({ current, from, to, baseQuery }: { current: AdminShortsJobRange | 'custom'; from: string; to: string; baseQuery: Record<string, string> }) {
  const { t } = useLanguage();
  const ids = useId();
  const href = (range: AdminShortsJobRange) => `/operations/shorts-jobs?${new URLSearchParams({ ...baseQuery, range }).toString()}`;
  return (
    <HelpCard as="section" help="operations.shorts-range" className="mb-6 rounded-lg border border-border bg-surface p-4" aria-labelledby={`${ids}-title`} data-testid="shorts-jobs-range">
      <h2 id={`${ids}-title`} className="text-sm font-medium text-fg-muted">{t('shortsJobs.range.title')}</h2>
      <div className="mt-2 flex flex-wrap items-end gap-x-6 gap-y-3">
        <nav aria-label={t('shortsJobs.range.presets')} className="flex flex-wrap gap-2">
          {ADMIN_SHORTS_JOB_RANGES.map((r) => (
            <Link
              key={r}
              href={href(r)}
              aria-current={current === r ? 'page' : undefined}
              className={`rounded border px-3 py-1.5 text-sm ${current === r ? 'border-accent bg-accent text-accent-fg' : 'border-border text-fg hover:border-accent'}`}
              data-testid={`shorts-jobs-range-${r}`}
            >
              {t(`shortsJobs.range.presetsList.${r}`)}
            </Link>
          ))}
        </nav>
        <form method="get" action="/operations/shorts-jobs" className="flex flex-wrap items-end gap-2" data-testid="shorts-jobs-range-custom">
          {Object.entries(baseQuery).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
          <input type="hidden" name="range" value="custom" />
          <div className="flex flex-col">
            <label htmlFor={`${ids}-from`} className="text-xs text-fg-muted">{t('shortsJobs.range.from')}</label>
            <DateField id={`${ids}-from`} name="from" defaultValue={from} required className="mt-1" testId="shorts-jobs-from" />
          </div>
          <div className="flex flex-col">
            <label htmlFor={`${ids}-to`} className="text-xs text-fg-muted">{t('shortsJobs.range.to')}</label>
            <DateField id={`${ids}-to`} name="to" defaultValue={to} required className="mt-1" testId="shorts-jobs-to" />
          </div>
          <button type="submit" className={smallButtonClass} data-testid="shorts-jobs-range-apply">{t('shortsJobs.range.apply')}</button>
        </form>
      </div>
      <p className="mt-2 text-xs text-fg-subtle" data-testid="shorts-jobs-range-shown">
        {fillNodes(t('shortsJobs.range.shown'), { from: <LocalTime value={from} utc />, to: <LocalTime value={to} utc /> })}
      </p>
    </HelpCard>
  );
}

/** The switches that are off, so an empty page says why (each links to its row on the Features page). */
export function ShortsSwitchNotices({ switches }: { switches: AdminShortsJobsSummary['switches'] }) {
  const { t } = useLanguage();
  const off = (['shortsSuggest', 'shortsSuggestAuto', 'shortsExtract'] as const).filter((k) => !switches[k]);
  if (!off.length) return null;
  return (
    <div role="status" className="mb-6 rounded border border-border bg-chip-pending-bg px-4 py-3 text-sm text-chip-pending-fg" data-testid="shorts-jobs-switches-off">
      <p className="font-medium">{t('shortsJobs.switchesOff')}</p>
      <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        {off.map((k) => (
          <li key={k}>
            <Link href={`/features?focus=${k}#${k}`} className={linkClass} data-testid={`shorts-jobs-switch-${k}`}>{t(`shortsJobs.switches.${k}`)}</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The numbers on top of the page for the range. */
export function ShortsJobsMetrics({ summary }: { summary: AdminShortsJobsSummary }) {
  const { t, locale: l } = useLanguage();
  const locale = l as Loc;
  const s = summary.suggest;
  const e = summary.extract;
  const ai = summary.aiSpend;
  const finishedRuns = s.ready + s.failed;
  const finishedExports = e.made + e.failed;
  return (
    <div id="shorts-jobs-metrics" className="mb-8 space-y-6 scroll-mt-24" data-testid="shorts-jobs-metrics">
      <section aria-labelledby="shorts-jobs-suggest-title">
        <h2 id="shorts-jobs-suggest-title" className="mb-3 text-lg font-semibold text-fg">{t('shortsJobs.suggestTitle')}</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Tile help="operations.shorts-runs" label={t('shortsJobs.metrics.runs')} value={formatNumber(s.runs, locale)} testId="shorts-metric-runs"
            note={t('shortsJobs.metrics.runsNote', { manual: formatNumber(s.manual, locale), auto: formatNumber(s.auto, locale), active: formatNumber(s.active, locale) })} />
          <Tile help="operations.shorts-success" label={t('shortsJobs.metrics.success')} value={percent(locale, s.successRate) ?? dash} testId="shorts-metric-success"
            note={t('shortsJobs.metrics.successNote', { ready: formatNumber(s.ready, locale), finished: formatNumber(finishedRuns, locale) })} />
          <Tile help="operations.shorts-time" label={t('shortsJobs.metrics.medianTime')} value={seconds(locale, s.medianSeconds) ?? dash} testId="shorts-metric-time"
            note={s.avgSeconds === null ? undefined : t('shortsJobs.metrics.averageTime', { time: seconds(locale, s.avgSeconds)! })} />
          <Tile help="operations.shorts-ai-cost" label={t('shortsJobs.metrics.aiCost')} value={ai ? money(locale, ai.usd) : t('shortsJobs.metrics.aiCostUnknown')} testId="shorts-metric-ai"
            note={ai ? t('shortsJobs.metrics.aiCostNote', { calls: formatNumber(ai.calls, locale), neurons: formatNumber(ai.neurons, locale) }) : undefined}>
            {s.neurons > 0 && (
              <p className="mt-1 text-xs text-fg-subtle [text-wrap:pretty]" data-testid="shorts-metric-ai-estimate">
                {t('shortsJobs.metrics.aiCostEstimate', { neurons: formatNumber(s.neurons, locale), usd: money(locale, s.estimatedUsd) })}
              </p>
            )}
            <Link href="/costs?focus=costs-ai-spend#costs-ai-spend" className={`${linkClass} mt-1 inline-block text-xs`} data-testid="shorts-metric-ai-costs">{t('shortsJobs.metrics.aiCostLink')}</Link>
          </Tile>
          <Tile help="operations.shorts-minutes" label={t('shortsJobs.metrics.minutes')} value={minutesText(t, locale, s.minutesAnalysed)} testId="shorts-metric-minutes"
            note={t('shortsJobs.metrics.minutesNote')} />
          <Tile help="operations.shorts-suggestions" label={t('shortsJobs.metrics.perRun')} value={s.suggestionsPerRun === null ? dash : formatNumber(s.suggestionsPerRun, locale)} testId="shorts-metric-per-run"
            note={t('shortsJobs.metrics.perRunNote', { made: formatNumber(s.suggestionsMade, locale) })} />
          <Tile help="operations.shorts-used" label={t('shortsJobs.metrics.used')} value={percent(locale, s.usedShare) ?? dash} testId="shorts-metric-used"
            note={t('shortsJobs.metrics.usedNote', { used: formatNumber(s.suggestionsUsed, locale), made: formatNumber(s.suggestionsMade, locale) })} />
          <HelpCard as="div" help="operations.shorts-reasons" className="min-w-0 rounded-lg border border-border bg-surface p-4" data-testid="shorts-metric-suggest-reasons">
            <p className="text-sm text-fg-muted">{t('shortsJobs.metrics.failuresByReason')}</p>
            <Reasons reasons={s.failuresByReason} testId="shorts-suggest-reasons" />
          </HelpCard>
        </div>
      </section>

      <section aria-labelledby="shorts-jobs-extract-title">
        <h2 id="shorts-jobs-extract-title" className="mb-3 text-lg font-semibold text-fg">{t('shortsJobs.extractTitle')}</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Tile help="operations.shorts-exports" label={t('shortsJobs.metrics.exportsMade')} value={formatNumber(e.made, locale)} testId="shorts-metric-exports"
            note={t('shortsJobs.metrics.exportsNote', { total: formatNumber(e.total, locale), failed: formatNumber(e.failed, locale), active: formatNumber(e.active, locale), cancelled: formatNumber(e.cancelled, locale) })}>
            <p className="mt-1 text-xs text-fg-subtle" data-testid="shorts-metric-from-suggestions">{t('shortsJobs.metrics.fromSuggestions', { count: e.fromSuggestions })}</p>
          </Tile>
          <Tile help="operations.shorts-success" label={t('shortsJobs.metrics.success')} value={percent(locale, e.successRate) ?? dash} testId="shorts-metric-export-success"
            note={t('shortsJobs.metrics.successNote', { ready: formatNumber(e.made, locale), finished: formatNumber(finishedExports, locale) })} />
          <Tile help="operations.shorts-time" label={t('shortsJobs.metrics.medianTime')} value={seconds(locale, e.medianSeconds) ?? dash} testId="shorts-metric-export-time"
            note={e.avgSeconds === null ? undefined : t('shortsJobs.metrics.averageTime', { time: seconds(locale, e.avgSeconds)! })} />
          <HelpCard as="div" help="operations.shorts-reasons" className="min-w-0 rounded-lg border border-border bg-surface p-4" data-testid="shorts-metric-extract-reasons">
            <p className="text-sm text-fg-muted">{t('shortsJobs.metrics.failuresByReason')}</p>
            <Reasons reasons={e.failuresByReason} testId="shorts-extract-reasons" />
          </HelpCard>
        </div>
      </section>

      <ShortsAllowances allowances={summary.allowances} />
    </div>
  );
}

/** This month's use against each owner's tier (Tiers › Limits), most used first. */
function ShortsAllowances({ allowances }: { allowances: AdminShortsJobsSummary['allowances'] }) {
  const { t, locale: l } = useLanguage();
  const locale = l as Loc;
  const used = (n: number, limit: number, unlimited: boolean, unit: 'minutes' | 'count') => {
    const value = unit === 'minutes' ? minutesText(t, locale, n) : formatNumber(n, locale);
    if (unlimited) return t('shortsJobs.allowances.ofUnlimited', { used: value });
    // A tier without this feature has a limit of 0: «67 min of 0 min» reads like a bug
    if (limit <= 0) return t('shortsJobs.allowances.ofNone', { used: value });
    const cap = unit === 'minutes' ? minutesText(t, locale, limit) : formatNumber(limit, locale);
    return t('shortsJobs.allowances.of', { used: value, limit: cap });
  };
  const tier = (id: string | null) => (id ? <MonoId value={id} max={18} /> : <span className="text-fg-muted">{t('shortsJobs.allowances.noTier')}</span>);
  const owner = (id: string) => (
    <Link href={`/users/${encodeURIComponent(id)}`} className={linkClass}>
      <MonoId value={id} max={18} inControl />
    </Link>
  );
  return (
    <HelpCard as="section" help="operations.shorts-allowances" className="rounded-lg border border-border bg-surface p-4" aria-labelledby="shorts-jobs-allowances-title" data-testid="shorts-jobs-allowances">
      <h2 id="shorts-jobs-allowances-title" className="text-lg font-semibold text-fg">{t('shortsJobs.allowances.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">
        {fillNodes(t('shortsJobs.allowances.note'), { month: <bdi>{formatMonth(allowances.month, locale)}</bdi> })}{' '}
        <Link href="/tiers?focus=tiers-limits#tiers-limits" className={linkClass} data-testid="shorts-jobs-tiers-link">{t('shortsJobs.allowances.tiersLink')}</Link>
      </p>
      <div className="mt-4 grid grid-cols-1 gap-4 2xl:grid-cols-2">
        <div className="min-w-0">
          <h3 className="mb-2 text-sm font-medium text-fg">{t('shortsJobs.allowances.suggestHeading')}</h3>
          {allowances.suggest.length === 0 ? (
            <p className="text-sm text-fg-muted" data-testid="shorts-allowances-suggest-empty">{t('shortsJobs.allowances.none')}</p>
          ) : (
            <div className={tableWrapClass}>
              <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="shorts-allowances-suggest">
                <caption className="sr-only">{t('shortsJobs.allowances.suggestHeading')}</caption>
                <thead {...stackTable.rowgroup} className="border-b border-border">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.owner')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.tier')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.manual')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.auto')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {allowances.suggest.map((a) => (
                    <tr key={a.ownerId} {...stackTable.row} className="border-b border-border last:border-0" data-owner={a.ownerId}>
                      <td {...stackTable.cell(t('shortsJobs.allowances.owner'))} className={`${tdClass} text-sm`}>{owner(a.ownerId)}</td>
                      <td {...stackTable.cell(t('shortsJobs.allowances.tier'))} className={`${tdClass} text-sm md:whitespace-nowrap`}>{tier(a.tierId)}</td>
                      <td {...stackTable.cell(t('shortsJobs.allowances.manual'))} className={`${tdClass} text-sm tabular-nums md:whitespace-nowrap`}><CellValue value={used(a.manualMinutes, a.manualLimitMinutes, a.unlimited, 'minutes')} /></td>
                      <td {...stackTable.cell(t('shortsJobs.allowances.auto'))} className={`${tdClass} text-sm tabular-nums md:whitespace-nowrap`}><CellValue value={used(a.autoMinutes, a.autoLimitMinutes, a.unlimited, 'minutes')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="min-w-0">
          <h3 className="mb-2 text-sm font-medium text-fg">{t('shortsJobs.allowances.extractHeading')}</h3>
          {allowances.extract.length === 0 ? (
            <p className="text-sm text-fg-muted" data-testid="shorts-allowances-extract-empty">{t('shortsJobs.allowances.none')}</p>
          ) : (
            <div className={tableWrapClass}>
              <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="shorts-allowances-extract">
                <caption className="sr-only">{t('shortsJobs.allowances.extractHeading')}</caption>
                <thead {...stackTable.rowgroup} className="border-b border-border">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.owner')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.tier')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('shortsJobs.allowances.made')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {allowances.extract.map((a) => (
                    <tr key={a.ownerId} {...stackTable.row} className="border-b border-border last:border-0" data-owner={a.ownerId}>
                      <td {...stackTable.cell(t('shortsJobs.allowances.owner'))} className={`${tdClass} text-sm`}>{owner(a.ownerId)}</td>
                      <td {...stackTable.cell(t('shortsJobs.allowances.tier'))} className={`${tdClass} text-sm md:whitespace-nowrap`}>{tier(a.tierId)}</td>
                      <td {...stackTable.cell(t('shortsJobs.allowances.made'))} className={`${tdClass} text-sm tabular-nums md:whitespace-nowrap`}><CellValue value={used(a.made, a.limit, a.unlimited, 'count')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </HelpCard>
  );
}

/** A log line in words: the event, its detail and who acted. */
function LogLine({ entry, compact = false }: { entry: ShortsJobLogEntry; compact?: boolean }) {
  const { t, locale } = useLanguage();
  const event = t(`shortsJobs.log.events.${entry.event}` as MessageKey);
  const detail = entry.detail ? logDetail(t, locale as Loc, entry) : null;
  return (
    <span className={compact ? 'text-xs text-fg-muted' : 'text-sm text-fg'} data-testid="shorts-log-line" data-event={entry.event}>
      <span className="font-medium">{event}</span>
      {detail && <>: <span>{detail}</span></>}
      {entry.attempt !== null && entry.attempt > 0 && !compact && <>{' '}<span className="whitespace-nowrap text-fg-subtle">({t('shortsJobs.log.attempt', { n: formatNumber(entry.attempt, locale) })})</span></>}
    </span>
  );
}

function logDetail(t: Translator, locale: Loc, entry: ShortsJobLogEntry): string | null {
  const d = entry.detail ?? '';
  switch (entry.event) {
    case 'ready':
      return /^\d+$/.test(d) ? t('shortsJobs.log.suggestionsMade', { count: Number(d) }) : null;
    case 'retried':
      return t(d === 'admin' ? 'shortsJobs.log.byAdmin' : 'shortsJobs.log.byCreator');
    case 'created':
      return d === 'manual' || d === 'auto' ? t(`shortsJobs.triggers.${d}`) : d === 'from_suggestion' ? t('shortsJobs.fromSuggestion') : null;
    case 'queued':
    case 'audio_failed':
      return d === 'audio_profile' || d === 'subtitles_only' ? t(`shortsJobs.log.queuedWith.${d}`) : null;
    case 'waiting_captions':
      return t('shortsJobs.log.captionJob');
    case 'processing':
      return null;
    case 'windows_failed': {
      const [failed, total] = d.split('/').map(Number);
      return Number.isFinite(failed) && Number.isFinite(total) ? t('shortsJobs.log.windowsFailed', { failed: formatNumber(failed!, locale), total: formatNumber(total!, locale) }) : null;
    }
    default:
      return reasonText(t, d);
  }
}

function StatusCell({ job }: { job: AdminShortsJob }) {
  const { t } = useLanguage();
  const s = shown(job);
  const step = job.kind === 'suggest' ? `shortsJobs.steps.${job.status}` : `shortsJobs.extractSteps.${job.status}`;
  return (
    <div className="flex flex-col items-start gap-1">
      <Chip tone={TONE[s]} testId="shorts-job-status" help="operations.shorts-status">
        {s === 'running' && <span aria-hidden="true" className="me-1 inline-block h-2 w-2 rounded-full bg-current animate-pulse" />}
        {t(`shortsJobs.statuses.${s}`)}
      </Chip>
      {(s === 'waiting' || s === 'running') && <span className="text-xs text-fg-muted" data-testid="shorts-job-step">{t(step as MessageKey)}</span>}
      {job.status === 'failed' && job.error && job.error !== 'cancelled' && (
        <span className="text-xs text-danger-fg [text-wrap:balance]" data-testid="shorts-job-reason">{reasonText(t, job.error)}</span>
      )}
      {/* A failed job's last line is its failure, already said by the reason above */}
      {job.lastLog && !(job.status === 'failed' && job.lastLog.event === 'failed') && <LogLine entry={job.lastLog} compact />}
    </div>
  );
}

/** `queue_unavailable` reads "could not start sending" elsewhere in the admin: a Shorts job says it its own way. */
function ownCodes<T>(result: ActionResult<T>): ActionResult<T> {
  return !result.ok && result.code === 'queue_unavailable' ? { ...result, code: 'shorts_queue_unavailable' } : result;
}

/** Retry (failed) and Cancel (working) with the in-app confirm; the result is said in words. */
export function useShortsJobActions() {
  const { t } = useLanguage();
  const action = useContentAction();
  const [target, setTarget] = useState<AdminShortsJob | null>(null);
  const retry = (job: AdminShortsJob) =>
    action.run(`retry:${job.id}`, async () => {
      const result = ownCodes(await retryShortsJob(job.kind, job.id));
      if (result.ok) action.setMessage(t(result.data.state === 'already_running' ? 'shortsJobs.alreadyRunning' : 'shortsJobs.retried'));
      return result;
    });
  const dialog = (
    <ConfirmDialog
      open={!!target}
      onCancel={() => setTarget(null)}
      onConfirm={() => {
        const job = target;
        setTarget(null);
        if (job) void action.run(`cancel:${job.id}`, async () => ownCodes(await cancelShortsJob(job.kind, job.id)), { success: t('shortsJobs.cancelled') });
      }}
      title={t(target?.kind === 'extract' ? 'shortsJobs.cancelExtractTitle' : 'shortsJobs.cancelRunTitle')}
      body={t(target?.kind === 'extract' ? 'shortsJobs.cancelExtractBody' : 'shortsJobs.cancelRunBody')}
      confirmLabel={t('shortsJobs.cancel')}
      cancelLabel={t('shortsJobs.keepJob')}
      danger
      testId="shorts-job-cancel"
    />
  );
  return { action, retry, askCancel: setTarget, dialog };
}

function JobButtons({ job, canManage, actions }: { job: AdminShortsJob; canManage: boolean; actions: ReturnType<typeof useShortsJobActions> }) {
  const { t } = useLanguage();
  const { action } = actions;
  if (!canManage) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {job.status === 'failed' && job.error !== 'cancelled' && (
        <button type="button" className={`${smallButtonClass} whitespace-nowrap`} disabled={!!action.busy} onClick={() => void actions.retry(job)} data-testid="shorts-job-retry">
          {action.busy === `retry:${job.id}` ? t('content.working') : t(job.kind === 'suggest' ? 'shortsJobs.retryRun' : 'shortsJobs.retryExtract')}
        </button>
      )}
      {isActive(job) && (
        <button type="button" className={`${smallButtonClass} whitespace-nowrap`} disabled={!!action.busy} onClick={() => actions.askCancel(job)} data-testid="shorts-job-cancel">
          {action.busy === `cancel:${job.id}` ? t('content.working') : t('shortsJobs.cancel')}
        </button>
      )}
    </div>
  );
}

function useRefreshWhile(moving: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [moving, router]);
}

function VideoCell({ id, title }: { id: string; title: string | null }) {
  return (
    <>
      {title && <span className="block font-medium text-fg [overflow-wrap:anywhere] line-clamp-2" dir="auto">{title}</span>}
      {/* An id never breaks mid-string in a table column (the Arabic columns are narrower) */}
      <Link href={`/videos/${encodeURIComponent(id)}`} className={`${linkClass} text-xs md:whitespace-nowrap md:*:whitespace-nowrap`} data-testid="shorts-job-video">
        <MonoId value={id} max={20} inControl />
      </Link>
    </>
  );
}

function RunRow({ job, canManage, actions }: { job: AdminShortSuggestionRun; canManage: boolean; actions: ReturnType<typeof useShortsJobActions> }) {
  const { t, locale: l } = useLanguage();
  const locale = l as Loc;
  return (
    <tr {...stackTable.row} className="border-b border-border last:border-0" data-testid="shorts-job-row" data-job-id={job.id} data-job-status={job.status}>
      <td {...stackTable.cell(t('shortsJobs.cols.video'))} className={`${tdClass} text-sm min-w-0 md:max-w-xs`}>
        <VideoCell id={job.videoId} title={job.videoTitle} />
        <span className="block text-xs text-fg-subtle">{t(`shortsJobs.triggers.${job.trigger}`)}</span>
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.status'))} className={`${tdClass} text-sm`}>
        <StatusCell job={job} />
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.attempt'))} className={`${tdClass} text-sm tabular-nums whitespace-nowrap`}>
        {attemptText(t, locale, job.round, job.attempt)}
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.suggestions'))} className={`${tdClass} text-sm tabular-nums`}>
        {job.suggestionsMade === null ? dash : t('shortsJobs.madeUsed', { made: formatNumber(job.suggestionsMade, locale), used: formatNumber(job.suggestionsUsed, locale) })}
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.cost'))} className={`${tdClass} text-sm tabular-nums whitespace-nowrap`} data-testid="shorts-job-cost">
        {jobMoney(locale, job.costUsd)}
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.times'))} className={`${tdClass} ${wideOnly} text-xs text-fg-muted whitespace-nowrap`}>
        <span className="block">{fillNodes(t('shortsJobs.created'), { when: <LocalTime value={job.createdAt} withTime /> })}</span>
        <span className="block">{fillNodes(t('shortsJobs.updated'), { when: <LocalTime value={job.updatedAt} withTime /> })}</span>
      </td>
      <td {...stackTable.cell(t('content.actions'))} className={`${tdClass} text-sm`}>
        <div className="flex flex-col items-start gap-2">
          <Link href={jobHref(job)} className={`${linkClass} whitespace-nowrap`} data-testid="shorts-job-open">{t('shortsJobs.open')}</Link>
          <JobButtons job={job} canManage={canManage} actions={actions} />
        </div>
      </td>
    </tr>
  );
}

/** A position in the video ("1:05") through the shared clock formatter. */
const clock = (locale: Loc, s: number) => formatClock(locale, s);

function ExtractRow({ job, canManage, actions }: { job: AdminShortExtraction; canManage: boolean; actions: ReturnType<typeof useShortsJobActions> }) {
  const { t, locale: l } = useLanguage();
  const locale = l as Loc;
  return (
    <tr {...stackTable.row} className="border-b border-border last:border-0" data-testid="shorts-job-row" data-job-id={job.id} data-job-status={job.status}>
      <td {...stackTable.cell(t('shortsJobs.cols.source'))} className={`${tdClass} text-sm min-w-0 md:max-w-xs`}>
        <VideoCell id={job.sourceVideoId} title={job.sourceTitle} />
        <span className="block text-xs text-fg-subtle tabular-nums" dir="ltr">{clock(locale, job.startSec)}–{clock(locale, job.endSec)}</span>
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.status'))} className={`${tdClass} text-sm`}>
        <StatusCell job={job} />
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.attempts'))} className={`${tdClass} text-sm tabular-nums`}>
        {formatNumber(job.attempts, locale)}
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.short'))} className={`${tdClass} text-sm`}>
        {job.targetVideoId ? (
          <Link href={`/videos/${encodeURIComponent(job.targetVideoId)}`} className={`${linkClass} text-xs`} data-testid="shorts-job-short">
            <MonoId value={job.targetVideoId} max={16} inControl />
          </Link>
        ) : (
          dash
        )}
        {job.suggestionId && <span className="block text-xs text-fg-subtle">{t('shortsJobs.fromSuggestion')}</span>}
      </td>
      <td {...stackTable.cell(t('shortsJobs.cols.times'))} className={`${tdClass} ${wideOnly} text-xs text-fg-muted whitespace-nowrap`}>
        <span className="block">{fillNodes(t('shortsJobs.created'), { when: <LocalTime value={job.createdAt} withTime /> })}</span>
        <span className="block">{fillNodes(t('shortsJobs.updated'), { when: <LocalTime value={job.updatedAt} withTime /> })}</span>
      </td>
      <td {...stackTable.cell(t('content.actions'))} className={`${tdClass} text-sm`}>
        <div className="flex flex-col items-start gap-2">
          <Link href={jobHref(job)} className={`${linkClass} whitespace-nowrap`} data-testid="shorts-job-open">{t('shortsJobs.open')}</Link>
          <JobButtons job={job} canManage={canManage} actions={actions} />
        </div>
      </td>
    </tr>
  );
}

export function ShortsJobsTable({ kind, jobs, canManage }: { kind: AdminShortsJobKind; jobs: AdminShortsJob[]; canManage: boolean }) {
  const { t } = useLanguage();
  const actions = useShortsJobActions();
  useRefreshWhile(jobs.some(isActive));
  const cols: Array<[MessageKey, boolean]> =
    kind === 'suggest'
      ? [['shortsJobs.cols.video', false], ['shortsJobs.cols.status', false], ['shortsJobs.cols.attempt', false], ['shortsJobs.cols.suggestions', false], ['shortsJobs.cols.cost', false], ['shortsJobs.cols.times', true]]
      : [['shortsJobs.cols.source', false], ['shortsJobs.cols.status', false], ['shortsJobs.cols.attempts', false], ['shortsJobs.cols.short', false], ['shortsJobs.cols.times', true]];
  return (
    <div>
      <ActionFeedback error={actions.action.error} message={actions.action.message} />
      <div className={tableWrapClass}>
        <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="shorts-jobs-table" data-kind={kind}>
          <caption className="sr-only">{t(kind === 'suggest' ? 'shortsJobs.suggestTitle' : 'shortsJobs.extractTitle')}</caption>
          <thead {...stackTable.rowgroup} className="border-b border-border">
            <tr {...stackTable.row}>
              {cols.map(([key, wide]) => (
                <th key={key} {...stackTable.columnheader} className={wide ? `${thClass} ${wideOnly}` : thClass} scope="col">{t(key)}</th>
              ))}
              <th {...stackTable.columnheader} className={thClass} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {jobs.map((job) =>
              job.kind === 'suggest' ? <RunRow key={job.id} job={job} canManage={canManage} actions={actions} /> : <ExtractRow key={job.id} job={job} canManage={canManage} actions={actions} />,
            )}
          </tbody>
        </table>
      </div>
      {actions.dialog}
    </div>
  );
}

/** The log of the current round as a list; `earlier` lines from earlier rounds open in a dialog. */
function LogList({ lines, testId }: { lines: ShortsJobLogEntry[]; testId: string }) {
  const { t, locale } = useLanguage();
  if (!lines.length) return <p className="text-sm text-fg-muted" data-testid={`${testId}-empty`}>{t('shortsJobs.log.empty')}</p>;
  return (
    <ol className="divide-y divide-border" data-testid={testId}>
      {lines.map((line, i) => (
        <li key={`${line.at}-${i}`} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-baseline sm:gap-4">
          <span className="shrink-0 text-xs text-fg-muted whitespace-nowrap"><LocalTime value={line.at} withTime clock /></span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <LogLine entry={line} />
            {line.round > 1 && <span className="ms-2 whitespace-nowrap text-xs text-fg-subtle">{t('shortsJobs.log.round', { n: formatNumber(line.round, locale) })}</span>}
            {line.actorId && <span className="ms-2 text-xs text-fg-subtle">{fillNodes(t('shortsJobs.log.actor'), { who: <MonoId value={line.actorId} max={12} /> })}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

function EarlierAttempts({ job, earlier }: { job: AdminShortsJob; earlier: number }) {
  const { t } = useLanguage();
  const ref = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [lines, setLines] = useState<ShortsJobLogEntry[]>([]);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  const show = async () => {
    setOpen(true);
    setState('loading');
    try {
      const result = await getShortsJobLog(job.kind, job.id);
      if (!result.ok) throw new Error(result.error);
      // Newest first, like the current attempt
      setLines([...result.data.lines].reverse());
      setState('ready');
    } catch (error) {
      logger.warn('[shorts-jobs] Log history load failed', { id: job.id, error: error instanceof Error ? error.message : String(error) });
      reportError(error, { shown: true, extra: { where: 'shorts-jobs-log', kind: job.kind } });
      setState('error');
    }
  };
  if (earlier <= 0) return null;
  return (
    <>
      <button type="button" className={`${smallButtonClass} mt-3`} onClick={() => void show()} data-testid="shorts-job-earlier">
        {t('shortsJobs.log.earlier', { count: earlier })}
      </button>
      <dialog
        ref={ref}
        onCancel={(e) => {
          e.preventDefault();
          setOpen(false);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpen(false);
        }}
        aria-labelledby={`${ids}-title`}
        className="m-0 ms-auto h-dvh max-h-none w-full max-w-full border-0 border-s border-border bg-surface p-0 text-fg shadow-2xl sm:w-[34rem]"
        data-testid="shorts-job-history"
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
            <h2 id={`${ids}-title`} className="text-lg font-semibold">{t('shortsJobs.log.historyTitle')}</h2>
            <button type="button" className={smallButtonClass} onClick={() => setOpen(false)} data-testid="shorts-job-history-close">{t('shortsJobs.log.close')}</button>
          </div>
          <div className="flex-1 overflow-y-auto px-5 py-3">
            {state === 'loading' && <p className="text-sm text-fg-muted" role="status">{t('shortsJobs.log.loading')}</p>}
            {state === 'error' && <ErrorAlert testId="shorts-job-history-error">{t('content.loadFailed')}</ErrorAlert>}
            {state === 'ready' && <LogList lines={lines} testId="shorts-job-history-lines" />}
          </div>
        </div>
      </dialog>
    </>
  );
}

function Fact({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm text-fg [overflow-wrap:anywhere]" data-testid={testId}>{children}</dd>
    </div>
  );
}

const took = (from: string, to: string | null) => (to ? Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000) : null);

/** A job's own page: what it is, its state and reason, its timings, its current attempt's log. */
export function ShortsJobDetailView({ detail, canManage }: { detail: AdminShortsJobDetail; canManage: boolean }) {
  const { t, locale: l } = useLanguage();
  const locale = l as Loc;
  const job = detail.job;
  const actions = useShortsJobActions();
  useRefreshWhile(isActive(job));
  const finishedAt = job.kind === 'suggest' ? job.completedAt : job.finishedAt;
  const duration = took(job.createdAt, finishedAt);
  return (
    <div className="space-y-6" data-testid="shorts-job-detail" data-kind={job.kind} data-job-status={job.status}>
      <ActionFeedback error={actions.action.error} message={actions.action.message} />
      <HelpCard as="section" help="operations.shorts-job" className="rounded-lg border border-border bg-surface p-4 sm:p-5" aria-labelledby="shorts-job-facts-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="shorts-job-facts-title" className="text-lg font-semibold text-fg">{t(job.kind === 'suggest' ? 'shortsJobs.detail.runTitle' : 'shortsJobs.detail.extractTitle')}</h2>
            <div className="mt-2"><StatusCell job={{ ...job, lastLog: null }} /></div>
          </div>
          <div className="sm:me-6"><JobButtons job={job} canManage={canManage} actions={actions} /></div>
        </div>
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
          <Fact label={t('shortsJobs.cols.video')}>
            <VideoCell id={job.kind === 'suggest' ? job.videoId : job.sourceVideoId} title={job.kind === 'suggest' ? job.videoTitle : job.sourceTitle} />
          </Fact>
          <Fact label={t('shortsJobs.detail.channel')}>
            <Link href={`/channels/${encodeURIComponent(job.channelId)}`} className={linkClass}><MonoId value={job.channelId} max={18} inControl /></Link>
          </Fact>
          <Fact label={t('shortsJobs.detail.owner')}>
            <Link href={`/users/${encodeURIComponent(job.ownerId)}`} className={linkClass}><MonoId value={job.ownerId} max={18} inControl /></Link>
          </Fact>
          {job.kind === 'suggest' ? (
            <>
              <Fact label={t('shortsJobs.detail.trigger')}>{t(`shortsJobs.triggers.${job.trigger}`)}</Fact>
              <Fact label={t('shortsJobs.cols.attempt')} testId="shorts-job-round">{attemptText(t, locale, job.round, job.attempt)}</Fact>
              <Fact label={t('shortsJobs.detail.model')}>
                <span className="font-mono text-xs" dir="ltr">{job.model ?? dash}</span>
                {job.promptVersion !== null && <span className="block text-xs text-fg-muted">{t('shortsJobs.detail.promptVersion', { n: formatNumber(job.promptVersion, locale) })}</span>}
              </Fact>
              <Fact label={t('shortsJobs.detail.transcript')}>
                {job.transcriptSource ? t(`shortsJobs.transcripts.${job.transcriptSource}`) : dash}
                {job.captionJobId && (
                  <Link href="/operations/caption-jobs?filter=all" className={`${linkClass} block text-xs`} data-testid="shorts-job-caption-job">
                    {fillNodes(t('shortsJobs.detail.captionJob'), { id: <MonoId value={job.captionJobId} max={14} inControl /> })}
                  </Link>
                )}
              </Fact>
              <Fact label={t('shortsJobs.detail.analysed')} testId="shorts-job-minutes">
                {minutesText(t, locale, Math.round(job.durationSec / 60))}
                <span className="block text-xs text-fg-muted">{t('shortsJobs.detail.counted', { minutes: minutesText(t, locale, job.countedMinutes) })}</span>
              </Fact>
              <Fact label={t('shortsJobs.cols.suggestions')} testId="shorts-job-suggestions">
                {job.suggestionsMade === null ? dash : t('shortsJobs.detail.madeKeptUsed', { made: formatNumber(job.suggestionsMade, locale), kept: formatNumber(job.suggestionsKept, locale), used: formatNumber(job.suggestionsUsed, locale) })}
              </Fact>
              <Fact label={t('shortsJobs.cols.cost')} testId="shorts-job-ai-cost">
                {jobMoney(locale, job.costUsd)}
                <span className="block text-xs text-fg-muted">{t('shortsJobs.detail.neurons', { n: formatNumber(job.neuronsUsed, locale) })}</span>
              </Fact>
            </>
          ) : (
            <>
              <Fact label={t('shortsJobs.detail.range')}><span className="tabular-nums" dir="ltr">{clock(locale, job.startSec)}–{clock(locale, job.endSec)}</span></Fact>
              <Fact label={t('shortsJobs.cols.attempts')} testId="shorts-job-attempts">{formatNumber(job.attempts, locale)}</Fact>
              <Fact label={t('shortsJobs.detail.render')} testId="shorts-job-render">{detail.render ? t(`shortsJobs.renders.${detail.render}`) : dash}</Fact>
              <Fact label={t('shortsJobs.cols.short')}>
                {job.targetVideoId ? (
                  <Link href={`/videos/${encodeURIComponent(job.targetVideoId)}`} className={linkClass}><MonoId value={job.targetVideoId} max={18} inControl /></Link>
                ) : (
                  dash
                )}
              </Fact>
              <Fact label={t('shortsJobs.detail.suggestion')}>{job.suggestionId ? <MonoId value={job.suggestionId} max={18} /> : t('shortsJobs.detail.byHand')}</Fact>
              <Fact label={t('shortsJobs.detail.countedMonth')}>{job.countedMonth ? <bdi>{formatMonth(job.countedMonth, locale)}</bdi> : t('shortsJobs.detail.notCounted')}</Fact>
            </>
          )}
          <Fact label={t('shortsJobs.detail.createdAt')}><LocalTime value={job.createdAt} withTime /></Fact>
          <Fact label={t('shortsJobs.detail.finishedAt')}>{finishedAt ? <LocalTime value={finishedAt} withTime /> : dash}</Fact>
          <Fact label={t('shortsJobs.detail.took')} testId="shorts-job-took">{duration === null ? dash : formatDurationWords(locale, duration)}</Fact>
        </dl>
        {job.kind === 'extract' && detail.render === 'ready' && job.status !== 'ready' && (
          <p className="mt-4 text-sm text-fg-muted" data-testid="shorts-job-handoff">{t('shortsJobs.detail.handoff')}</p>
        )}
      </HelpCard>

      <HelpCard as="section" help="operations.shorts-log" className="rounded-lg border border-border bg-surface p-4 sm:p-5" aria-labelledby="shorts-job-log-title">
        <h2 id="shorts-job-log-title" className="text-lg font-semibold text-fg">{t('shortsJobs.log.title')}</h2>
        <p className="mt-1 mb-3 text-sm text-fg-muted">{t('shortsJobs.log.note')}</p>
        {/* The API gives the log oldest first; the page reads newest first, like the earlier attempts' panel */}
        <LogList lines={[...detail.log].reverse()} testId="shorts-job-log" />
        <EarlierAttempts job={job} earlier={detail.earlierLogLines} />
      </HelpCard>

      {detail.suggestions && detail.suggestions.length > 0 && (
        <HelpCard as="section" help="operations.shorts-suggestions" className="rounded-lg border border-border bg-surface p-4 sm:p-5" aria-labelledby="shorts-job-suggestions-title">
          <h2 id="shorts-job-suggestions-title" className="mb-3 text-lg font-semibold text-fg">{t('shortsJobs.detail.suggestionsTitle')}</h2>
          <ul className="divide-y divide-border" data-testid="shorts-job-suggestion-list">
            {detail.suggestions.map((s) => (
              <li key={s.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <span className="min-w-0 text-sm text-fg [overflow-wrap:anywhere]" dir="auto">{locale === 'ar' ? s.titleAr : s.titleEn}</span>
                <MetaLine
                  locale={locale}
                  className="text-xs text-fg-muted tabular-nums"
                  parts={[<span key="range" dir="ltr">{clock(locale, s.startSec)}–{clock(locale, s.endSec)}</span>, t(`shortsJobs.suggestionStates.${s.status}` as MessageKey)]}
                />
              </li>
            ))}
          </ul>
        </HelpCard>
      )}
      {actions.dialog}
    </div>
  );
}
