import { listMediaJobs } from '@/lib/api/admin';
import type { MediaJob } from '@/lib/api/types';
import { getI18n } from '@/i18n/server';
import { cardClass, fieldClass, secondaryButtonClass } from '@/components/ui';
import { SectionLoadError } from '@/components/SectionLoadError';
import { LiveRefresh } from '@/components/LiveRefresh';
import { Select } from '@/components/select/Select';
import { logger } from '@/lib/logger';
import { tryVideoFailures } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { JobsTable } from '../JobsTable';
import { JOB_FILTERS, JOB_STATUS_LABEL, parseJobFilter } from '../metrics';
import { requireMediaManage } from '../access';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Delivery › Jobs: the recent R2 transcodes, filtered by status, with why the failed ones failed and "Transcode again". */
export default async function DeliveryJobsPage({ searchParams }: PageProps) {
  await requireMediaManage();
  const params = await searchParams;
  const filter = parseJobFilter(params.status);
  const { t } = await getI18n();
  let jobs: MediaJob[] | null = null;
  try {
    jobs = await listMediaJobs({ status: filter === 'all' ? undefined : filter, limit: 50 });
  } catch (error) {
    logger.error('[delivery] Failed to load jobs', { error: error instanceof Error ? error.message : String(error) });
  }
  const failures = jobs ? ((await tryVideoFailures(failureIds(jobs.map((j) => ({ id: j.video_id, failed: j.status === 'failed' }))))) ?? {}) : {};

  return (
    <section aria-labelledby="delivery-jobs-title" data-testid="delivery-jobs-section">
      {/* A job that starts, finishes or fails re-renders the table (not the frequent live figures) */}
      <LiveRefresh topics={['media']} kinds={['job']} />
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <h2 id="delivery-jobs-title" className="text-lg font-semibold text-fg">{t('mediaDelivery.jobsTitle')}</h2>
        <form method="get" className="flex flex-wrap items-end gap-2" data-testid="delivery-jobs-filter">
          <label className="flex flex-col gap-1 text-sm text-fg-muted">
            {t('mediaDelivery.filterLabel')}
            <Select name="status" defaultValue={filter} className={fieldClass}>
              {JOB_FILTERS.map((s) => (
                <option key={s} value={s}>{s === 'all' ? t('mediaDelivery.filterAll') : t(JOB_STATUS_LABEL[s])}</option>
              ))}
            </Select>
          </label>
          <button type="submit" className={secondaryButtonClass}>{t('mediaDelivery.apply')}</button>
        </form>
      </div>
      {!jobs && <SectionLoadError testId="delivery-jobs-error" message={t('mediaDelivery.jobsLoadFailed')} retry={t('common.retry')} />}
      {jobs && jobs.length === 0 && <div className={`${cardClass} text-center text-fg-muted`} data-testid="delivery-jobs-empty">{t('mediaDelivery.jobsEmpty')}</div>}
      {jobs && jobs.length > 0 && <JobsTable jobs={jobs} failures={failures} />}
    </section>
  );
}
