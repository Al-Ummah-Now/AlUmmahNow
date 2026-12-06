import Link from '@/components/AppLink';
import { CAPTION_JOB_STATUSES } from '@al-ummah/shared-types';
import { listCaptionJobs, type CaptionJobRow } from '@/lib/api/captions';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { CaptionJobsTable } from '@/components/captions/CaptionJobsTable';
import { settingHref } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Captions & translation › Caption jobs: the newest caption jobs by status, the jobs waiting for
 * the caption budget first (the budget card links here). Every admin reads it.
 */
export default async function CaptionJobsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { t } = await getI18n();
  const raw = (await searchParams).status;
  const status = raw === 'all' ? undefined : raw && (CAPTION_JOB_STATUSES as readonly string[]).includes(raw) ? raw : 'waiting_budget';
  let items: CaptionJobRow[] | null = null;
  try {
    items = (await listCaptionJobs(status)).items;
  } catch (e) {
    logger.error('[caption-jobs] Could not load the jobs', { error: e instanceof Error ? e.message : String(e) });
  }
  const tabs = ['waiting_budget', 'transcribing', 'translating', 'queued', 'failed', 'all'] as const;
  return (
    <div>
      <div className="mb-6 max-w-3xl">
        <p className="text-sm">
          <Link href={settingHref('caption-budget')} className="text-accent underline underline-offset-2 hover:no-underline">{t('captionWaitingJobs.back')}</Link>
        </p>
        <h1 className="mt-2 text-3xl font-bold text-fg">{t('captionWaitingJobs.title')}</h1>
        <p className="text-fg-muted mt-1">{t('captionWaitingJobs.subtitle')}</p>
      </div>
      <nav aria-label={t('captionWaitingJobs.filter')} className="mb-4 flex flex-wrap gap-2" data-testid="caption-jobs-tabs">
        {tabs.map((s) => {
          const current = (status ?? 'all') === s;
          return (
            <Link
              key={s}
              href={`/captions-settings/jobs?status=${s}`}
              aria-current={current ? 'page' : undefined}
              className={`rounded-full border px-3 py-1 text-sm ${current ? 'border-accent bg-accent text-on-accent' : 'border-border text-fg hover:bg-surface-2'}`}
              data-testid={`caption-jobs-tab-${s}`}
            >
              {t(`captionWaitingJobs.status_${s}`)}
            </Link>
          );
        })}
      </nav>
      {items === null ? (
        <ErrorAlert testId="caption-jobs-load-error">{t('captionWaitingJobs.loadFailed')}</ErrorAlert>
      ) : (
        <section className={`${cardClass} min-w-0`}>
          <CaptionJobsTable items={items} />
        </section>
      )}
    </div>
  );
}
