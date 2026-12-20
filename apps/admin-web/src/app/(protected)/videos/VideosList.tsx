'use client';

/**
 * The Videos list on the shared list foundation (components/list, hooks/useAdminList):
 * rows from the client cache over the content pass-through, filters and saved
 * views in the URL, inline Unpublish / Republish that act at once with an Undo
 * toast, bulk unpublish / republish (undoable) and bulk delete (in-app confirm,
 * a soft delete restorable for 30 days), keyboard support, cards on a phone.
 */
import { R2Badge } from '@/components/content/r2';
import { FailureWhy } from '@/components/content/failure';
import { VideoPinAction } from '@/components/discovery/VideoPinAction';
import Link from '@/components/AppLink';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminContentPermission, AdminVideoRow } from '@/lib/api/content-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatCount, formatNumber, type MessageKey } from '@/i18n/translate';
import { linkClass } from '@/components/ui';
import { ActionFeedback, ConfirmButton } from '@/components/content/actions';
import { Chip, Notice, PageHeader, smallButtonClass, statusTone } from '@/components/content/parts';
import { adminVideoTitle } from '@/lib/video-title';
import { formatClock, type VideoFailure } from '@al-ummah/shared-types';
import { getVideoFailures } from '@/lib/api/admin';
import { failureIds } from '@/lib/video-failure';
import { BulkBar } from '@/components/list/BulkBar';
import { DataTable, type DataColumn } from '@/components/list/DataTable';
import { FiltersBar, type FilterField } from '@/components/list/FiltersBar';
import { ListEmpty, ListError, SkeletonRows } from '@/components/list/ListStates';
import { TablePager } from '@/components/list/TablePager';
import { SavedViews, type SavedViewTab } from '@/components/list/SavedViews';
import { RelativeTime } from '@/components/list/StatusChip';
import { useListKeyboard } from '@/components/list/useListKeyboard';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { runBulk, useAdminCount, useAdminList, useAdminMutation, useAdminPermissions, type BulkResult } from '@/hooks/useAdminList';
import { useListParams } from '@/hooks/useListParams';
import { contentApi } from '@/lib/list/api-client';
import { describeActionError } from '@/lib/list/describe-error';
import { valueDirection } from '@/lib/list/cells';
import { listRootKey } from '@/lib/list/keys';
import { hasFilters } from '@/lib/list/params';
import { logger } from '@/lib/logger-client';
import { LIST_RETURN_PARAM, VIDEO_LIST_SPEC, VIDEO_RESOURCE, VIDEO_VIEWS } from './list-spec';
import { ThumbnailChoicesAction } from './ThumbnailChoicesAction';
import { VideoBulkActionsSlot } from './extensions';

const enc = encodeURIComponent;
const PROCESSING_REFRESH_MS = 15_000;

/** A video's length in the admin's digits: "1:02:05" / «١:٠٢:٠٥». */
function duration(seconds: number | null, locale: string): string | null {
  if (!seconds || seconds <= 0) return null;
  return formatClock(locale, seconds);
}

/** Unpublish or republish videos, one request each; fails only when none went through. */
async function setPublished(ids: readonly string[], publish: boolean): Promise<BulkResult> {
  const result = await runBulk(ids, (id) => contentApi.post(`videos/${enc(id)}/${publish ? 'republish' : 'unpublish'}`));
  if (result.ok.length === 0 && result.failed.length > 0) throw result.failed[0].error;
  return result;
}

async function deleteVideos(ids: readonly string[], reason?: string): Promise<BulkResult> {
  const result = await runBulk(ids, (id) => contentApi.delete(`videos/${enc(id)}`, { reason: reason?.trim() || undefined }));
  if (result.ok.length === 0 && result.failed.length > 0) throw result.failed[0].error;
  return result;
}

/** A view's count: undefined while loading, null when it could not be read. */
const countOf = (q: { data?: number; isError: boolean }) => (q.isError ? null : q.data);

export function VideosList({ pageSize }: { pageSize?: number } = {}) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const queryClient = useQueryClient();
  const params = useListParams(VIDEO_LIST_SPEC, VIDEO_VIEWS);
  const { values } = params;
  const list = useAdminList<AdminVideoRow>({
    resource: VIDEO_RESOURCE,
    spec: VIDEO_LIST_SPEC,
    values,
    pageSize,
    refetchInterval: values.status === 'processing' ? PROCESSING_REFRESH_MS : false,
  });
  const permissionsQuery = useAdminPermissions();
  const permissions: AdminContentPermission[] = permissionsQuery.data ?? [];
  const canManage = permissions.includes('videos:manage');
  const canDelete = permissions.includes('content:delete');
  const selectable = canManage || canDelete;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [resetKey, setResetKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const filtersRef = useRef<HTMLFormElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const undoable = useUndoableAction();

  // A different list starts with nothing selected
  const [selectionQuery, setSelectionQuery] = useState(params.query);
  if (selectionQuery !== params.query) {
    setSelectionQuery(params.query);
    setSelected(new Set());
  }

  const publish = useAdminMutation<{ ids: string[]; publish: boolean }, BulkResult, AdminVideoRow>({
    resource: VIDEO_RESOURCE,
    mutationFn: ({ ids, publish: on }) => setPublished(ids, on),
    optimistic: ({ ids, publish: on }) => ({ ids, patch: { isHidden: !on } }),
    succeededIds: (r) => r.ok,
  });
  const remove = useAdminMutation<{ ids: string[]; reason?: string }, BulkResult, AdminVideoRow>({
    resource: VIDEO_RESOURCE,
    mutationFn: ({ ids, reason }) => deleteVideos(ids, reason),
    optimistic: ({ ids }) => ({ ids, patch: 'remove' }),
    succeededIds: (r) => r.ok,
  });

  const views: SavedViewTab[] = [
    { id: 'all', label: t('list.views.all'), count: countOf(useAdminCount(VIDEO_RESOURCE, VIDEO_LIST_SPEC, {})) },
    { id: 'processing', label: t('videos.statusLabels.processing'), count: countOf(useAdminCount(VIDEO_RESOURCE, VIDEO_LIST_SPEC, { status: 'processing' })), countTestId: 'processing-count' },
    { id: 'failed', label: t('videos.processingFailed'), count: countOf(useAdminCount(VIDEO_RESOURCE, VIDEO_LIST_SPEC, { status: 'failed' })), alertWhenNonZero: true, countTestId: 'failed-count' },
    { id: 'reported', label: t('list.views.reported'), count: countOf(useAdminCount(VIDEO_RESOURCE, VIDEO_LIST_SPEC, { reported: 'yes' })) },
    { id: 'private', label: t('videos.private'), count: countOf(useAdminCount(VIDEO_RESOURCE, VIDEO_LIST_SPEC, { visibility: 'private' })) },
  ];

  const statusLabel = (s: string | null) => (s ? t(`videos.statusLabels.${s}` as MessageKey) : t('content.none'));
  const detailHref = useCallback((id: string) => `/videos/${enc(id)}${params.query ? `?${LIST_RETURN_PARAM}=${enc(params.query)}` : ''}`, [params.query]);

  const rows = list.rows;
  // Why the failed ones of this page failed (Bunny or R2) and what to do: one read, only when there is one
  const failedIds = useMemo(() => failureIds(rows.map((r) => ({ id: r.id, failed: r.status === 'failed' || r.r2?.status === 'failed' }))), [rows]);
  const failuresQuery = useQuery({
    queryKey: ['video-failures', failedIds],
    enabled: canManage && failedIds.length > 0,
    staleTime: 30_000,
    queryFn: async () => {
      const result = await getVideoFailures(failedIds);
      if (!result.ok) throw new Error(`failures ${result.status}`);
      return Object.fromEntries(result.data.items.map((f) => [f.videoId, f])) as Record<string, VideoFailure>;
    },
    retry: 1,
  });
  const failures = failuresQuery.data ?? {};
  const rowIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const chosen = rows.filter((r) => selected.has(r.id)).map((r) => r.id);

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const keyboard = useListKeyboard({
    rowIds,
    containerRef: tableRef,
    onToggle: selectable ? toggle : undefined,
    onOpen: (id) => router.push(detailHref(id)),
    focusSearch: () => filtersRef.current?.querySelector<HTMLInputElement>('input[name="q"]')?.focus(),
  });

  const fail = (name: string, e: unknown) => {
    logger.warn('[videos] Change failed', { name, status: (e as { status?: number })?.status });
    setError(describeActionError(t, e));
  };

  /** Unpublish or republish, at once, with Undo (owner rule: undo instead of confirm). */
  const changePublished = async (ids: string[], on: boolean, name: string) => {
    setError(null);
    setMessage(null);
    setBusy(name);
    try {
      const result = await undoable.run({
        action: () => publish.mutateAsync({ ids, publish: on }),
        undo: (done) => publish.mutateAsync({ ids: done.ok, publish: !on }),
        message: (done) =>
          done.ok.length === 1 && ids.length === 1
            ? t(on ? 'videos.republishedOne' : 'videos.unpublishedOne')
            : t(on ? 'videos.republishedMany' : 'videos.unpublishedMany', { count: done.ok.length }),
      });
      if (result.failed.length) setError(t('videos.bulkResult', { ok: result.ok.length, total: ids.length }));
      if (ids.length > 1) setSelected(new Set());
    } catch (e) {
      fail(name, e);
    } finally {
      setBusy(null);
    }
  };

  const bulkDelete = async (reason: string) => {
    setError(null);
    setMessage(null);
    setBusy('delete');
    try {
      const result = await remove.mutateAsync({ ids: chosen, reason });
      setMessage(t('videos.bulkResult', { ok: result.ok.length, total: chosen.length }) + ` ${t('deleted.softNote')}`);
      setSelected(new Set());
    } catch (e) {
      fail('delete', e);
    } finally {
      setBusy(null);
    }
  };

  const fields: FilterField[] = [
    { kind: 'search', name: 'q', label: t('videos.searchLabel'), suggest: 'video' },
    // Processing comes first: failed and stuck uploads are what admins look for most
    { kind: 'select', name: 'status', label: t('videos.status'), options: ['processing', 'failed', 'uploading', 'initiated', 'ready'].map((s) => ({ value: s, label: statusLabel(s) })) },
    { kind: 'select', name: 'visibility', label: t('videos.visibility'), options: [{ value: 'public', label: t('videos.public') }, { value: 'private', label: t('videos.private') }] },
    { kind: 'select', name: 'hidden', label: t('videos.hidden'), options: [{ value: 'yes', label: t('videos.hiddenYes') }, { value: 'no', label: t('videos.hiddenNo') }] },
    { kind: 'pick', name: 'channelId', label: t('videos.channelId'), suggest: 'channel' },
    { kind: 'pick', name: 'ownerId', label: t('videos.ownerId'), suggest: 'user' },
    { kind: 'flag', name: 'noChannel', label: t('videos.noChannel'), value: '1' },
    { kind: 'flag', name: 'reported', label: t('content.reportedOnly'), value: 'yes' },
    { kind: 'date', name: 'createdFrom', label: t('content.from') },
    { kind: 'date', name: 'createdTo', label: t('content.to') },
    {
      kind: 'select',
      name: 'sort',
      label: t('content.sort'),
      allLabel: t('videos.sortNewest'),
      options: [
        { value: 'oldest', label: t('videos.sortOldest') },
        { value: 'views', label: t('videos.sortViews') },
        { value: 'title', label: t('videos.sortTitle') },
      ],
    },
  ];

  // The title in the admin's language, never the id ("Untitled video" when there is none)
  const titleOf = (v: AdminVideoRow) => adminVideoTitle(v, locale) ?? t('videos.untitled');

  // The title has no width: it takes what the others leave (the thumbnail steps out of a narrow table first)
  const columns: DataColumn<AdminVideoRow>[] = [
    {
      id: 'video',
      primary: true,
      header: t('videos.colVideo'),
      cell: (v) => {
        const time = duration(v.duration, locale);
        return (
          <div className="min-w-0">
            <div className="flex items-start gap-3 min-w-0">
              <div className="relative shrink-0 md:@max-2xl:hidden">
                {v.thumbnailUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element -- remote thumbnails from the images CDN
                  <img src={v.thumbnailUrl} alt="" className="h-12 w-20 sm:h-14 sm:w-24 rounded object-cover bg-surface-2" loading="lazy" />
                ) : (
                  <span aria-hidden="true" className="block h-12 w-20 sm:h-14 sm:w-24 rounded bg-surface-2" />
                )}
                {time && <span className="absolute bottom-1 end-1 rounded bg-fg/80 px-1 text-[10px] text-surface tabular-nums" dir="ltr">{time}</span>}
              </div>
              <div className="min-w-0 flex-1">
                <Link href={detailHref(v.id)} className={`${linkClass} block font-medium`} data-testid="video-link" data-row-primary title={titleOf(v)}>
                  {/* The title's own direction: the fade (globals.css) follows it, so it covers the end of the text in either UI */}
                  <span dir={valueDirection(titleOf(v))} className={`clamp-fade-2 text-start ${adminVideoTitle(v, locale) ? '' : 'italic text-fg-muted'}`} data-testid="video-title">{titleOf(v)}</span>
                </Link>
                {/* The channel and views, while their columns are hidden (phone, or a narrow table beside the sidebar) */}
                {/* The channel and the views on their own lines while their columns are hidden: no separator
                    left dangling when a long channel name wraps, and each isolated from the other's direction */}
                <span className="block @3xl:hidden text-xs text-fg-muted mt-1 break-words">
                  <bdi>{v.channelName || (v.channelId ? t('content.unnamedChannel') : t('content.noChannel'))}</bdi>
                </span>
                <span className="block @6xl:hidden text-xs text-fg-muted">{formatCount(v.views, 'view', locale, { compact: true })}</span>
              </div>
            </div>
            {/* Under the thumbnail too: the whole width of the cell */}
            {failures[v.id] && <FailureWhy failure={failures[v.id]} t={t} className="mt-2" />}
          </div>
        );
      },
    },
    {
      id: 'channel',
      from: '3xl',
      width: 'md:w-32',
      header: t('videos.colChannel'),
      className: 'text-sm',
      cell: (v) =>
        v.channelId ? (
          <Link href={`/channels/${enc(v.channelId)}`} className={`${linkClass} [overflow-wrap:anywhere]`} dir="auto" data-testid="video-channel-link">
            {v.channelName || t('content.unnamedChannel')}
          </Link>
        ) : (
          <span className="text-fg-subtle">{t('content.noChannel')}</span>
        ),
    },
    {
      id: 'uploader',
      from: '5xl',
      width: 'md:w-32',
      header: t('videos.colUploader'),
      className: 'text-sm',
      cell: (v) =>
        v.ownerId ? (
          <Link href={`/users/${enc(v.ownerId)}`} className={`${linkClass} [overflow-wrap:anywhere]`} dir="auto" data-testid="video-owner-link">
            {v.ownerName || t('content.unnamedAccount')}
          </Link>
        ) : (
          <span className="text-fg-subtle">{t('content.none')}</span>
        ),
    },
    {
      id: 'status',
      width: 'md:w-32',
      header: t('videos.colStatus'),
      cell: (v) => (
        <div className="flex flex-wrap items-center gap-1">
          <Chip help="videos.status" tone={statusTone(v.status)} testId="chip-status">{statusLabel(v.status)}</Chip>
          <Chip help="videos.visibility" tone="neutral">{v.isPublic ? t('videos.public') : t('videos.private')}</Chip>
          {v.isHidden && <Chip help="videos.hidden" tone="bad" testId="chip-hidden">{t('videos.hiddenYes')}</Chip>}
          {!!v.openReports && <Chip help="content.open-reports" tone="warn" testId="chip-reports">{t('content.openReports', { count: v.openReports })}</Chip>}
          {v.createdAt && (
            <span className="@4xl:hidden text-xs text-fg-muted">
              <RelativeTime value={v.createdAt} />
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'r2',
      from: '4xl',
      width: 'md:w-32',
      header: t('mediaDelivery.colR2'),
      cardLabel: t('mediaDelivery.colR2'),
      // Absent from an older api-videos: nothing rather than a wrong "Not transcoded"
      cell: (v) => <span data-testid="video-r2-cell">{v.r2 !== undefined && <R2Badge r2={v.r2} t={t} prefix={false} testId="chip-r2" />}</span>,
    },
    { id: 'views', from: '6xl', width: 'md:w-24', align: 'end', header: t('videos.colViews'), cell: (v) => formatNumber(v.views, locale) },
    {
      id: 'created',
      from: '4xl',
      width: 'md:w-24',
      header: t('videos.colCreated'),
      className: 'text-sm text-fg-muted',
      cell: (v) => (v.createdAt ? <RelativeTime value={v.createdAt} /> : t('content.none')),
    },
  ];
  if (canManage) {
    columns.push({
      id: 'actions',
      header: <span className="sr-only">{t('list.actions')}</span>,
      align: 'end',
      footer: true,
      width: 'md:w-32',
      cell: (v) => <div className="flex flex-wrap gap-2">
        <VideoPinAction video={{ id: v.id, name: titleOf(v) }} />
        {v.isHidden ? (
          <button type="button" className={smallButtonClass} disabled={!!busy} onClick={() => changePublished([v.id], true, `republish:${v.id}`)} aria-label={t('videos.republishTitle', { title: titleOf(v) })} data-testid="video-row-republish">
            {t('videos.republish')}
          </button>
        ) : (
          <button type="button" className={smallButtonClass} disabled={!!busy} onClick={() => changePublished([v.id], false, `unpublish:${v.id}`)} aria-label={t('videos.unpublishTitle', { title: titleOf(v) })} data-testid="video-row-unpublish">
            {t('videos.unpublish')}
          </button>
        )}</div>,
    });
  }

  const filtered = hasFilters(values);
  const clear = () => {
    params.clear();
    setResetKey((k) => k + 1);
  };

  return (
    <div data-testid="videos-list" data-list-ready={list.isLoading ? undefined : 'true'}>
      <PageHeader locale={locale} deletedKind="video" title={t('videos.title')} subtitle={t('videos.subtitle')} total={list.total} t={t} />

      {canManage && <ThumbnailChoicesAction />}

      <SavedViews
        views={views}
        active={params.view}
        onSelect={(id) => {
          params.setView(id);
          setResetKey((k) => k + 1);
        }}
        label={t('videos.statusSummary')}
        testId="video-status-summary"
      />

      <FiltersBar
        formRef={filtersRef}
        label={t('videos.title')}
        testId="videos-filters"
        fields={fields}
        values={values}
        onChange={params.update}
        onText={params.updateText}
        onClear={clear}
        resetKey={resetKey}
      />

      <ActionFeedback error={error} message={message} testId="video-bulk-result" />

      {list.error ? (
        <ListError error={list.error} onRetry={() => void list.refetch()} testId="videos-error" />
      ) : list.isLoading ? (
        <SkeletonRows />
      ) : (
        <>
          {!list.indexComplete && <Notice tone="warn">{t('content.indexBuilding')}</Notice>}
          {rows.length === 0 ? (
            <ListEmpty title={t('videos.emptyTitle')} body={t('videos.emptyBody')} filtered={filtered} onClear={clear} />
          ) : (
            <DataTable
              tableRef={tableRef}
              rows={rows}
              columns={columns}
              caption={t('videos.tableCaption')}
              testId="videos-table"
              stale={list.isPreviousData}
              currentId={keyboard.current}
              rowProps={(v) => ({ 'data-testid': 'video-row', 'data-video-id': v.id, 'data-status': v.status ?? '', 'data-hidden': v.isHidden ? 'true' : 'false' })}
              selection={
                selectable
                  ? {
                      selected,
                      onToggle: toggle,
                      onToggleAll: () => setSelected(chosen.length === rows.length ? new Set() : new Set(rowIds)),
                      rowLabel: (v) => t('videos.selectVideo', { title: titleOf(v) }),
                      allLabel: t('videos.selectAll'),
                      rowTestId: 'video-select',
                      allTestId: 'video-select-all',
                    }
                  : undefined
              }
            />
          )}
          {list.total !== undefined && <TablePager table="videos" position={{ kind: 'page', page: list.page, total: list.total }} pageSize={list.pageSize} shown={list.rows.length} busy={list.isFetching} onNavigate={(changes) => params.update(changes)} />}
        </>
      )}

      {selectable && (
        <BulkBar
          count={chosen.length}
          label={t('videos.bulkActions')}
          selectedText={t('videos.selected', { count: chosen.length })}
          onClear={() => setSelected(new Set())}
          testId="video-bulk-bar"
          countTestId="video-selected-count"
          extra={
            <div data-slot="video-bulk-actions-extensions">
              <VideoBulkActionsSlot
                selectedIds={chosen}
                failures={failures}
                permissions={permissions}
                onDone={() => {
                  setSelected(new Set());
                  void queryClient.invalidateQueries({ queryKey: listRootKey(VIDEO_RESOURCE) });
                  void queryClient.invalidateQueries({ queryKey: ['video-failures'] });
                }}
                r2Failed={new Set(rows.filter((r) => r.r2?.status === 'failed').map((r) => r.id))}
              />
            </div>
          }
        >
          {canManage && (
            <>
              <button type="button" className={smallButtonClass} disabled={!chosen.length || !!busy} onClick={() => changePublished(chosen, false, 'unpublish')} data-testid="video-bulk-unpublish">
                {busy === 'unpublish' ? t('content.working') : t('videos.bulkUnpublish')}
              </button>
              <button type="button" className={smallButtonClass} disabled={!chosen.length || !!busy} onClick={() => changePublished(chosen, true, 'republish')} data-testid="video-bulk-republish">
                {busy === 'republish' ? t('content.working') : t('videos.bulkRepublish')}
              </button>
            </>
          )}
          {canDelete && (
            <ConfirmButton
              label={t('videos.bulkDelete')}
              title={t('videos.bulkDeleteTitle', { count: chosen.length })}
              body={t('videos.bulkDeleteBody')}
              confirmLabel={t('videos.bulkDelete')}
              withReason
              reasonHint={t('deleted.reasonHint')}
              danger
              disabled={!chosen.length || !!busy}
              busy={busy === 'delete'}
              testId="video-bulk-delete"
              onConfirm={(reason) => bulkDelete(reason)}
            />
          )}
        </BulkBar>
      )}
    </div>
  );
}
