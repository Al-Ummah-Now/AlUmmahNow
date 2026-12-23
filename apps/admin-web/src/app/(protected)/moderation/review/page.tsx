import { PriorityTabs } from '@/components/PriorityTabs';
import Link from '@/components/AppLink';
import { getReviewAlerts, getReviewStats, listReviewQueue, type ReviewRowView, type ReviewStatsView, type ReviewTab } from '@/lib/api/review';
import { heldByAnother, reviewName } from '@/lib/review-names';
import { ReviewHolder } from '@/components/ReviewHolder';
import { getI18n } from '@/i18n/server';
import { translateDynamic } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { AlertsToggle } from './AlertsToggle';
import { formatMoney } from '@al-ummah/shared-types';

import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { CellTime, CellValue } from '@/components/list/Cell';
import { stackTable } from '@/components/stack-table';
import { PageTabs } from '@/components/PageTabs';
import { requireTab } from '@/lib/area-access';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
export const dynamic = 'force-dynamic';

const TABS: ReviewTab[] = ['action_needed', 'checking', 'history', 'shadow'];
const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Videos in review (docs/specs/VIDEO-REVIEW.md §7): Action needed, Checking, History, Shadow. */
export default async function VideoReviewQueuePage({ searchParams }: PageProps) {
  if (!(await requireTab('/moderation/review', 'videos'))) return null;
  const raw = await searchParams;
  const { t, locale } = await getI18n();
  const tab: ReviewTab = TABS.includes(raw.tab as ReviewTab) ? (raw.tab as ReviewTab) : 'action_needed';
  const cursor = typeof raw.cursor === 'string' ? raw.cursor : undefined;
  const pageSize = await tablePageSize('review', raw);

  let items: ReviewRowView[] = [];
  let nextCursor: string | null = null;
  let stats: ReviewStatsView | null = null;
  let alerts = false;
  let failed = false;
  try {
    const [queue, s, a] = await Promise.all([listReviewQueue(tab, cursor, pageSize), getReviewStats(), getReviewAlerts()]);
    items = queue.items;
    nextCursor = queue.nextCursor;
    stats = s;
    alerts = a.alerts;
  } catch (e) {
    failed = true;
    logger.error('[review] Failed to load the queue', { tab, error: e instanceof Error ? e.message : String(e) });
  }
  const waiting = stats ? (stats.open.in_review ?? 0) + (stats.open.appealed ?? 0) : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-fg">{t('review.title')}</h1>
          <p className="text-fg-muted mt-1 max-w-prose">{t('review.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <AlertsToggle initial={alerts} />
          <Link href="/moderation/review/settings" className={linkClass}>{t('review.settingsLink')}</Link>
        </div>
      </div>

      <PageTabs area="/moderation/review" label="subPages.review.label" testId="review-area-tabs" />

      {stats && (
        <p className="text-sm text-fg-muted flex flex-wrap gap-x-4 gap-y-1" data-testid="review-stats">
          <span>{t('review.statsOpen', { count: waiting })}</span>
          {stats.queueMinutes !== null && <span>{t('review.statsQueue', { minutes: stats.queueMinutes })}</span>}
          <span>{t('review.statsCost', { usd: formatMoney(locale, stats.todayCostUsd) })}</span>
          {stats.shadow14d.checked > 0 && <span>{t('review.statsShadow', { checked: stats.shadow14d.checked, held: stats.shadow14d.wouldHold, nsfw: stats.shadow14d.nsfw })}</span>}
        </p>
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
        tabs={TABS.map((id) => ({ id, label: t(`review.tabs.${id}`), href: `/moderation/review?tab=${id}`, current: id === tab }))}
      />

      {failed && <ErrorAlert testId="review-error">{t('review.failed')}</ErrorAlert>}

      <HelpCard help="moderation.review-queue" className={`relative ${cardClass} p-0 overflow-x-auto`}>
        {items.length === 0 ? (
          <p className="p-6 text-fg-muted" data-testid="review-empty">{t('review.empty')}</p>
        ) : (
          <table {...stackTable.table} className={`${stackTable.className} w-full text-sm`} data-testid="review-table">
            <thead {...stackTable.rowgroup}>
              <tr {...stackTable.row} className="border-b border-border">
                <th {...stackTable.columnheader} scope="col" className={thClass}>{t('review.columns.video')}</th>
                <th {...stackTable.columnheader} scope="col" className={thClass}>{t('review.columns.why')}</th>
                <th {...stackTable.columnheader} scope="col" className={thClass}>{t('review.columns.status')}</th>
                <th {...stackTable.columnheader} scope="col" className={thClass}>{t('review.columns.since')}</th>
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {items.map((row) => {
                const title = reviewName(row, 'title', locale);
                const channel = reviewName(row, 'channel_name', locale);
                const held = heldByAnother(row, locale);
                return (
                <tr key={row.id} {...stackTable.row} className="border-b border-border last:border-0" data-testid="review-row" data-escalated={row.escalate ? '1' : '0'}>
                  <td role="cell" className="px-4 py-3">
                    <div className="flex flex-col items-start gap-0.5 md:max-w-md xl:max-w-2xl">
                      <CellValue value={title ?? row.subject_id} kind={title ? 'text' : 'id'} href={`/moderation/review/${encodeURIComponent(row.id)}`} testId="review-row-title" />
                      {channel && channel !== title && <CellValue value={channel} className="text-xs text-fg-muted" testId="review-row-channel" />}
                      {row.assigned_to_me && row.claim_expires_at && <p className="text-xs font-medium text-fg" data-testid="review-row-mine">{t('review.heldByMeShort')}</p>}
                      {held && <p className="text-xs text-fg-muted" data-testid="review-row-held"><ReviewHolder t={t} name={held.name} until={held.until} /></p>}
                      <span className="inline-flex flex-wrap gap-1">
                        {row.escalate ? <Tip help="moderation.review-escalated" className="rounded bg-danger-bg px-1 text-xs text-danger-fg">{t('review.escalated')}</Tip> : null}
                        {row.appeal_of ? <Tip help="moderation.review-appeal" className="rounded bg-surface-2 px-1 text-xs text-fg">{t('review.appeal')}</Tip> : null}
                        {row.nsfw ? <Tip help="moderation.review-nsfw" className="rounded bg-danger-bg px-1 text-xs text-danger-fg">{t('review.nsfw')}</Tip> : null}
                        {row.partial ? <Tip help="moderation.review-partial" className="rounded bg-surface-2 px-1 text-xs text-fg">{t('review.partial')}</Tip> : null}
                      </span>
                    </div>
                  </td>
                  <td {...stackTable.cell(t('review.columns.why'))} className="px-4 py-3 text-fg"><CellValue value={row.hold_cause ? translateDynamic(t, 'review.holdCause', row.hold_cause) : (row.top_category ?? '—')} /></td>
                  <td {...stackTable.cell(t('review.columns.status'))} className="px-4 py-3 text-fg"><CellValue value={translateDynamic(t, 'review.status', row.status)} /></td>
                  <td {...stackTable.cell(t('review.columns.since'))} className="px-4 py-3 text-fg-muted whitespace-nowrap"><CellTime value={row.decided_at ?? row.sla_due_at ?? row.created_at} /></td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </HelpCard>
      {!failed && <TablePager table="review" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor }} pageSize={pageSize} shown={items.length} testId="review-pager" />}
    </div>
  );
}
