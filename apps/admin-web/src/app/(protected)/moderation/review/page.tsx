import Link from '@/components/AppLink';
import { PriorityTabs } from '@/components/PriorityTabs';
import { getReviewAlerts, getReviewStats, listReviewQueue, type ReviewRowView, type ReviewStatsView } from '@/lib/api/review';
import { heldByAnother, reviewName } from '@/lib/review-names';
import { ReviewHolder } from '@/components/ReviewHolder';
import { getI18n } from '@/i18n/server';
import { formatDuration, translateDynamic } from '@/i18n/translate';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { AlertsToggle } from './AlertsToggle';
import { CheckAgain } from './CheckAgain';
import { ReviewState } from './ReviewState';
import { getAdminSession } from '@/lib/auth';
import { canManageReviewSettings, hasAdminAccess } from '@/lib/roles';
import { findingCategoryLabel } from '@/lib/review-labels';
import { sortHref } from '@/lib/list/sort';
import { hrefWith } from '@/components/content/query';
import { SortHeader, type SortColumn } from '@/components/list/SortHeader';
import { SortMenu } from '@/components/list/SortMenu';
import { REVIEW_QUEUE_TABS, defaultReviewSort, reviewSortsOf, type ReviewQueueSort, type ReviewQueueTab } from '@al-ummah/shared-types';

import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { CellTime, CellValue } from '@/components/list/Cell';
import { stackTable } from '@/components/stack-table';
import { PageTabs } from '@/components/PageTabs';
import { requireTab } from '@/lib/area-access';
import { AllBox, BulkAnswers, RowAnswers, RowBox } from '@/components/moderation/BulkAnswers';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
export const dynamic = 'force-dynamic';

const PATH = '/moderation/review';
/** What a tab's date is: when the video came in, was checked or was decided. */
const DATE = { action_needed: 'came', checking: 'came', passed: 'checked', history: 'decided', shadow: 'came' } as const;
/** "Waiting since" goes by the date; "Waited" by how long it was. */
const WAIT_COLUMN: Partial<Record<ReviewQueueTab, SortColumn>> = {
  action_needed: { asc: 'longest_wait', desc: 'shortest_wait', first: 'asc' },
  history: { asc: 'shortest_wait', desc: 'longest_wait', first: 'desc' },
};

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Videos in review (docs/specs/VIDEO-REVIEW.md §7): what needs a person, is being checked, passed by itself, was decided, or was only recorded. */
export default async function VideoReviewQueuePage({ searchParams }: PageProps) {
  if (!(await requireTab('/moderation/review', 'videos'))) return null;
  const raw = await searchParams;
  const { t, locale } = await getI18n();
  const tab: ReviewQueueTab = REVIEW_QUEUE_TABS.includes(raw.tab as ReviewQueueTab) ? (raw.tab as ReviewQueueTab) : 'action_needed';
  const standard = defaultReviewSort(tab);
  // What passed has no reason to sort by
  const why = tab !== 'passed';
  const sorts = reviewSortsOf(tab).filter((s) => why || !s.startsWith('reason_'));
  const sort: ReviewQueueSort = sorts.includes(raw.sort as ReviewQueueSort) ? (raw.sort as ReviewQueueSort) : standard;
  const cursor = typeof raw.cursor === 'string' ? raw.cursor : undefined;
  const pageSize = await tablePageSize('review', raw);
  // The few passed videos a person is asked to look at as well
  const sample = tab === 'passed' && raw.sample === '1';

  let items: ReviewRowView[] = [];
  let nextCursor: string | null = null;
  let stats: ReviewStatsView | null = null;
  let alerts = false;
  let failed = false;
  try {
    const [queue, s, a] = await Promise.all([listReviewQueue(tab, sort, cursor, pageSize, sample), getReviewStats(), getReviewAlerts()]);
    items = queue.items;
    nextCursor = queue.nextCursor;
    stats = s;
    alerts = a.alerts;
  } catch (e) {
    failed = true;
    logger.error('[review] Failed to load the queue', { tab, error: e instanceof Error ? e.message : String(e) });
  }
  // Review-only roles have no AI moderation page to go to
  const role = (await getAdminSession().catch(() => null))?.user.role;
  const opensAi = hasAdminAccess(role);
  const query = { tab: tab === 'action_needed' ? undefined : tab, sample: sample ? '1' : undefined, sort: sort === standard ? undefined : sort, pageSize: typeof raw.pageSize === 'string' ? String(pageSize) : undefined };
  const here = hrefWith('', query).slice(1);
  const orderName = (s: string) => translateDynamic(t, 'review.sorts', s);
  const head = { current: sort, hrefFor: (s: string) => sortHref(PATH, here, s, standard), orderName, t };
  const waitColumn = WAIT_COLUMN[tab];
  const waitLabel = t(tab === 'history' ? 'review.columns.waited' : 'review.columns.since');
  const dateLabel = t(`review.columns.${DATE[tab]}`);
  const dateOf = (row: ReviewRowView) => (tab === 'passed' ? row.checked_at : tab === 'history' ? row.decided_at : row.created_at);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-fg">{t('review.title')}</h1>
          <p className="text-fg-muted mt-1 max-w-prose">{t('review.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <AlertsToggle initial={alerts} />
        </div>
      </div>

      <PageTabs area="/moderation/review" label="subPages.review.label" testId="review-area-tabs" />

      {stats && <ReviewState stats={stats} opensAi={opensAi} t={t} locale={locale} />}

      {canManageReviewSettings(role) && (
        <div className="flex flex-wrap items-start gap-3">
          <CheckAgain />
          <CheckAgain older />
        </div>
      )}

      <PriorityTabs
        label={t('review.title')}
        testId="review-tabs"
        className="border-b border-border"
        rowClassName="gap-1"
        tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        currentClassName="border-accent text-fg"
        idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
        tabTestIdPrefix="review-tab-"
        tabs={REVIEW_QUEUE_TABS.map((id) => ({ id, label: t(`review.tabs.${id}`), href: hrefWith(PATH, query, { tab: id, sort: undefined, sample: undefined }), current: id === tab }))}
      />

      {tab === 'passed' && (
        <div className="space-y-2">
          <nav aria-label={t('review.sample.label')} className="flex flex-wrap gap-2" data-testid="review-sample">
            {([false, true] as const).map((only) => (
              <Link key={String(only)} href={hrefWith(PATH, query, { sample: only ? '1' : undefined })} aria-current={only === sample ? 'page' : undefined} className={`inline-flex min-h-11 items-center rounded-full border px-4 py-1 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${only === sample ? 'border-accent bg-accent text-on-accent' : 'border-border bg-surface text-fg hover:bg-surface-hover'}`} data-testid={only ? 'review-sample-only' : 'review-sample-all'}>
                {t(only ? 'review.sample.only' : 'review.sample.all')}
              </Link>
            ))}
          </nav>
          {sample && <p className="max-w-prose text-sm text-fg-muted">{t('review.sample.hint')}</p>}
        </div>
      )}

      {failed && <ErrorAlert testId="review-error">{t('review.failed')}</ErrorAlert>}

      {items.length > 0 && <SortMenu value={sort} standard={standard} options={sorts.map((value) => ({ value, label: orderName(value) }))} />}

      <BulkAnswers key={tab} kind="review" ids={items.map((row) => row.id)}>
      <HelpCard help="moderation.review-queue" className={`relative ${cardClass} p-0 overflow-x-auto`}>
        {items.length === 0 ? (
          <div className="p-6 text-fg-muted" data-testid="review-empty">
            <p className="text-fg">{t(sample ? 'review.sample.empty' : `review.emptyTab.${tab}`)}</p>
            {stats?.mode === 'off' && tab !== 'history' && <p className="mt-1">{t('review.emptyOff')}</p>}
          </div>
        ) : (
          <table {...stackTable.table} className={`${stackTable.className} w-full text-sm`} data-testid="review-table">
            <thead {...stackTable.rowgroup}>
              <tr {...stackTable.row} className="border-b border-border">
                <th {...stackTable.columnheader} scope="col" className="w-10 px-3 py-3 text-start"><AllBox /></th>
                <th {...stackTable.columnheader} scope="col" className="px-3 py-3 text-start text-sm font-medium text-fg-muted">{t('review.columns.video')}</th>
                {why && <SortHeader {...head} label={t('review.columns.why')} column={{ asc: 'reason_asc', desc: 'reason_desc', first: 'asc' }} testId="review-sort-why" />}
                <SortHeader {...head} label={t('review.columns.status')} column={{ asc: 'status_asc', desc: 'status_desc', first: 'asc' }} testId="review-sort-status" />
                {waitColumn && <SortHeader {...head} label={waitLabel} column={waitColumn} testId="review-sort-wait" />}
                <SortHeader {...head} label={dateLabel} column={{ asc: 'oldest', desc: 'newest', first: 'desc' }} testId="review-sort-date" />
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {items.map((row) => {
                const title = reviewName(row, 'title', locale);
                const channel = reviewName(row, 'channel_name', locale);
                const held = heldByAnother(row, locale);
                return (
                <tr key={row.id} {...stackTable.row} className="relative border-b border-border last:border-0 has-[[data-row-box]:checked]:bg-surface-hover max-md:ps-10" data-row-id={row.id} data-testid="review-row" data-escalated={row.escalate ? '1' : '0'}>
                  <td role="cell" className="px-3 py-3 align-top max-md:absolute max-md:start-0 max-md:top-2"><RowBox id={row.id} label={title ?? row.subject_id} /></td>
                  <td role="cell" className="px-3 py-3">
                    <div className="flex flex-col items-start gap-0.5 md:max-w-md xl:max-w-2xl">
                      <CellValue value={title ?? row.subject_id} kind={title ? 'text' : 'id'} href={`/moderation/review/${encodeURIComponent(row.id)}`} testId="review-row-title" primary />
                      {channel && channel !== title && <CellValue value={channel} className="text-xs text-fg-muted" testId="review-row-channel" />}
                      <RowAnswers id={row.id} />
                      {row.assigned_to_me && row.claim_expires_at && <p className="text-xs font-medium text-fg" data-testid="review-row-mine">{t('review.heldByMeShort')}</p>}
                      {held && <p className="text-xs text-fg-muted" data-testid="review-row-held"><ReviewHolder t={t} name={held.name} until={held.until} /></p>}
                      <span className="inline-flex flex-wrap gap-1">
                        {row.escalate ? <Tip help="moderation.review-escalated" className="rounded bg-danger-bg px-1 text-xs text-danger-fg">{t('review.escalated')}</Tip> : null}
                        {row.appeal_of ? <Tip help="moderation.review-appeal" className="rounded bg-chip-dismissed-bg px-1 text-xs text-chip-dismissed-fg">{t('review.appeal')}</Tip> : null}
                        {row.nsfw ? <Tip help="moderation.review-nsfw" className="rounded bg-danger-bg px-1 text-xs text-danger-fg">{t('review.nsfw')}</Tip> : null}
                        {row.partial ? <Tip help="moderation.review-partial" className="rounded bg-chip-dismissed-bg px-1 text-xs text-chip-dismissed-fg">{t('review.partial')}</Tip> : null}
                      </span>
                    </div>
                  </td>
                  {why && <td {...stackTable.cell(t('review.columns.why'))} className="px-3 py-3 text-fg" data-testid="review-row-why">
                    {row.hold_cause ? translateDynamic(t, 'review.holdCause', row.hold_cause) : row.top_category ? null : '—'}
                    {row.top_category && <span className={row.hold_cause ? 'text-fg-muted md:block' : ''}>{row.hold_cause ? <span className="md:hidden">{t('common.sep')}</span> : null}{findingCategoryLabel(t, row.top_category)}</span>}
                  </td>}
                  <td {...stackTable.cell(t('review.columns.status'))} className="px-3 py-3 text-fg" data-testid="review-row-status">
                    {tab === 'passed' ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        {t('review.passedStatus')}
                        <Tip help="moderation.review-automatic" className="rounded bg-chip-dismissed-bg px-1.5 py-0.5 text-xs text-chip-dismissed-fg" data-testid="review-row-automatic">{t('review.automatic')}</Tip>
                      </span>
                    ) : translateDynamic(t, 'review.status', row.status)}
                  </td>
                  {tab === 'action_needed' && <td {...stackTable.cell(t('review.columns.since'))} className="px-3 py-3 text-fg-muted"><CellTime value={row.sla_due_at ?? row.created_at} /></td>}
                  {tab === 'history' && <td {...stackTable.cell(waitLabel)} className="px-3 py-3 text-fg-muted">{row.sla_due_at && row.decided_at ? formatDuration((Date.parse(row.decided_at) - Date.parse(row.sla_due_at)) / 1000, locale) : '—'}</td>}
                  <td {...stackTable.cell(dateLabel)} className="px-3 py-3 text-fg-muted" data-testid="review-row-date"><CellTime value={dateOf(row)} /></td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </HelpCard>
      </BulkAnswers>
      {!failed && <TablePager table="review" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor }} pageSize={pageSize} shown={items.length} testId="review-pager" />}
    </div>
  );
}
