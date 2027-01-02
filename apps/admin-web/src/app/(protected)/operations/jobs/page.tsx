import { shownViews } from '@/lib/list/shown-views';
import { PriorityTabs } from '@/components/PriorityTabs';
import { formatNumber } from '@/i18n/translate';
import { ADMIN_JOB_KINDS, ADMIN_JOB_STATUSES, isSuperAdminOnlyJob } from '@al-ummah/shared-types';
import { getContentPermissions, getJobCounts, getJobsWatchdog, listJobsPage } from '@/lib/api/content';
import type { AdminContentPermission, AdminJob, JobCounts, WatchdogRun } from '@/lib/api/content-types';
import { jobsDashboardOn } from '@/lib/jobs/switch';
import { JobsDashboard } from '@/components/jobs-dashboard/JobsDashboard';
import { JobsWatchdog } from '@/components/content/JobsWatchdog';
import { getAdminSession } from '@/lib/auth';
import { isSuperAdmin } from '@/lib/roles';
import { PageTexts } from '@/i18n/PageTexts';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { EmptyState, PageHeader } from '@/components/content/parts';
import { JobsTable } from '@/components/content/jobs';
import { jobTargetLabel } from '@/components/content/job-helpers';
import { pickParams, type SearchParams } from '@/components/content/query';
import { logger } from '@/lib/logger';
import { LiveRefresh } from '@/components/LiveRefresh';
import Link from '@/components/AppLink';
import { linkClass } from '@/components/ui';
import { FilterForm } from '@/components/content/FilterForm';
import { RetryAllFailed } from '@/components/content/RetryAllFailed';
import { JOB_KIND_LABEL } from '@/lib/admin-jobs';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';

export const dynamic = 'force-dynamic';

const FILTERS = [
  { status: 'failed', label: 'jobs.filterFailed' },
  { status: 'retrying', label: 'jobs.statuses.retrying' },
  { status: 'queued', label: 'jobs.statuses.queued' },
  { status: 'running', label: 'jobs.statuses.running' },
  { status: 'succeeded', label: 'jobs.filterDone' },
  { status: 'cancelled', label: 'jobs.statuses.cancelled' },
  { status: undefined, label: 'jobs.filterAll' },
] as const;

/** The stalled-job check acts on jobs of every kind: super admins only. undefined: not shown; null: could not load */
async function stalledJobCheck(): Promise<{ superAdmin: boolean; watchdog: { last: WatchdogRun | null } | null | undefined }> {
  const superAdmin = isSuperAdmin((await getAdminSession())?.user.role);
  let watchdog: { last: WatchdogRun | null } | null | undefined;
  if (superAdmin) {
    watchdog = await getJobsWatchdog().catch((e: unknown) => {
      logger.error('[jobs] Stalled-job check failed to load', { error: e instanceof Error ? e.message : String(e) });
      return null;
    });
  }
  return { superAdmin, watchdog };
}

async function LiveJobs({ query }: { query: SearchParams }) {
  const [{ t }, { superAdmin, watchdog }, pageSize] = await Promise.all([getI18n(), stalledJobCheck(), tablePageSize('jobs.live', query)]);
  return (
    <PageTexts of="jobsDash">
      <JobsDashboard superAdmin={superAdmin} pageSize={pageSize}>
        {watchdog === null && <ErrorAlert testId="jobs-watchdog-error">{t('jobs.watchdogLoadFailed')}</ErrorAlert>}
        {watchdog && <JobsWatchdog initial={watchdog.last} />}
      </JobsDashboard>
    </PageTexts>
  );
}

/**
 * Operations › Jobs. With the `jobsDashboard` switch on: every background job of the platform, live
 * (components/jobs-dashboard, docs/admin/JOBS-DASHBOARD.md), for admins who may read operations. Otherwise the
 * admin jobs alone:
 *
 * Admin jobs: heavy actions (deletes, suspend and ban cascades, transfers,
 * moves) run from a queue with retries. Failed ones are listed first so an
 * admin can retry them; they also show on the Errors page and on the item.
 * Each job shows attempts n/max, its next try, its last error in plain words
 * and its log; Cancel stops one that has not finished (TA-8).
 *
 * Filters (in the URL, kept across the status tabs): a job kind, and one item (`targetKind` + `targetId`, from an
 * item's jobs). The Failed view's "Retry all failed" retries every failed job they match, on every page.
 */
export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const access = await requireTab('/operations', 'jobs');
  if (!access) return null;
  const raw = await searchParams;
  if (access.ops && (await jobsDashboardOn())) return <LiveJobs query={raw} />;
  const params = pickParams(raw, { status: [...ADMIN_JOB_STATUSES, 'all'], kind: [...ADMIN_JOB_KINDS], targetKind: ['channel', 'video', 'user'], targetId: 'text', cursor: 'text' });
  const cursor = params.cursor?.slice(0, 200);
  const pageSize = await tablePageSize('jobs', raw);
  // Failed first: that is what needs an admin
  const status = params.status === 'all' ? undefined : (params.status ?? 'failed');
  const { t, locale } = await getI18n();
  // One item's jobs: both halves or neither
  const target = params.targetKind && params.targetId ? { targetKind: params.targetKind as AdminJob['targetKind'], targetId: params.targetId.slice(0, 200) } : null;
  const filter = { ...(params.kind ? { kind: params.kind } : {}), ...(target ?? {}) };
  const { label: targetLabel, id: targetId } = target ? jobTargetLabel({ ...(params.kind ? { kind: params.kind as AdminJob['kind'] } : {}), ...target }) : { label: 'jobs.targets.site' as const, id: null };
  /** A status tab's link, with the page's filters */
  const tabHref = (s: string) => `/operations/jobs?${new URLSearchParams({ status: s, ...filter }).toString()}`;

  let jobs: AdminJob[] | null = null;
  let nextCursor: string | null = null;
  let counts: JobCounts | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    let page: Awaited<ReturnType<typeof listJobsPage>>;
    [page, counts, permissions] = await Promise.all([listJobsPage({ status, ...filter, cursor, limit: pageSize }), getJobCounts(), getContentPermissions()]);
    jobs = page.items;
    nextCursor = page.nextCursor;
  } catch (e) {
    logger.error('[jobs] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }
  const { watchdog } = await stalledJobCheck();

  return (
    <div>
      <LiveRefresh topics={['jobs']} />
      <PageHeader locale={locale} title={t('jobs.title')} subtitle={t('jobs.subtitle')} t={t} inArea />
      <PriorityTabs
        label={t('jobs.statusFilter')}
        testId="jobs-filters"
        className="mb-6 border-b border-border"
        rowClassName="gap-1"
        tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        currentClassName="border-accent text-fg"
        idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
        tabs={shownViews(
          // Failed comes first: it is the page's own view, kept at 0 (its count is the page's message)
          FILTERS.map((f) => ({ ...f, count: f.status === 'retrying' ? counts?.retrying : undefined, shownCount: f.status === 'failed' ? counts?.failed : f.status === 'retrying' ? counts?.retrying : undefined })),
          (f) => f.status === status,
        ).map((f) => ({
          id: f.status ?? 'all',
          label: t(f.label),
          href: tabHref(f.status ?? 'all'),
          current: f.status === status,
          extra: f.shownCount ? <span className="tabular-nums" data-testid={`jobs-count-${f.status}`}>{formatNumber(f.shownCount, locale)}</span> : undefined,
          extraKey: String(f.shownCount ?? ''),
        }))}
      />
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between" data-testid="jobs-toolbar">
        <FilterForm
          action="/operations/jobs"
          label={t('jobs.filtersLabel')}
          testId="jobs-kind-filter"
          className=""
          values={params.kind ? { kind: params.kind } : {}}
          hidden={{ status: params.status ?? 'failed', ...(target ?? {}) }}
          fields={[
            {
              kind: 'select',
              name: 'kind',
              label: t('jobs.kindFilter'),
              allLabel: t('jobs.allKinds'),
              // The kinds the reader can see (the takedown jobs only for a super admin: admin-api leaves them out of the list)
              options: ADMIN_JOB_KINDS.filter((k) => !isSuperAdminOnlyJob(k) || params.kind === k)
                .map((k) => ({ value: k, label: t(JOB_KIND_LABEL[k]) }))
                .sort((a, b) => a.label.localeCompare(b.label, locale)),
            },
          ]}
        />
        {/* Not over the bulk retries themselves: a failed one is retried on its own row */}
        {status === 'failed' && jobs && params.kind !== 'jobs.retry-failed' && <RetryAllFailed filter={filter} failedShown={jobs.length} />}
      </div>
      {target && (
        <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted" data-testid="jobs-target-filter">
          <span>
            {targetId === null ? (
              t('jobs.siteOnly', { target: t(targetLabel) })
            ) : (
              <>
                {t('jobs.targetOnly', { target: t(targetLabel) })}{' '}
                <span className="font-mono" dir="ltr">{targetId.length > 24 ? `${targetId.slice(0, 24)}…` : targetId}</span>
              </>
            )}
          </span>
          <Link href={`/operations/jobs?${new URLSearchParams({ status: params.status ?? 'failed', ...(params.kind ? { kind: params.kind } : {}) }).toString()}`} className={linkClass} data-testid="jobs-target-clear">
            {t('jobs.allTargets')}
          </Link>
        </p>
      )}
      {!jobs && <ErrorAlert testId="jobs-error">{t('content.loadFailed')}</ErrorAlert>}
      {jobs && jobs.length === 0 && <EmptyState>{status === 'failed' ? t('jobs.emptyFailed') : t('jobs.empty')}</EmptyState>}
      {jobs && jobs.length > 0 && <JobsTable jobs={jobs} permissions={permissions} />}
      {jobs && <TablePager table="jobs" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor }} pageSize={pageSize} shown={jobs.length} testId="jobs-pager" />}
      {watchdog === null && <ErrorAlert testId="jobs-watchdog-error">{t('jobs.watchdogLoadFailed')}</ErrorAlert>}
      {watchdog && <JobsWatchdog initial={watchdog.last} />}
    </div>
  );
}
