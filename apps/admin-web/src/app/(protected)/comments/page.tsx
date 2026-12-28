import Link from '@/components/AppLink';
import { deleteComment, getContentPermissions, listComments } from '@/lib/api/content';
import type { AdminCommentRow, AdminContentPermission, AdminPage } from '@/lib/api/content-types';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, linkClass } from '@/components/ui';
import { FilterForm } from '@/components/content/FilterForm';
import { DeleteRowButton } from '@/components/content/actions';
import { Chip, EmptyState, MetaLine, cardTable, tdClass, thClass, wideOnly } from '@/components/content/parts';
import { pickParams, type SearchParams } from '@/components/content/query';
import { TablePager } from '@/components/list/TablePager';
import { LocalTime } from '@/components/LocalTime';
import { CellTime, CellValue } from '@/components/list/Cell';
import { col } from '@/components/list/columns';
import { tablePageSize } from '@/lib/list/page-size-server';
import { logger } from '@/lib/logger';
import { adminUserName } from '@/lib/user-name';
import { getNames } from '@/lib/api/audit';
import { requireTab } from '@/lib/area-access';
import { CommentsFrame } from './frame';

export const dynamic = 'force-dynamic';

export default async function CommentsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await requireTab('/comments', 'list'))) return null;
  const sp = await searchParams;
  const pageSize = await tablePageSize('comments', sp);
  const params = pickParams(sp, { q: 'text', videoId: 'text', userId: 'text', page: 'page' });
  const { t, locale } = await getI18n();
  const page = Number(params.page ?? 1);

  let data: AdminPage<AdminCommentRow> | null = null;
  let permissions: AdminContentPermission[] = [];
  try {
    [data, permissions] = await Promise.all([listComments({ ...params, page, pageSize }), getContentPermissions()]);
  } catch (e) {
    logger.error('[comments] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }
  const canDelete = permissions.includes('content:delete');
  // Commenters by name, never by id (one lookup for the page)
  const names = data ? await getNames({ users: data.items.map((c) => c.userId), items: [] }) : { users: {}, items: {} };
  // Display name, else email, else "Unnamed account" (never the id or an @handle)
  const userName = (id: string) => adminUserName({ displayName: names.users[id]?.name, email: names.users[id]?.email }, t('content.unnamedAccount'));

  return (
    <CommentsFrame t={t} locale={locale} total={data?.total}>
      <FilterForm
        action="/comments"
        label={t('comments.title')}
        testId="comments-filters"
        values={params}
        fields={[
          { kind: 'search', name: 'q', label: t('comments.searchLabel'), suggest: 'comment' },
          { kind: 'pick', name: 'videoId', label: t('comments.videoId'), suggest: 'video' },
          { kind: 'pick', name: 'userId', label: t('comments.userId'), suggest: 'user' },
        ]}
      />
      {!data && <ErrorAlert testId="comments-error">{t('content.loadFailed')}</ErrorAlert>}
      {data && data.items.length === 0 && <EmptyState>{t('content.empty')}</EmptyState>}
      {data && data.items.length > 0 && (
        <>
          <div className={cardTable.wrap}>
            <table role="table" className={cardTable.table} data-testid="comments-table">
              <caption className="sr-only">{t('comments.tableCaption')}</caption>
              <thead role="rowgroup" className={`${cardTable.head} border-b border-border`}>
                <tr role="row">
                  <th role="columnheader" className={thClass} scope="col">{t('comments.colComment')}</th>
                  <th role="columnheader" className={`${thClass} ${wideOnly} md:w-[22%]`} scope="col">{t('comments.colVideo')}</th>
                  <th role="columnheader" className={`${thClass} ${wideOnly} md:w-[16%]`} scope="col">{t('comments.colAuthor')}</th>
                  <th role="columnheader" className={`${thClass} ${wideOnly} ${col.date}`} scope="col">{t('comments.colCreated')}</th>
                  {canDelete && <th role="columnheader" className={`${thClass} md:w-28`} scope="col"><span className="sr-only">{t('content.actions')}</span></th>}
                </tr>
              </thead>
              <tbody role="rowgroup" className={cardTable.body}>
                {data.items.map((c) => (
                  <tr role="row" key={`${c.videoId}:${c.id}`} className={cardTable.row} data-testid="comment-row" data-comment-id={c.id}>
                    <td role="cell" className={cardTable.cell}>
                      <p className="text-fg text-sm"><CellValue value={c.text}><bdi>{c.text}</bdi></CellValue></p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {c.parentId && <Chip tone="neutral" help="comments.reply">{t('comments.reply')}</Chip>}
                        {c.isHidden && <Chip tone="bad" help="comments.hidden">{t('comments.hidden')}</Chip>}
                      </div>
                      {/* Phone: the video, the author and the date (their columns are hidden) */}
                      <MetaLine locale={locale}
                        className="block md:hidden text-xs text-fg-muted mt-2"
                        testId="comment-meta"
                        parts={[
                          c.videoTitle || t('videos.untitled'),
                          <Link key="u" href={`/users/${encodeURIComponent(c.userId)}`} className={linkClass}>{userName(c.userId)}</Link>,
                          <LocalTime value={c.createdAt} key="d" />,
                        ]}
                      />
                    </td>
                    <td role="cell" className={`${tdClass} ${wideOnly} text-sm`}>
                      <CellValue value={c.videoTitle || t('videos.untitled')}><Link href={`/videos/${encodeURIComponent(c.videoId)}`} className={linkClass} dir="auto">{c.videoTitle || t('videos.untitled')}</Link></CellValue>
                    </td>
                    <td role="cell" className={`${tdClass} ${wideOnly} text-sm`}>
                      <CellValue value={userName(c.userId)}><Link href={`/users/${encodeURIComponent(c.userId)}`} className={linkClass} dir="auto" data-testid="comment-user-link">{userName(c.userId)}</Link></CellValue>
                    </td>
                    <td role="cell" className={`${tdClass} ${wideOnly} text-sm text-fg-muted`}><CellTime value={c.createdAt} /></td>
                    {canDelete && (
                      <td role="cell" className={cardTable.actions}>
                        <DeleteRowButton title={t('comments.deleteTitle')} body={t('comments.deleteBody')} testId="comment-delete" onDelete={deleteComment.bind(null, c.videoId, c.id)} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <TablePager table="comments" position={{ kind: 'page', page, total: data.total }} pageSize={pageSize} shown={data.items.length} />
        </>
      )}
    </CommentsFrame>
  );
}
