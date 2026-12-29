import Link from '@/components/AppLink';
import { notFound } from 'next/navigation';
import { ORIGINAL_DATE_LISTS, type OriginalDateList, type OriginalDatesView } from '@al-ummah/shared-types';
import { getAdminSession } from '@/lib/auth';
import { canManageImports } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { BackLink, StatGrid } from '@/components/content/parts';
import { hrefWith, pickParams, type SearchParams } from '@/components/content/query';
import { HelpCard } from '@/components/help/HelpCard';
import { JobRetry, RefreshWhileActive } from '@/components/AdminJobActions';
import { JobErrorText } from '@/components/content/job-parts';
import { LocalTime } from '@/components/LocalTime';
import { PriorityTabs } from '@/components/PriorityTabs';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { shownViews } from '@/lib/list/shown-views';
import { isJobActive } from '@/lib/admin-jobs';
import { getOriginalDates } from '@/lib/api/imports';
import { tablePageSize } from '@/lib/list/page-size-server';
import { TablePager } from '@/components/list/TablePager';
import { AdminApiError } from '@/lib/api/errors';
import { logger } from '@/lib/logger';
import { BatchName } from '../BatchName';
import { OriginalDatesActions } from './OriginalDatesActions';
import { originalDatesLists, originalDatesStatus } from './model';

export const dynamic = 'force-dynamic';

const ID = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * "Use original dates" (wiki TOOLS-ADMIN): for all imports of a channel, or one batch (`?batch=`), a check
 * of which videos would get the date they were first published, then the change, which can be undone.
 */
export default async function OriginalDatesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const raw = await searchParams;
  const query = pickParams(raw, { channel: 'text', batch: 'text', list: ORIGINAL_DATE_LISTS, page: 'page' });
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  if (!canManageImports(session?.user.role)) return <ErrorAlert testId="imports-no-access">{t('content.errors.forbidden')}</ErrorAlert>;
  const channelId = query.channel && ID.test(query.channel) ? query.channel : null;
  const batchId = query.batch && ID.test(query.batch) ? query.batch : null;
  if (!channelId || (query.batch && !batchId)) notFound();

  const page = Number(query.page ?? 1);
  const pageSize = await tablePageSize('imports.original-dates', raw);
  const offset = (page - 1) * pageSize;
  let view: OriginalDatesView | null = null;
  let list = query.list as OriginalDateList | undefined;
  try {
    view = await getOriginalDates(channelId, batchId, list, { offset, limit: pageSize });
    // The first list with videos in it
    if (view.run && !list) {
      list = originalDatesLists(view.run).find((l) => l.count > 0)?.list;
      if (list) view = await getOriginalDates(channelId, batchId, list, { offset, limit: pageSize });
    }
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    logger.error('[imports] Failed to load the original dates', { channelId, batchId, error: e instanceof Error ? e.message : String(e) });
  }

  const back = batchId ? `/imports/${encodeURIComponent(batchId)}` : `/imports?channel=${encodeURIComponent(channelId)}`;
  const base = hrefWith('/imports/original-dates', { channel: channelId, batch: batchId ?? undefined });
  const run = view?.run ?? null;
  const active = !!run && isJobActive(run.job.status);
  const status = run && originalDatesStatus(run);
  const n = (value: number) => formatNumber(value, locale);
  const tabs = run && !(active && run.phase === 'check') ? shownViews(originalDatesLists(run), (l) => l.list === list) : [];
  const items = view?.list?.items ?? [];

  return (
    <div className="space-y-6">
      <RefreshWhileActive active={active} />
      <div>
        <BackLink href={back} label={t(batchId ? 'imports.originalDates.backBatch' : 'imports.originalDates.backChannel')} testId="original-dates-back" />
        <h1 className="text-3xl font-bold text-fg">{t('imports.originalDates.title')}</h1>
        {view && <p className="text-fg mt-1 break-words" data-testid="original-dates-scope">
          {fillNodes(t(batchId ? 'imports.originalDates.scopeBatch' : 'imports.originalDates.scopeChannel'), {
            channel: <bdi>{view.channelName ?? t('imports.channelGone')}</bdi>,
            batch: view.batch ? <BatchName name={view.batch.name} createdAt={view.batch.createdAt} /> : '',
          })}
        </p>}
        <p className="text-fg-muted mt-2 max-w-prose">{t('imports.originalDates.intro')}</p>
      </div>
      {!view && <ErrorAlert testId="original-dates-error">{t('imports.originalDates.loadFailed')}</ErrorAlert>}
      {view && (
        <HelpCard as="section" help="imports.original-dates" className={`${cardClass} space-y-4`} data-testid="original-dates-run" data-phase={run?.phase ?? 'none'} data-status={run?.job.status ?? 'none'}>
          {run && status ? (
            <>
              <div>
                <h2 className="text-lg font-semibold text-fg [text-wrap:balance]" aria-live="polite" data-testid="original-dates-status">{t(status.key, { count: status.count })}</h2>
                <p className="text-sm text-fg-muted mt-1">
                  {fillNodes(t('imports.originalDates.startedBy'), { date: <LocalTime value={run.job.createdAt} withTime />, actor: <UserName id={run.job.actorId} showEmail={false} /> })}
                </p>
              </div>
              {run.job.lastError && <JobErrorText error={run.job.lastError} />}
              {run.job.status === 'failed' && <JobRetry id={run.job.id} />}
              {!(active && run.phase === 'check') && (
                <StatGrid
                  stats={[
                    ...(run.phase === 'check'
                      ? [{ label: t('imports.originalDates.stats.change'), value: n(run.counts.change), testId: 'original-dates-change' }]
                      : [{ label: t(run.phase === 'apply' ? 'imports.originalDates.stats.changed' : 'imports.originalDates.stats.restored'), value: n(run.phase === 'apply' ? run.changed : run.restored), testId: 'original-dates-done' }]),
                    { label: t('imports.originalDates.stats.right'), value: n(run.counts.right), testId: 'original-dates-right' },
                    { label: t('imports.originalDates.stats.chosen'), value: n(run.counts.chosen), testId: 'original-dates-chosen' },
                    { label: t('imports.originalDates.stats.unknown'), value: n(run.counts.unknown), testId: 'original-dates-unknown' },
                    ...(run.counts.gone ? [{ label: t('imports.originalDates.stats.gone'), value: n(run.counts.gone), testId: 'original-dates-gone' }] : []),
                  ]}
                />
              )}
            </>
          ) : (
            <p className="text-fg" data-testid="original-dates-none">{t('imports.originalDates.notChecked')}</p>
          )}
          <OriginalDatesActions key={run?.job.id ?? 'none'} channelId={channelId} batchId={batchId} run={run} />
        </HelpCard>
      )}
      {tabs.length > 0 && list && (
        <section aria-label={t('imports.originalDates.videos')}>
          <PriorityTabs
            label={t('imports.originalDates.videos')}
            testId="original-dates-lists"
            className="mb-3 border-b border-border"
            rowClassName="gap-1"
            tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            currentClassName="border-accent text-fg"
            idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
            tabTestIdPrefix="original-dates-list-"
            tabs={tabs.map((l) => ({
              id: l.list,
              label: t(`imports.originalDates.lists.${l.list}` as MessageKey),
              href: `${base}&list=${l.list}`,
              current: l.list === list,
              extra: <span className="tabular-nums">{n(l.count)}</span>,
              extraKey: String(l.count),
            }))}
          />
          <p className="text-sm text-fg-muted mb-3 max-w-prose">{t(`imports.originalDates.listNotes.${list}` as MessageKey)}</p>
          <ul className="divide-y divide-border rounded-lg border border-border bg-surface" data-testid="original-dates-items">
            {items.map((item) => (
              <li key={item.videoId} className="grid gap-1 px-4 py-3 text-sm md:grid-cols-[minmax(0,1fr)_auto] md:gap-6" data-video-id={item.videoId}>
                <div className="min-w-0">
                  <Link href={`/videos/${encodeURIComponent(item.videoId)}`} className={`${linkClass} font-medium break-words`}>
                    <bdi>{item.title || item.fileName || item.videoId}</bdi>
                  </Link>
                  {item.fileName && item.title && <p className="text-xs text-fg-muted [overflow-wrap:anywhere]"><bdi>{item.fileName}</bdi></p>}
                </div>
                <dl className="flex flex-wrap gap-x-6 gap-y-1 text-fg md:justify-end">
                  {item.from && (
                    <div className="flex gap-1.5">
                      <dt className="text-fg-muted">{t('imports.originalDates.dateBefore')}</dt>
                      <dd><LocalTime value={item.from} utc /></dd>
                    </div>
                  )}
                  {item.date && (
                    <div className="flex gap-1.5">
                      <dt className="text-fg-muted">{t('imports.originalDates.dateOriginal')}</dt>
                      <dd><LocalTime value={item.date} utc /></dd>
                    </div>
                  )}
                </dl>
              </li>
            ))}
          </ul>
          <TablePager table="imports.original-dates" position={{ kind: 'page', page, total: view?.list?.total ?? 0 }} pageSize={pageSize} shown={items.length} testId="original-dates-pages" />
        </section>
      )}
    </div>
  );
}
