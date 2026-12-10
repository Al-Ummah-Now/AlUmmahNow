import Link from '@/components/AppLink';
import { getMediaLive, getProcessingCounts, listMediaJobs, listProcessingVideos } from '@/lib/api/admin';
import type { MediaJob, MediaLive, ProcessingCounts, ProcessingVideosResponse } from '@/lib/api/types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { formatStat, type MessageKey } from '@/i18n/translate';
import { cardClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { videoFailuresById } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { CHIP_FILTERS, type ChipFilter } from '@/lib/processing-status';
import { LiveRefresh } from '@/components/LiveRefresh';
import { JobsTable } from '../JobsTable';
import { JOB_FILTERS, JOB_STATUS_LABEL } from '../metrics';
import { FILTER_LABEL, RETRY_ALL_FILTERS, listsReadyVideos, parseView, viewQuery, type ProcessingFilter, type ProcessingView } from './labels';
import { ProcessingTable } from './ProcessingTable';
import { ProcessingSummary } from './ProcessingSummary';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Most video ids one jobs read takes (admin-api /api/media/jobs ?ids=) */
const JOB_IDS_PER_READ = 100;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const pageHref = (view: ProcessingView, offset: number) => `/media/processing?${new URLSearchParams({ ...viewQuery(view), ...(offset ? { offset: String(offset) } : {}) })}`;

const CHIP_LABEL: Record<ChipFilter, MessageKey> = {
  stuck: 'processing.chipAll',
  transcoding: 'processing.chipTranscoding',
  queued: 'processing.chipQueued',
  stalled: 'processing.chipStalled',
  failed: 'processing.chipFailed',
  needs_reupload: 'processing.chipNeedsReupload',
  flagged: 'processing.chipFlagged',
};

const chipClass = (active: boolean) =>
  `inline-flex items-center gap-2 min-h-11 md:min-h-9 rounded-full border px-3.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
    active ? 'bg-accent text-on-accent border-transparent' : 'bg-surface text-fg border-border hover:bg-surface-hover'
  }`;
const countClass = (active: boolean) => `min-w-6 rounded-full px-1.5 text-xs tabular-nums text-center ${active ? 'bg-on-accent/15' : 'bg-surface-2 text-fg-muted'}`;

/** The R2 transcode of each listed video (media_jobs is one row per video), by video id; null when it could not be read. */
async function jobsOf(ids: string[]): Promise<Record<string, MediaJob> | null> {
  if (!ids.length) return {};
  try {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += JOB_IDS_PER_READ) chunks.push(ids.slice(i, i + JOB_IDS_PER_READ));
    const lists = await Promise.all(chunks.map((chunk) => listMediaJobs({ ids: chunk, limit: chunk.length })));
    return Object.fromEntries(lists.flat().map((j) => [j.video_id, j]));
  } catch (error) {
    logger.error('[media] Failed to load the transcodes of the listed videos', { count: ids.length, error: message(error) });
    return null;
  }
}

/**
 * Media pipeline › Processing (owner 2026-12-01: "processing page needs an overhaul"): what runs now and failed
 * today at the top, state chips with their counts (they apply at once and keep the query), then one row per video
 * with its status in words and its one next step; Bunny, the R2 job and the check loop sit in each row's Details.
 * "Transcode history" (`?job=`) keeps the transcodes list of every state, ready and cancelled ones too.
 */
export default async function MediaProcessingPage({ searchParams }: PageProps) {
  const access = await requireTab('/media', 'processing');
  if (!access) return null;
  const params = await searchParams;
  const view = parseView(params);
  const offset = Math.max(0, Number.parseInt(String(params.offset ?? ''), 10) || 0);
  const { t, locale } = await getI18n();

  const [listResult, countsResult, liveResult] = await Promise.allSettled([
    view.kind === 'upload' ? listProcessingVideos({ status: view.filter, offset }) : listMediaJobs({ status: view.status === 'all' ? undefined : view.status, limit: 50 }),
    getProcessingCounts(),
    getMediaLive(),
  ]);
  if (listResult.status === 'rejected') logger.error('[media] Failed to load the processing list', { view: view.kind, error: message(listResult.reason) });
  if (countsResult.status === 'rejected') logger.error('[media] Failed to load the processing counts', { error: message(countsResult.reason) });
  if (liveResult.status === 'rejected') logger.error('[media] Failed to load the live transcodes', { error: message(liveResult.reason) });
  const data = view.kind === 'upload' && listResult.status === 'fulfilled' ? (listResult.value as ProcessingVideosResponse) : null;
  const jobRows = view.kind === 'job' && listResult.status === 'fulfilled' ? (listResult.value as MediaJob[]) : null;
  const counts: ProcessingCounts | null = countsResult.status === 'fulfilled' ? countsResult.value : null;
  const live: MediaLive | null = liveResult.status === 'fulfilled' && liveResult.value.ok ? liveResult.value.data : null;

  const items = data?.items ?? [];
  // The transcode of each listed video: its own read, so a failure only empties the Details' R2 line
  const jobs = view.kind === 'upload' && data ? await jobsOf(items.map((v) => v.id)) : {};
  const failures = await videoFailuresById(
    failureIds(
      view.kind === 'upload'
        ? items.map((v) => ({ id: v.id, failed: v.uploadStatus === 'failed' || v.r2Status === 'failed' || !!v.processingIssue || jobs?.[v.id]?.status === 'failed' }))
        : (jobRows ?? []).map((j) => ({ id: j.video_id, failed: j.status === 'failed' })),
    ),
  );
  const failed = view.kind === 'upload' ? !data : !jobRows;
  const active = items.some((v) => v.r2Status === 'queued' || v.r2Status === 'transcoding' || v.uploadStatus === 'processing' || v.uploadStatus === 'uploading');
  // The All views list ready videos too, so the heading names every video (a7caee0c6, 923a39c5f)
  const all = listsReadyVideos(view);
  const current: ProcessingFilter | null = view.kind === 'upload' ? view.filter : null;
  const filterCount = current && counts && (CHIP_FILTERS as readonly string[]).includes(current) ? counts.counts[current as ChipFilter] : null;

  return (
    <section aria-labelledby="media-processing-title" data-testid="media-processing">
      {/* An upload that starts, finishes or fails re-renders the list (transcode events: ProcessingSummary) */}
      <LiveRefresh topics={['uploads']} />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="media-processing-title" className="text-lg font-semibold text-fg">{t(all ? 'processing.titleAll' : 'processing.title')}</h2>
          <p className="text-fg-muted text-sm mt-1">{t(all ? 'processing.subtitleAll' : 'processing.subtitle')}</p>
        </div>
        <Link href="/errors" className={`${linkClass} text-sm`}>{t('processing.errorsLink')}</Link>
      </div>

      <ProcessingSummary initial={live} failedLast24h={counts?.failedLast24h ?? null} active={active} />

      <nav aria-label={t('processing.chipsLabel')} className="mb-4" data-testid="processing-filter">
        <ul className="flex flex-wrap items-center gap-2">
          {CHIP_FILTERS.map((filter) => {
            const on = current === filter;
            const count = counts?.counts[filter];
            return (
              <li key={filter}>
                <Link href={`/media/processing?${new URLSearchParams({ status: filter })}`} className={chipClass(on)} aria-current={on ? 'page' : undefined} data-testid={`processing-chip-${filter}`} data-count={count ?? ''}>
                  {t(CHIP_LABEL[filter])}
                  {count !== undefined && <span className={countClass(on)}>{formatStat(count, locale)}</span>}
                </Link>
              </li>
            );
          })}
          {/* A filter reached by a link that has no chip of its own (Processing, Failed on R2, All videos) */}
          {current && !(CHIP_FILTERS as readonly string[]).includes(current) && (
            <li>
              <span className={chipClass(true)} aria-current="page" data-testid={`processing-chip-${current}`}>{t(FILTER_LABEL[current])}</span>
            </li>
          )}
          <li className="ms-auto">
            <Link href="/media/processing?job=all" className={chipClass(view.kind === 'job')} aria-current={view.kind === 'job' ? 'page' : undefined} data-testid="processing-chip-history">
              {t('processing.chipHistory')}
            </Link>
          </li>
        </ul>
        {view.kind === 'job' && (
          <ul className="mt-3 flex flex-wrap items-center gap-2" aria-label={t('processing.chipHistory')} data-testid="processing-history-filter">
            {JOB_FILTERS.map((status) => (
              <li key={status}>
                <Link href={`/media/processing?${new URLSearchParams({ job: status })}`} className={chipClass(view.status === status)} aria-current={view.status === status ? 'page' : undefined} data-testid={`processing-history-${status}`}>
                  {status === 'all' ? t('mediaDelivery.filterAll') : t(JOB_STATUS_LABEL[status])}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {counts?.partial && <p className="mt-2 text-xs text-fg-muted" data-testid="processing-counts-partial">{t('processing.countsPartial', { count: 600 })}</p>}
      </nav>

      {failed && (
        <SectionLoadError
          testId={view.kind === 'upload' ? 'processing-error' : 'delivery-jobs-error'}
          message={t(view.kind === 'upload' ? 'processing.loadFailed' : 'mediaDelivery.jobsLoadFailed')}
          retry={t('common.retry')}
        />
      )}

      {view.kind === 'upload' && data && (
        <>
          {data.truncated && (
            <p role="status" data-testid="processing-partial" className="mb-4 rounded-lg border border-border border-s-4 border-s-warning-fg bg-surface-2 px-4 py-3 text-sm text-fg">
              {t('processing.partialList')}
            </p>
          )}
          {jobs === null && items.length > 0 && (
            <p role="status" data-testid="processing-jobs-error" className="mb-4 rounded-lg border border-border border-s-4 border-s-warning-fg bg-surface-2 px-4 py-3 text-sm text-fg">
              {t('mediaArea.jobsLoadFailed')}
            </p>
          )}
          {items.length === 0 && (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="processing-empty">{t(typeof data.nextOffset === 'number' || offset > 0 ? 'processing.pageEmpty' : 'processing.empty')}</div>
          )}
          {/* A new page starts with nothing selected */}
          {items.length > 0 && (
            <ProcessingTable
              key={`${view.filter}:${offset}`}
              rows={items}
              jobs={jobs}
              failures={failures}
              locale={locale}
              filter={view.filter}
              filterCount={filterCount}
              retryAllAllowed={RETRY_ALL_FILTERS.has(view.filter)}
            />
          )}
          {(offset > 0 || typeof data.nextOffset === 'number') && (
            <nav className="mt-4 flex flex-wrap items-center justify-between gap-2" aria-label={t('processing.pages')} data-testid="processing-pages">
              {offset > 0 ? <Link href={pageHref(view, 0)} className={secondaryButtonClass} data-testid="processing-first">{t('processing.firstPage')}</Link> : <span />}
              {typeof data.nextOffset === 'number' && <Link href={pageHref(view, data.nextOffset)} className={secondaryButtonClass} data-testid="processing-next">{t('processing.nextPage')}</Link>}
            </nav>
          )}
        </>
      )}

      {view.kind === 'job' && jobRows && (
        jobRows.length === 0
          ? <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="delivery-jobs-empty">{t('mediaDelivery.jobsEmpty')}</div>
          : <JobsTable jobs={jobRows} failures={failures} />
      )}
    </section>
  );
}
