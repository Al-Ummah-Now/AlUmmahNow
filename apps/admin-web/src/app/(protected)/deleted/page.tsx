import { PriorityTabs } from '@/components/PriorityTabs';
import Link from '@/components/AppLink';
import { ADMIN_DELETION_KINDS, TRASH_KINDS, deletionDaysLeft } from '@al-ummah/shared-types';
import { trashHref } from '@/lib/trash';
import { getContentPermissions, listDeletions } from '@/lib/api/content';
import type { AdminContentPermission, AdminDeletion, AdminDeletionKind, AdminDeletionPage } from '@/lib/api/content-types';
import { type MessageKey } from '@/i18n/translate';
import { ErrorAlert, linkClass } from '@/components/ui';
import { Chip, EmptyState, PageHeader, tableWrapClass, tdClass, thClass, wideOnly } from '@/components/content/parts';
import { hrefWith, pickParams, type SearchParams } from '@/components/content/query';
import { TablePager } from '@/components/list/TablePager';
import { CellRich, CellTime, CellValue } from '@/components/list/Cell';
import { stackTable } from '@/components/stack-table';
import { col } from '@/components/list/columns';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { DeletionActions } from './DeletionActions';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';

import { LocalTime } from '@/components/LocalTime';
import { getI18nWithRetention } from '@/lib/retention-params';
export const dynamic = 'force-dynamic';

const KIND_LABEL: Record<AdminDeletionKind, MessageKey> = {
  channel: 'deleted.kinds.channel',
  video: 'deleted.kinds.video',
  comment: 'deleted.kinds.comment',
  playlist: 'deleted.kinds.playlist',
  post: 'deleted.kinds.post',
  user: 'deleted.kinds.user',
};

/** Where the item lived, for the admin to look at it (comments and posts have no detail page). */
function itemHref(d: AdminDeletion): string | null {
  if (d.kind === 'channel') return `/channels/${encodeURIComponent(d.id)}`;
  if (d.kind === 'video') return `/videos/${encodeURIComponent(d.id)}`;
  if (d.kind === 'user') return `/users/${encodeURIComponent(d.id)}`;
  return null;
}

/**
 * Recently deleted: every delete made in the videos admin is a soft delete,
 * restorable here for 30 days; then the hourly cleanup deletes it permanently.
 * "Delete permanently now" queues it for the next cleanup run instead.
 */
export default async function DeletedPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const pageSize = await tablePageSize('deleted', sp);
  const params = pickParams(sp, { kind: 'text', cursor: 'text' });
  const kind = (ADMIN_DELETION_KINDS as readonly string[]).includes(params.kind ?? '') ? (params.kind as AdminDeletionKind) : undefined;
  const { t, locale } = await getI18nWithRetention();

  let data: AdminDeletionPage | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    [data, permissions] = await Promise.all([listDeletions({ kind, cursor: params.cursor, pageSize }), getContentPermissions()]);
  } catch (e) {
    logger.error('[deleted] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }
  const canRestore = permissions.includes('content:delete');
  const canPurge = permissions.includes('content:purge');
  const canManageUsers = permissions.includes('users:manage');
  const now = Date.now();

  return (
    <div>
      <PageHeader locale={locale} title={t('deleted.title')} subtitle={t('deleted.subtitle')} t={t} />
      <PriorityTabs
        label={t('deleted.kindsLabel')}
        testId="deleted-kinds"
        className="mb-4 border-b border-border"
        rowClassName="gap-1"
        tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        currentClassName="border-accent text-fg"
        idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
        tabTestIdPrefix="deleted-kind-"
        tabs={[undefined, ...ADMIN_DELETION_KINDS].map((k) => ({ id: k ?? 'all', label: k ? t(KIND_LABEL[k]) : t('deleted.kinds.all'), href: hrefWith('/deleted', k ? { kind: k } : {}), current: k === kind }))}
      />
      <p className="text-sm text-fg-muted mb-4" data-testid="deleted-other-areas">
        {t('deleted.otherAreas')}{' '}
        {TRASH_KINDS.map((k, i) => (
          <span key={k}>
            {i > 0 && ', '}
            <Link href={trashHref(k)} className={linkClass}>{t(`trash.kind.${k}` as MessageKey)}</Link>
          </span>
        ))}
      </p>
      {data?.lastRun && (
        <p className="text-xs text-fg-subtle mb-4" data-testid="deleted-last-run">
          {fillNodes(t('deleted.lastRun', { purged: data.lastRun.purged, failed: data.lastRun.failed }), { when: <LocalTime value={data.lastRun.at} withTime /> })}
        </p>
      )}
      {!data && <ErrorAlert testId="deleted-error">{t('content.loadFailed')}</ErrorAlert>}
      {data && data.items.length === 0 && <EmptyState>{t('deleted.empty')}</EmptyState>}
      {data && data.items.length > 0 && (
        <div className={tableWrapClass}>
          <table {...stackTable.table} className={`${stackTable.className} aun-fit w-full`} data-testid="deleted-table">
            <caption className="sr-only">{t('deleted.tableCaption')}</caption>
            <thead {...stackTable.rowgroup} className="border-b border-border">
              <tr {...stackTable.row}>
                <th {...stackTable.columnheader} className={thClass} scope="col">{t('deleted.colItem')}</th>
                <th {...stackTable.columnheader} className={`${thClass} ${wideOnly} ${col.medium}`} scope="col">{t('deleted.colDeletedBy')}</th>
                <th {...stackTable.columnheader} className={`${thClass} ${wideOnly} ${col.date}`} scope="col">{t('deleted.colDeletedAt')}</th>
                <th {...stackTable.columnheader} className={`${thClass} md:w-40`} scope="col">{t('deleted.colStatus')}</th>
                <th {...stackTable.columnheader} className={`${thClass} md:w-48`} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {data.items.map((d) => {
                const href = itemHref(d);
                const daysLeft = deletionDaysLeft(d, now);
                return (
                  <tr {...stackTable.row} key={`${d.kind}:${d.id}`} className="border-b border-border last:border-0" data-testid="deleted-row" data-kind={d.kind} data-id={d.id} data-status={d.status}>
                    <td {...stackTable.cell(t('deleted.colItem'))} className={tdClass}>
                      <Chip help="deleted.kind" tone="neutral">{t(KIND_LABEL[d.kind])}</Chip>
                      <span className="own-dir block font-medium text-fg mt-1" dir="auto">
                        <CellValue value={d.title || t('content.untitled')}>{href ? <Link href={href} className={linkClass}>{d.title || t('content.untitled')}</Link> : d.title || t('content.untitled')}</CellValue>
                      </span>
                      {d.reason && <span className="block text-sm text-fg-muted mt-1" dir="auto">{t('deleted.reason', { reason: d.reason })}</span>}
                      <span className="md:hidden block text-xs text-fg-muted mt-1">
                        {fillNodes(t('deleted.byOn'), { when: <LocalTime value={d.deletedAt} withTime />, who: <UserName id={d.deletedBy} showEmail={false} copy /> })}
                      </span>
                    </td>
                    <td {...stackTable.cell(t('deleted.colDeletedBy'))} className={`${tdClass} ${wideOnly} text-sm`}>
                      <UserName id={d.deletedBy} showEmail={false} copy />
                    </td>
                    <td {...stackTable.cell(t('deleted.colDeletedAt'))} className={`${tdClass} ${wideOnly} text-sm text-fg-muted`}>
                      <CellTime value={d.deletedAt} />
                    </td>
                    <td {...stackTable.cell(t('deleted.colStatus'))} className={`${tdClass} text-sm`}>
                      <CellRich value={d.status === 'deleted' ? t('deleted.daysLeft', { count: daysLeft }) : d.status === 'queued' ? t('deleted.queued') : t('deleted.purging')}>
                      {d.status === 'deleted' && <Chip help="deleted.status" tone="info" testId="deleted-days-left">{t('deleted.daysLeft', { count: daysLeft })}</Chip>}
                      {d.status === 'queued' && <Chip help="deleted.status" tone="warn" testId="deleted-queued">{t('deleted.queued')}</Chip>}
                      {d.status === 'purging' && <Chip help="deleted.status" tone="bad" testId="deleted-purging">{t('deleted.purging')}</Chip>}
                      </CellRich>
                      {d.lastError && d.attempts > 0 && <span className="block text-xs text-danger-fg mt-1">{t('deleted.retrying', { count: d.attempts })}</span>}
                    </td>
                    <td {...stackTable.cell(t('content.actions'))} className={tdClass}>
                      <DeletionActions
                        kind={d.kind}
                        id={d.id}
                        status={d.status}
                        canRestore={canRestore && (d.kind !== 'user' || canManageUsers)}
                        canPurge={canPurge}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <TablePager table="deleted" position={{ kind: 'cursor', cursor: params.cursor ?? null, nextCursor: data.nextCursor }} pageSize={pageSize} shown={data.items.length} />
      )}
    </div>
  );
}
