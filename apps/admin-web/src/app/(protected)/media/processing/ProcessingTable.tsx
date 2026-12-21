'use client';

import { useId, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ProcessingRetryResult, VideoFailure } from '@al-ummah/shared-types';
import { markProcessingFailed, retryAllProcessing, syncProcessing } from '@/lib/api/admin';
import { retryFailed } from '@/lib/retry-failed';
import { resolutionsLabel } from '@/lib/resolution-label';
import { NEXT_STEP_LABEL, nextStep, processingState, retryOutcomeText, retryOutcomeTone, type ProcessingNextStep, type ProcessingState, type ProcessingTone, waitWords } from '@/lib/processing-status';
import { ConfirmButton, useConfirm } from '@/components/content/actions';
import { useRetryConfirm } from '@/components/content/failure-retry';
import { Chip, cardTable, primarySmallButtonClass, smallButtonClass, type ChipTone } from '@/components/content/parts';
import { BulkBar } from '@/components/list/BulkBar';
import type { ActionResult } from '@/lib/api/errors';
import type { MediaJob, ProcessingVideoRow, SyncPreview } from '@/lib/api/types';
import Link from '@/components/AppLink';
import { JobReason, JobStatusChip } from '../JobsTable';
import type { Locale } from '@/i18n/config';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, cardClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { failureHref } from '@/lib/video-failure';
import { OUTCOME_LABEL, bunnyLabel, checkLabel, ourStatusLabel } from './labels';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { Sep } from '@/components/Sep';
import { numberFormat } from '@al-ummah/shared-types';

import { Tip } from '@/components/help/Tip';
import { HelpCard } from '@/components/help/HelpCard';
import { CellValue } from '@/components/list/Cell';
const thClass = 'text-start px-3 sm:px-4 py-3 text-fg-muted font-medium whitespace-nowrap text-sm';

const CHIP_TONE: Record<ProcessingTone, ChipTone> = { progress: 'info', waiting: 'neutral', warning: 'warn', danger: 'bad', ok: 'good' };
const OUTCOME_CLASS = { done: 'text-fg border-s-4 border-s-success-fg', explained: 'text-fg border-s-4 border-s-warning-fg', error: 'text-danger-fg border-s-4 border-s-danger-fg' } as const;

/**
 * Media pipeline › Processing: the videos that need a look, one plain status each (lib/processing-status.ts) and
 * the one next step (Retry, Check Bunny again, Mark failed, Open logs, or what the uploader must do). Bunny's state,
 * the R2 job and the check loop are behind each row's Details. On a phone each video is a card (cardTable).
 *
 * Retry processing answers per video (queued again / checking Bunny again / can't retry because …): the lines stay
 * at the top and under each row while the list refreshes to the new states. Bulk actions show only with rows
 * selected; "Retry all in this view" queues an admin job for the whole filter after a confirm with its count. Every
 * action goes through admin-api (permission + audit) and queues the work in api-videos.
 */
export function ProcessingTable({ rows, jobs, failures, filter, filterCount, retryAllAllowed }: {
  rows: ProcessingVideoRow[];
  /** Each row's R2 transcode by video id (one per video); null when they could not be read */
  jobs: Readonly<Record<string, MediaJob>> | null;
  /** Why the failed ones failed, by id */
  failures: Readonly<Record<string, VideoFailure>>;
  locale: Locale;
  /** The filter shown (Retry all queues it) */
  filter: string;
  /** How many videos the filter holds across pages; null when unknown */
  filterCount: number | null;
  retryAllAllowed: boolean;
}) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const ids = useId();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<React.ReactNode>(null);
  const [preview, setPreview] = useState<SyncPreview[] | null>(null);
  const [outcomes, setOutcomes] = useState<ProcessingRetryResult[]>([]);
  // The page's clock for "queued for 12 min": read once per render of the list, refreshed with it
  const [now] = useState(() => Date.now());

  const { mayRetry, dialog } = useRetryConfirm(failures);
  const { confirm, dialog: retryAllDialog } = useConfirm();
  const chosen = [...selected];
  const allSelected = rows.length > 0 && selected.size === rows.length;
  const titleOf = (id: string) => rows.find((r) => r.id === id)?.title || id;
  const outcomeOf = useMemo(() => new Map(outcomes.map((o) => [o.videoId, o])), [outcomes]);
  const percent = (ratio: number) => numberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(ratio);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function run<T>(name: string, action: () => Promise<ActionResult<T>>, done: (data: T) => void) {
    setBusy(name);
    setError(null);
    setNotice(null);
    let result: ActionResult<T>;
    try {
      result = await action();
    } catch (e) {
      logger.error('[processing] Action request failed', { name, error: e instanceof Error ? e.message : String(e) });
      result = { ok: false, status: 0, error: 'request failed' };
    }
    setBusy(null);
    if (!result.ok) {
      logger.warn('[processing] Action failed', { name, status: result.status });
      setError(result.status === 401 ? t('errors.notAuthenticated') : t('processing.failed'));
      return;
    }
    done(result.data);
  }

  const retry = async (videoIds: string[]) => {
    if (!(await mayRetry(videoIds))) return;
    await run('retry', () => retryFailed(videoIds), ({ results }) => {
      // Newest answers first; an earlier answer for the same video is replaced
      setOutcomes((prev) => [...results, ...prev.filter((o) => !results.some((r) => r.videoId === o.videoId))]);
      setSelected(new Set());
      router.refresh();
    });
  };

  const startPreview = () => run('preview', () => syncProcessing(chosen, true), (data) => setPreview(data.results));

  const applySync = () =>
    run('sync', () => syncProcessing(chosen, false), () => {
      setPreview(null);
      setNotice(t('processing.queued', { count: chosen.length }));
      setSelected(new Set());
      router.refresh();
    });

  const markFailed = (videoIds: string[], reason: string) =>
    run('markFailed', () => markProcessingFailed(videoIds, reason.trim() || undefined), () => {
      setNotice(t('processing.markedFailed', { count: videoIds.length }));
      setSelected(new Set());
      router.refresh();
    });

  const retryAll = async () => {
    const count = filterCount ?? rows.length;
    if (!(await confirm({
      title: t('processing.retryAllTitle', { count }),
      body: t('processing.retryAllBody'),
      confirmLabel: t('processing.nextRetry'),
      testId: 'processing-retry-all-confirm',
    }))) return;
    await run('retryAll', () => retryAllProcessing(filter), (data) => {
      const jobId = data.job?.id;
      setNotice(
        <>
          {t('processing.retryAllQueued', { count })}{' '}
          <Link href={`/operations/jobs?${new URLSearchParams({ status: 'all', kind: 'processing.retry-all', ...(jobId ? { targetKind: 'video', targetId: 'processing-retry' } : {}) })}`} className={linkClass} data-testid="processing-retry-all-job">
            {t('processing.retryAllJobLink')}
          </Link>
        </>,
      );
      setSelected(new Set());
      router.refresh();
    });
  };

  function outcomeText(p: SyncPreview): string {
    if (p.error) return t('processing.failed');
    const plan = p.plan;
    if (!plan) return t('processing.bunnyUnknown');
    const noChange = Object.keys(plan.patch ?? {}).length === 0 && (plan.unset ?? []).length === 0;
    if (noChange && plan.outcome !== 'pending') return t('processing.outcomeNoChange');
    return OUTCOME_LABEL[plan.outcome] ? t(OUTCOME_LABEL[plan.outcome]) : plan.outcome;
  }

  const stateLabel = (state: ProcessingState) =>
    state.since ? fillNodes(state.label, { date: <LocalTime value={state.since} withTime /> }) : state.label;

  /** The row's one next step: a button, a link, or what is left to the uploader */
  function renderNextStep(row: ProcessingVideoRow, step: ProcessingNextStep) {
    const title = row.title || row.id;
    const sr = <span className="sr-only"> <bdi>{title}</bdi></span>;
    if (step === 'retry' || step === 'check_bunny') {
      return (
        <button type="button" className={`${step === 'retry' ? primarySmallButtonClass : smallButtonClass} min-h-11 md:min-h-0`} disabled={!!busy} onClick={() => retry([row.id])} data-testid="processing-row-retry" data-step={step}>
          {busy === 'retry' ? t('content.working') : t(NEXT_STEP_LABEL[step])}
          {sr}
        </button>
      );
    }
    if (step === 'mark_failed') {
      return (
        <ConfirmButton
          label={t('processing.markFailed')}
          title={t('processing.markFailedTitle', { count: 1 })}
          body={t('processing.markFailedBody')}
          confirmLabel={t('processing.markFailed')}
          withReason
          reasonHint={t('processing.markFailedHint')}
          reasonMaxLength={300}
          danger
          busy={busy === 'markFailed'}
          buttonClassName="min-h-11 md:min-h-0"
          testId="processing-row-mark-failed"
          onConfirm={(reason) => markFailed([row.id], reason)}
        />
      );
    }
    if (step === 'logs') {
      return (
        <Link href={failureHref(row.id)} className={`${smallButtonClass} min-h-11 md:min-h-0`} data-testid="processing-row-logs">
          {t('processing.nextLogs')}
          {sr}
        </Link>
      );
    }
    return <p className="text-sm text-fg-muted max-w-[16rem]" data-testid="processing-row-note" data-step={step}>{t(NEXT_STEP_LABEL[step])}</p>;
  }

  return (
    <div className="space-y-4">
      {dialog}
      {retryAllDialog}
      {error && <ErrorAlert testId="processing-action-error">{error}</ErrorAlert>}
      {notice && (
        <p role="status" className="rounded-lg border border-border border-s-4 border-s-success-fg bg-surface-2 px-4 py-3 text-sm text-fg" data-testid="processing-notice">
          {notice}
        </p>
      )}

      {outcomes.length > 0 && (
        <HelpCard help="media.retry-results" className={`${cardClass} !p-4`} aria-labelledby={`${ids}-outcomes`} data-testid="processing-outcomes">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <h3 id={`${ids}-outcomes`} className="text-base font-semibold text-fg">{t('processing.retryResultsTitle')}</h3>
            <button type="button" className={`${linkClass} text-sm`} onClick={() => setOutcomes([])} data-testid="processing-outcomes-dismiss">{t('processing.dismiss')}</button>
          </div>
          {/* The live region wraps the list, so the list keeps its own role */}
          <div role="status">
            <ul className="space-y-2">
              {outcomes.map((o) => (
                <li key={o.videoId} className={`rounded bg-surface-2 px-3 py-2 text-sm ${OUTCOME_CLASS[retryOutcomeTone(o.outcome)]}`} data-video-id={o.videoId} data-outcome={o.outcome} data-testid="processing-outcome-line">
                  <span className="font-medium"><bdi>{titleOf(o.videoId)}</bdi></span>
                  <Sep />
                  {retryOutcomeText(t, o)}
                </li>
              ))}
            </ul>
          </div>
        </HelpCard>
      )}

      {retryAllAllowed && (filterCount ?? rows.length) > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2" data-testid="processing-view-actions">
          <button type="button" className={smallButtonClass} disabled={!!busy} onClick={retryAll} data-testid="processing-retry-all">
            {busy === 'retryAll' ? t('content.working') : t('processing.retryAll', { count: filterCount ?? rows.length })}
          </button>
        </div>
      )}

      {preview && (
        <HelpCard help="media.sync-preview" className={cardClass} aria-labelledby={`${ids}-preview`} data-testid="processing-preview">
          <h3 id={`${ids}-preview`} className="text-lg font-semibold text-fg mb-2">{t('processing.previewTitle')}</h3>
          <p className="text-fg-muted text-sm mb-3">{t('processing.previewIntro')}</p>
          <ul className="space-y-1 mb-4">
            {preview.map((p) => (
              <li key={p.videoId} className="text-sm text-fg" data-video-id={p.videoId} data-outcome={p.plan?.outcome ?? 'error'}>
                <span className="font-medium"><bdi>{titleOf(p.videoId)}</bdi></span>
                <Sep />
                {bunnyLabel(t, p.bunny)}
                {' → '}
                {outcomeText(p)}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primaryButtonClass} disabled={!!busy} onClick={applySync} data-testid="processing-apply">
              {t('processing.previewApply')}
            </button>
            <button type="button" className={secondaryButtonClass} disabled={!!busy} onClick={() => setPreview(null)}>
              {t('processing.previewCancel')}
            </button>
          </div>
        </HelpCard>
      )}

      <div className={cardTable.wrap}>
        <table className={cardTable.table} data-testid="processing-table">
          <caption className="sr-only">{t('processing.tableCaption')}</caption>
          <thead className={cardTable.head}>
            <tr className="border-b border-border">
              <th className={`${thClass} w-12`} scope="col">
                <input type="checkbox" className="h-5 w-5 align-middle accent-accent" aria-label={t('processing.selectAll')} checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} data-testid="processing-select-all" />
              </th>
              <th className={thClass} scope="col">{t('processing.colVideo')}</th>
              <th className={thClass} scope="col">{t('processing.colStatus')}</th>
              <th className={thClass} scope="col">{t('processing.colNext')}</th>
            </tr>
          </thead>
          <tbody className={cardTable.body}>
            {rows.map((row) => {
              const job = jobs?.[row.id] ?? null;
              const failure = failures[row.id] ?? null;
              const state = processingState(t, { row, job, failure, now, duration: (seconds) => waitWords(seconds, locale), percent });
              const step = nextStep(state, row, now);
              const outcome = outcomeOf.get(row.id);
              const r2 = row.r2 ?? null;
              return (
                <tr key={row.id} className={`${cardTable.row} relative`} data-video-id={row.id} data-status={row.uploadStatus ?? 'ready'} data-state={state.kind} data-step={step} data-testid="processing-row">
                  {/* On a phone the box sits in the card's top corner, beside the title, not on a line of its own */}
                  <td className={`${cardTable.cell} absolute top-0 end-0 !p-1 md:static md:!px-4 md:!py-3 md:w-12`}>
                    <label className="inline-flex items-center justify-center min-h-11 min-w-11 md:min-h-0 md:min-w-0 cursor-pointer">
                      <input type="checkbox" className="h-5 w-5 accent-accent" aria-label={t('processing.selectVideo', { title: row.title || row.id })} checked={selected.has(row.id)} onChange={() => toggle(row.id)} data-testid="processing-select" />
                    </label>
                  </td>
                  <td className={`${cardTable.cell} pe-14 pb-1 md:pe-4 md:pb-3 md:min-w-[16rem] md:max-w-[28rem]`}>
                    <div className="font-medium text-fg [overflow-wrap:anywhere]"><bdi>{row.title || row.id}</bdi></div>
                    {row.dateCreated && <div className="text-fg-muted text-xs mt-0.5">{fillNodes(t('processing.created'), { date: <LocalTime value={row.dateCreated} withTime /> })}</div>}
                    <details className="mt-2 group" data-testid="processing-details">
                      {/* Chevron is a square SVG so rotating it open keeps the same gap; only the
                          label underlines on hover, never the chevron. */}
                      <summary className="group/summary text-link hover:text-link-hover text-sm cursor-pointer inline-flex items-center gap-1.5 min-h-11 md:min-h-0 list-none [&::-webkit-details-marker]:hidden rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                        <svg data-help-exempt="the arrow of a labelled disclosure" aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90 rtl:group-not-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 3.5l4.5 4.5L6 12.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                        <span className="underline-offset-2 group-hover/summary:underline">{t('processing.details')}</span>
                      </summary>
                      <dl data-help-exempt="a video's details, opened inside its row" className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm rounded border border-border bg-surface-2 p-3">
                        <dt className="text-fg-muted">{t('processing.detailsUploadState')}</dt>
                        <dd className="text-fg">{ourStatusLabel(t, row.uploadStatus)}{row.availableResolutions.length > 0 && <><Sep />{resolutionsLabel(row.availableResolutions, t, locale)}</>}</dd>
                        <dt className="text-fg-muted">{t('processing.colR2')}</dt>
                        <dd className="text-fg min-w-0">
                          {r2 || job ? (
                            <span className="flex flex-wrap items-center gap-2">
                              <JobStatusChip status={r2?.status ?? job!.status} t={t} />
                              {job && job.attempts > 0 && <span className="text-fg-muted text-xs">{t('processing.detailsAttempts', { attempts: job.attempts })}</span>}
                            </span>
                          ) : (
                            t('processing.detailsNoR2')
                          )}
                          {job?.error && <div className="mt-1 break-words"><JobReason error={job.error} t={t} /></div>}
                        </dd>
                        <dt className="text-fg-muted">{t('processing.colBunny')}</dt>
                        <dd className="text-fg">
                          {bunnyLabel(t, row.bunny)}
                          {row.bunny?.availableResolutions && <div className="text-fg-muted text-xs">{resolutionsLabel(row.bunny.availableResolutions, t, locale)}</div>}
                        </dd>
                        <dt className="text-fg-muted">{t('processing.colCheck')}</dt>
                        <dd className="text-fg">
                          {fillNodes(checkLabel(t, row.processingCheck, () => '{date}'), {
                            date: row.processingCheck?.nextCheckAt ? <LocalTime value={row.processingCheck.nextCheckAt} withTime /> : '',
                          })}
                        </dd>
                      </dl>
                      <p className="mt-2 text-fg-muted text-xs"><CellValue value={row.id} kind="key" className="aun-cell-wrap" /></p>
                      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                        <Link href={`/videos/${encodeURIComponent(row.id)}`} className={linkClass}>{t('processing.detailsOpenVideo')}</Link>
                        <Link href={failureHref(row.id)} className={linkClass}>{t('processing.detailsTroubleshoot')}</Link>
                      </p>
                    </details>
                  </td>
                  <td className={`${cardTable.cell} pt-1 md:pt-3 md:min-w-[14rem]`} data-testid="processing-state">
                    <Chip help="media.processing-state" tone={CHIP_TONE[state.tone]} large>
                      <span className="whitespace-normal">{stateLabel(state)}</span>
                    </Chip>
                    {state.kind === 'transcoding' && typeof r2?.progress === 'number' && (
                      <Tip as="div" help="content.encode-progress" detail={t('mediaDelivery.r2Progress', { progress: Math.round(r2.progress * 100) })} className="mt-2 h-1.5 w-40 max-w-full rounded-full bg-surface-2 overflow-hidden" role="progressbar" aria-label={state.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r2.progress * 100)}>
                        <div className="h-full bg-accent" style={{ inlineSize: `${Math.round(r2.progress * 100)}%` }} />
                      </Tip>
                    )}
                    {state.why && <p className="mt-2 text-sm text-fg max-w-prose">{state.why}</p>}
                    {outcome && (
                      <p data-help-exempt="a message: its words say what the retry did" className={`mt-2 rounded bg-surface-2 px-2 py-1.5 text-sm ${OUTCOME_CLASS[retryOutcomeTone(outcome.outcome)]}`} data-testid="processing-outcome" data-outcome={outcome.outcome}>
                        {retryOutcomeText(t, outcome)}
                      </p>
                    )}
                  </td>
                  <td className={cardTable.actions}>{renderNextStep(row, step)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <BulkBar
        count={selected.size}
        label={t('processing.selected', { count: selected.size })}
        selectedText={t('processing.selected', { count: selected.size })}
        onClear={() => setSelected(new Set())}
        testId="processing-bulk"
        countTestId="processing-bulk-count"
      >
        <button type="button" className={primarySmallButtonClass} disabled={!chosen.length || !!busy} onClick={() => retry(chosen)} data-testid="processing-retry">
          {busy === 'retry' ? t('content.working') : t('processing.retry')}
        </button>
        <button type="button" className={smallButtonClass} disabled={!chosen.length || !!busy} onClick={startPreview} data-testid="processing-sync">
          {t('processing.sync')}
        </button>
        <ConfirmButton
          label={t('processing.markFailed')}
          title={t('processing.markFailedTitle', { count: chosen.length })}
          body={t('processing.markFailedBody')}
          confirmLabel={t('processing.markFailed')}
          withReason
          reasonHint={t('processing.markFailedHint')}
          reasonMaxLength={300}
          danger
          disabled={!chosen.length}
          busy={busy === 'markFailed'}
          testId="processing-mark-failed"
          onConfirm={(reason) => markFailed(chosen, reason)}
        />
      </BulkBar>
    </div>
  );
}
