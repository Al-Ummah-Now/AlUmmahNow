import Link from '@/components/AppLink';
import { listMediaJobs, listProcessingVideos } from '@/lib/api/admin';
import type { MediaJob, ProcessingVideosResponse } from '@/lib/api/types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { cardClass, fieldClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { videoFailuresById } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { LiveRefresh } from '@/components/LiveRefresh';
import { Select } from '@/components/select/Select';
import { JobsTable } from '../JobsTable';
import { JOB_FILTERS, JOB_STATUS_LABEL } from '../metrics';
import { FILTER_LABEL, JOB_OPTION_PREFIX, PROCESSING_FILTERS, listsReadyVideos, parseView, viewQuery, viewValue, type ProcessingView } from './labels';
import { ProcessingTable } from './ProcessingTable';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Most video ids one jobs read takes (admin-api /api/media/jobs ?ids=) */
const JOB_IDS_PER_READ = 100;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const pageHref = (view: ProcessingView, offset: number) => `/media/processing?${new URLSearchParams({ ...viewQuery(view), ...(offset ? { offset: String(offset) } : {}) })}`;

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
 * Media pipeline › Processing: one list of the videos that need a look, each with its upload state, Bunny's and its
 * R2 transcode (state, reason, logs), with Sync from Bunny, Retry and Mark failed. The one select shows videos by
 * upload state (stuck, processing, failed, failed on R2, stalled, needs re-upload) or by R2 transcode (queued,
 * transcoding, failed, ready, cancelled; "Transcode again" on a failed one). It replaces the old Processing page and
 * Delivery › Transcodes, which listed the same videos twice.
 */
export default async function MediaProcessingPage({ searchParams }: PageProps) {
  const access = await requireTab('/media', 'processing');
  if (!access) return null;
  const params = await searchParams;
  const view = parseView(params);
  const offset = Math.max(0, Number.parseInt(String(params.offset ?? ''), 10) || 0);
  const { t, locale } = await getI18n();

  let data: ProcessingVideosResponse | null = null;
  let jobRows: MediaJob[] | null = null;
  if (view.kind === 'upload') {
    try {
      data = await listProcessingVideos({ status: view.filter, offset });
    } catch (error) {
      logger.error('[media] Failed to load the processing list', { filter: view.filter, error: message(error) });
    }
  } else {
    try {
      jobRows = await listMediaJobs({ status: view.status === 'all' ? undefined : view.status, limit: 50 });
    } catch (error) {
      logger.error('[media] Failed to load the transcodes', { status: view.status, error: message(error) });
    }
  }
  const items = data?.items ?? [];
  // The transcode column of the upload view: its own read, so a failure only empties that column
  const jobs = view.kind === 'upload' && data ? await jobsOf(items.map((v) => v.id)) : {};
  const failures = await videoFailuresById(
    failureIds(
      view.kind === 'upload'
        ? items.map((v) => ({ id: v.id, failed: v.uploadStatus === 'failed' || v.r2Status === 'failed' || !!v.processingIssue || jobs?.[v.id]?.status === 'failed' }))
        : (jobRows ?? []).map((j) => ({ id: j.video_id, failed: j.status === 'failed' })),
    ),
  );
  const failed = view.kind === 'upload' ? !data : !jobRows;

  return (
    <section aria-labelledby="media-processing-title" data-testid="media-processing">
      {/* An upload or a transcode that starts, finishes or fails re-renders the list */}
      <LiveRefresh topics={['uploads']} />
      <LiveRefresh topics={['media']} kinds={['job']} />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="media-processing-title" className="text-lg font-semibold text-fg">{t(listsReadyVideos(view) ? 'processing.titleAll' : 'processing.title')}</h2>
          <p className="text-fg-muted text-sm mt-1">{t(listsReadyVideos(view) ? 'processing.subtitleAll' : 'processing.subtitle')}</p>
        </div>
        <Link href="/errors" className={`${linkClass} text-sm`}>{t('processing.errorsLink')}</Link>
      </div>

      <form method="get" className="mb-6 flex flex-wrap items-end gap-2" data-testid="processing-filter">
        <label className="flex flex-col gap-1 text-sm text-fg-muted">
          {t('processing.filterLabel')}
          <Select name="show" defaultValue={viewValue(view)} className={fieldClass}>
            <optgroup label={t('mediaArea.uploadFilters')}>
              {PROCESSING_FILTERS.map((f) => (
                <option key={f} value={f}>{t(FILTER_LABEL[f])}</option>
              ))}
            </optgroup>
            <optgroup label={t('mediaArea.transcodeFilters')}>
              {JOB_FILTERS.map((s) => (
                <option key={s} value={`${JOB_OPTION_PREFIX}${s}`}>{s === 'all' ? t('mediaDelivery.filterAll') : t(JOB_STATUS_LABEL[s])}</option>
              ))}
            </optgroup>
          </Select>
        </label>
        <button type="submit" className={secondaryButtonClass}>{t('processing.apply')}</button>
      </form>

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
            <div className={`${cardClass} text-center text-fg-muted`} data-testid="processing-empty">{t(typeof data.nextOffset === 'number' || offset > 0 ? 'processing.pageEmpty' : 'processing.empty')}</div>
          )}
          {/* A new page starts with nothing selected */}
          {items.length > 0 && <ProcessingTable key={`${view.filter}:${offset}`} rows={items} jobs={jobs} failures={failures} locale={locale} />}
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
          ? <div className={`${cardClass} text-center text-fg-muted`} data-testid="delivery-jobs-empty">{t('mediaDelivery.jobsEmpty')}</div>
          : <JobsTable jobs={jobRows} failures={failures} />
      )}
    </section>
  );
}
