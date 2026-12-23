import { PriorityTabs } from '@/components/PriorityTabs';
import { CompactCount } from '@/components/ExactNumber';
import { ADMIN_CAPTION_JOB_FILTERS, AUTO_CAPTIONS_REQUESTER, KIDS_CHECK_REQUESTER, type AdminCaptionJobFilter } from '@al-ummah/shared-types';
import { getContentPermissions } from '@/lib/api/content';
import { listCaptionJobs, type CaptionJobsView } from '@/lib/api/caption-jobs';
import type { AdminContentPermission } from '@/lib/api/content-types';
import { getI18n } from '@/i18n/server';
import { DashboardLink } from '@/components/jobs-dashboard/DashboardLink';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { RelatedSettings } from '@/components/settings';
import { EmptyState, PageHeader } from '@/components/content/parts';
import { pickParams, type SearchParams } from '@/components/content/query';
import { logger } from '@/lib/logger';
import { CaptionJobsSummary, CaptionJobsTable } from '@/components/content/caption-jobs';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
import { getNames } from '@/lib/api/audit';

export const dynamic = 'force-dynamic';

/** Which tab shows a count: the ones that ask for an admin (and Active, the page's own view). */
const COUNTED: Partial<Record<AdminCaptionJobFilter, (counts: CaptionJobsView['counts']) => number>> = {
  active: (c) => (c.queued ?? 0) + (c.waiting_budget ?? 0) + (c.extracting ?? 0) + (c.transcribing ?? 0) + (c.translating ?? 0) + (c.postprocessing ?? 0),
  waiting_budget: (c) => c.waiting_budget ?? 0,
  failed: (c) => c.failed ?? 0,
};

/**
 * Captions jobs (Operations): every transcription and translation job by state, newest first, a
 * page at a time (keyset, 10 rows by default). The header shows today's caption spend against the day's share
 * of the monthly budget, when the day resets (00:00 UTC) and how many jobs wait for it. Retry
 * (failed), Cancel (active) and "Cancel duplicates" need creators:manage; admin-api audits them.
 */
export default async function CaptionJobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/operations', 'caption-jobs'))) return null;
  const raw = await searchParams;
  const params = pickParams(raw, { filter: [...ADMIN_CAPTION_JOB_FILTERS], cursor: 'text' });
  const filter = (params.filter as AdminCaptionJobFilter | undefined) ?? 'active';
  const cursor = params.cursor?.slice(0, 400);
  const pageSize = await tablePageSize('caption-jobs', raw);
  const { t, locale } = await getI18n();

  let view: CaptionJobsView | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    [view, permissions] = await Promise.all([listCaptionJobs({ filter, cursor, limit: pageSize }), getContentPermissions()]);
  } catch (e) {
    logger.error('[caption-jobs] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }
  const canManage = permissions.includes('creators:manage');
  // Who started each job: a person's or the importing admin's name (the automatic captions have none)
  const starters = view ? [...new Set(view.jobs.map((j) => j.requestedBy).filter((id) => id && id !== AUTO_CAPTIONS_REQUESTER && id !== KIDS_CHECK_REQUESTER))] : [];
  const names = await getNames({ users: starters, items: [] });

  return (
    <div>
      <PageHeader locale={locale} title={t('captionJobs.title')} subtitle={t(view?.dailyShare === null ? 'captionJobs.subtitleMonth' : 'captionJobs.subtitle')} t={t} inArea>
        <DashboardLink pipeline="captions" />
      </PageHeader>
      {view && <CaptionJobsSummary view={view} canManage={canManage} />}
      <PriorityTabs
        label={t('captionJobs.statusFilter')}
        testId="caption-jobs-filters"
        className="mb-6 border-b border-border"
        rowClassName="gap-1"
        tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        currentClassName="border-accent text-fg"
        idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
        tabs={ADMIN_CAPTION_JOB_FILTERS.map((f) => {
          const count = view ? COUNTED[f]?.(view.counts) : undefined;
          return {
            id: f,
            label: t(`captionJobs.filters.${f}`),
            href: `/operations/caption-jobs?filter=${f}`,
            current: f === filter,
            extra: count ? <CompactCount value={count} inControl className="tabular-nums" testId={`caption-jobs-count-${f}`} /> : undefined,
            extraKey: String(count ?? ''),
          };
        })}
      />
      {!view && <ErrorAlert testId="caption-jobs-error">{t('content.loadFailed')}</ErrorAlert>}
      {view && view.jobs.length === 0 && <EmptyState>{t('captionJobs.empty')}</EmptyState>}
      {view && view.jobs.length > 0 && <CaptionJobsTable jobs={view.jobs} names={names} resetsAt={view.resetsAt} canManage={canManage} />}
      {view && <TablePager table="caption-jobs" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: view.nextCursor }} pageSize={pageSize} shown={view.jobs.length} testId="caption-jobs-pager" />}
      <RelatedSettings settingId="operations-caption-jobs" className="mt-8" />
    </div>
  );
}
