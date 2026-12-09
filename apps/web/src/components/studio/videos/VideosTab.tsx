'use client';

import { bulkCaptionTitleText } from '@/lib/bulk-caption-title-text';
import { BulkCaptionTitleDialog } from './BulkCaptionTitleDialog';
import { captionTitleText } from '@/lib/caption-title-text';
import { refreshFeatures, useFeatures } from '@/hooks/useFeatures';
import { useVideoCategories } from '@/hooks/useVideoCategories';
import { pickerCategories } from '@/lib/api/categories';
import { copyText } from '@/lib/share/copy';
import { shareLink } from '@/lib/share/short-link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import Image from 'next/image';
import Link from '@/components/common/AppLink';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { MoreVertical, UploadCloud } from 'lucide-react';
import type { View } from 'react-big-calendar';
import { BULK_CAPTION_TITLE_LIMIT, hasOnlyPlaceholderTitles, type CreatorReviewView, type StudioReprocessOutcome, type StudioVideoStatus, dateTimeFormat, numberFormat, fillTemplate, DURATION_FILTER_MINUTES, formatNumber } from '@al-ummah/shared-types';
import { BulkEditPanel, type BulkPanelVideo } from '@/components/bulkEdit/BulkEditPanel';
import { useChannelPlaylists } from '@/hooks/useChannelPlaylists';
import { useMultiAccount } from '@/hooks/useMultiAccount';
import { collectTags } from '@/lib/search/tags';
import { loadChannelTitles } from '@/lib/bulk-edit/channel-titles';
import { CalendarControls } from '@/components/calendar/CalendarControls';
import { ViewSwitcher } from '@/components/calendar/ViewSwitcher';
import { navigateNext, navigatePrevious } from '@/components/calendar/utils/dateFormatters';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import AddToPlaylistDialog from '@/components/playlists/AddToPlaylistDialog';
import { toPicked } from '@/components/playlists/VideoPicker';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useLanguage } from '@/hooks/useLanguage';
import { useCreatorTermsPrompt } from '@/components/legal/useCreatorTermsPrompt';
import type { BulkSummary, StudioVideo } from '@/lib/api/studio-content';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { appealVideoReview, fetchContentCounts, fetchContentPage, reprocessVideoPage, resubmitVideoReview, STUDIO_LIST_STALE_MS, STUDIO_PROCESSING_REFRESH_MS, studioContentKey, studioCountsKey, studioListKey } from '@/lib/studio/content-client';
import { studioLiveHref } from '@/components/studio/live/href';
import { rememberListUrl } from '@/lib/studio/list-return';
import { BulkScheduleDialog } from './BulkDialogs';
import { AppealDialog, ReviewLine } from './ReviewStatus';
import { DeletedVideos } from './DeletedVideos';
import { cancelSchedule, publishNow } from '@/lib/api/scheduling';
import { bulkDeleteVideos } from '@/lib/api/videos';
import { logger } from '@/lib/logger-client';
import { isLimitRefusal, limitRefusalMessage, type LimitRefusal } from '@/lib/studio/limits';
import { can, type StudioRole } from '@/lib/studio/permissions';
import { studioReuploadHref, studioUploadHref } from '@/lib/studio/links';
import { uploadIssueText } from '@/lib/dashboard/reupload';
import { MAX_BULK_EDIT_SELECTION, MAX_BULK_SELECTION, parseVideosQuery, rowActions, studioVideoTitle, videosQueryString, type VideoRowAction, type VideosQuery } from '@/lib/studio/videos';
import { reprocessErrorText, reprocessNotice } from '@/lib/studio/reprocess';
import { isShortOrFlag } from '@al-ummah/shared-types';
import { useRestoreDays } from '@/lib/studio/retention-client';

const ScheduledVideoCalendar = dynamic(
  () => import('@/components/calendar/ScheduledVideoCalendar').then((mod) => ({ default: mod.ScheduledVideoCalendar })),
  { ssr: false },
);

const STATUSES: StudioVideoStatus[] = ['published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed'];
const PAGE = 30;
const CALENDAR_PAGE = 100;
const selectClass = 'min-h-11 rounded-md border border-input bg-background px-2 text-sm text-foreground';

interface Props {
  locale: string;
  channelId: string;
  role: StudioRole;
}

type Pending = { ids: string[] } | null;

export function VideosTab({ locale, channelId, role }: Props) {
  const { t } = useLanguage();
  const restoreDays = useRestoreDays();
  const { all: allCategories } = useVideoCategories();
  const text = t.studio.videos;
  const captionText = bulkCaptionTitleText(locale);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = useMemo(() => parseVideosQuery(new URLSearchParams(searchParams.toString())), [searchParams]);
  const queryKey = videosQueryString({ ...query, view: 'list', calendarView: 'month' });

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState('');
  const [reprocessBusy, setReprocessBusy] = useState(false);
  const [confirmReprocess, setConfirmReprocess] = useState(false);
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const terms = useCreatorTermsPrompt<{ work: () => Promise<unknown>; success: string }>(({ work, success }) => run(work, success));
  const [pendingDelete, setPendingDelete] = useState<Pending>(null);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [captionTitleIds, setCaptionTitleIds] = useState<string[] | null>(null);
  const [bulkDialog, setBulkDialog] = useState<'playlist' | 'schedule' | null>(null);
  // Hidden when off: bulk scheduling only while features.bulkSchedule is on for this channel
  const { features } = useFeatures(channelId);
  const bulkScheduleOn = features.bulkSchedule;
  // Hidden when off: no upload invitation or Retry upload while features.upload is off
  const uploadOn = features.upload === true;
  const [currentDate, setCurrentDate] = useState(new Date());
  const [search, setSearch] = useState(query.q);

  const update = useCallback((changes: Partial<VideosQuery>) => {
    const next = videosQueryString({ ...query, ...changes });
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false });
  }, [pathname, query, router]);

  const showingCalendar = query.status === 'scheduled' && query.view === 'calendar';
  const showingDeleted = query.status === 'deleted';
  const recoveryTab = query.status === 'failed' || query.status === 'processing';

  // Rows and counts from the API, cached (lib/studio/content-client.ts): a return to the
  // list shows the cached rows at once and revalidates in the background
  const queryClient = useQueryClient();
  const refreshEvery = recoveryTab ? STUDIO_PROCESSING_REFRESH_MS : false;
  const listQuery = useInfiniteQuery({
    queryKey: studioListKey(channelId, `${queryKey}|${showingCalendar ? 'calendar' : 'list'}`),
    queryFn: ({ pageParam, signal }) => fetchContentPage(channelId, { ...query, view: undefined, calendarView: undefined, status: query.status, cursor: pageParam ?? undefined, limit: showingCalendar ? CALENDAR_PAGE : PAGE }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.cursor,
    enabled: !showingDeleted,
    staleTime: STUDIO_LIST_STALE_MS,
    refetchInterval: refreshEvery,
    retry: 1,
  });
  const countsQuery = useQuery({
    queryKey: studioCountsKey(channelId),
    queryFn: ({ signal }) => fetchContentCounts(channelId, signal),
    staleTime: STUDIO_LIST_STALE_MS,
    refetchInterval: refreshEvery,
    retry: 1,
  });
  const items: StudioVideo[] = useMemo(() => listQuery.data?.pages.flatMap((page) => page.items) ?? [], [listQuery.data]);
  const reviewQueueMinutes = listQuery.data?.pages[0]?.reviewQueueMinutes ?? null;
  const [appealFor, setAppealFor] = useState<string | null>(null);
  const cursor = listQuery.hasNextPage ? 'more' : null;
  const loading = listQuery.isPending && !showingDeleted;
  const failed = listQuery.isError && !listQuery.data;
  const counts = countsQuery.data ?? null;
  useEffect(() => {
    if (listQuery.error) logger.error('[Studio] Could not load videos', { channelId, error: listQuery.error });
  }, [channelId, listQuery.error]);

  /** Load the next page, or (no argument) refetch this channel's lists and counts after a change. */
  const load = useCallback(async (more?: string) => {
    if (more) {
      await listQuery.fetchNextPage();
      return;
    }
    await queryClient.invalidateQueries({ queryKey: studioContentKey(channelId) });
  }, [channelId, listQuery, queryClient]);

  useEffect(() => {
    setSelected(new Set());
  }, [channelId, queryKey]);

  // Search as the person pauses typing
  useEffect(() => {
    if (search === query.q) return;
    const timer = setTimeout(() => update({ q: search }), 300);
    return () => clearTimeout(timer);
  }, [search, query.q, update]);

  const toggle = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_BULK_EDIT_SELECTION) next.add(id);
      return next;
    });
  };

  const allSelected = items.length > 0 && items.every((video) => selected.has(video.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(items.slice(0, MAX_BULK_EDIT_SELECTION).map((video) => video.id)));

  // "Select all matching": every page of the current filter (up to the Edit limit)
  const [matching, setMatching] = useState<Map<string, StudioVideo>>(new Map());
  const [selectingAll, setSelectingAll] = useState(false);
  const selectAllMatching = async (suggestions = false) => {
    setSelectingAll(true);
    const maximum = suggestions ? BULK_CAPTION_TITLE_LIMIT : MAX_BULK_EDIT_SELECTION;
    const found = new Map(suggestions ? [] : items.map((v) => [v.id, v] as const));
    let next = suggestions ? '0' : listQuery.data?.pages.at(-1)?.cursor ?? null;
    try {
      while (next && found.size < maximum) {
        const page = await fetchContentPage(channelId, { ...query, view: undefined, calendarView: undefined, cursor: next, limit: 100, ...(suggestions ? { hasTitleSuggestion: 'true' } : {}) });
        if (!page) break;
        page.items.forEach((v) => found.set(v.id, v));
        next = page.cursor;
      }
    } catch (error) {
      logger.error('[Studio] Could not select all matching videos', { channelId, error });
      if (suggestions) {
        setNotice(captionText.failed);
        setSelectingAll(false);
        return;
      }
    }
    const ids = Array.from(found.keys()).slice(0, maximum);
    if (suggestions && !ids.length) setNotice(captionText.noMatches);
    if (suggestions && (found.size > maximum || next)) setNotice(fillTemplate(locale, captionText.selectionLimit, { count: maximum }));
    logger.info('[Studio] Selected all matching videos', { channelId, count: ids.length, more: !!next });
    setMatching(found);
    setSelected(new Set(ids));
    setSelectingAll(false);
  };
  const overOtherLimit = selected.size > MAX_BULK_SELECTION;
  const overEditLimit = selected.size > MAX_BULK_EDIT_SELECTION;
  const captionLabels = useMemo(() => new Map([...matching.values(), ...items].map((video) => [video.id, studioVideoTitle(video, locale)])), [items, locale, matching]);

  // The bulk edit panel: the selected videos with what it needs to preview titles
  const { user: sessionUser } = useMultiAccount();
  const channelInfo = sessionUser?.channels?.find((c) => c.id === channelId);
  const channelPlaylists = useChannelPlaylists(bulkEditOpen ? channelId : '');
  const panelVideos = useMemo<BulkPanelVideo[]>(() => {
    if (!bulkEditOpen) return [];
    const known = new Map([...matching, ...items.map((v) => [v.id, v] as const)]);
    return [...selected].flatMap((id) => {
      const v = known.get(id);
      if (!v) return [];
      return [{
        id,
        title: v.title,
        titleLocalized: v.titleLocalized,
        channelId: v.channelId || channelId,
        channelName: channelInfo ? { en: channelInfo.nameLocalized?.en || channelInfo.name, ar: channelInfo.nameLocalized?.ar || channelInfo.name } : undefined,
        dateCreated: v.dateCreated,
        originalFilename: (v as { originalFilename?: string }).originalFilename,
        // Publish time: the schedule's, or when a public video went up
        publishedAt: v.scheduledPublishDate || (v.isPublic !== false ? v.dateCreated : null),
        duration: v.duration ?? null,
      }];
    });
  }, [bulkEditOpen, selected, items, matching, channelId, channelInfo]);
  // "Continue numbering after": every title on the channel except the selection
  const loadExistingTitles = useCallback(() => loadChannelTitles(channelId, selected), [channelId, selected]);
  const panelTags = useMemo(() => (bulkEditOpen ? collectTags(items.filter((v) => selected.has(v.id))) : []), [bulkEditOpen, items, selected]);
  const knownTags = useMemo(() => (bulkEditOpen ? collectTags(items) : []), [bulkEditOpen, items]);

  const run = async (work: () => Promise<unknown>, success: string) => {
    terms.clear();
    try {
      const result = await work();
      if ((result as { code?: string } | null)?.code === 'terms_required') {
        setNotice(t.creator.termsRequired);
        terms.refused({ work, success });
        return;
      }
      if (result === null || (result as { success?: boolean })?.success === false) throw new Error('rejected');
      setNotice(success);
      await load();
    } catch (error) {
      logger.error('[Studio] Row action failed', { channelId, error });
      setNotice(text.actionFailed);
    }
  };

  const deleteConfirmed = async () => {
    if (!pendingDelete) return;
    terms.clear();
    const { ids } = pendingDelete;
    setPendingDelete(null);
    try {
      const result = await bulkDeleteVideos(ids, { channelId });
      const succeeded = result?.summary.succeeded ?? 0;
      const failedCount = result ? result.summary.failed : ids.length;
      if (succeeded === 0) setNotice(text.bulk.failed);
      else if (failedCount > 0) setNotice(text.bulk.partial.replace('{succeeded}', formatNumber(locale, succeeded)).replace('{failed}', formatNumber(locale, failedCount)));
      else setNotice(text.bulk.deleted.replace('{count}', formatNumber(locale, succeeded)));
    } catch (error) {
      logger.error('[Studio] Delete failed', { channelId, error });
      setNotice(text.bulk.failed);
    }
    setSelected(new Set());
    await load();
  };

  const finishBulk = async (summary: BulkSummary | LimitRefusal | null) => {
    setBulkDialog(null);
    terms.clear();
    if (isLimitRefusal(summary)) {
      const message = limitRefusalMessage(t.studio.limits, summary, locale);
      // A feature that is off has no words: re-read the features and its button goes
      if (message) setNotice(message);
      else void refreshFeatures(channelId);
      return;
    }
    if (!summary) setNotice(text.actionFailed);
    else if (summary.failed > 0) setNotice(text.bulk.partialDone.replace('{succeeded}', formatNumber(locale, summary.succeeded)).replace('{failed}', formatNumber(locale, summary.failed)));
    else setNotice(text.bulk.done.replace('{count}', formatNumber(locale, summary.succeeded)));
    setSelected(new Set());
    await load();
  };

  const base = `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos`;
  const watchHref = (id: string) => `/${locale}/video/${encodeURIComponent(id)}`;

  const reprocess = async (videoId?: string) => {
    if (reprocessBusy) return;
    setReprocessBusy(true);
    setNotice(text.reprocess.queueing);
    const outcomes: StudioReprocessOutcome[] = [];
    try {
      let cursor: string | null = null;
      do {
        const page = await reprocessVideoPage(channelId, videoId ? { videoId } : { all: true, cursor: cursor ?? undefined });
        outcomes.push(...page.results.map(({ outcome }) => outcome));
        cursor = page.cursor;
      } while (!videoId && cursor);
      setNotice(reprocessNotice(text.reprocess, locale, outcomes, !videoId));
    } catch (error) {
      setNotice([outcomes.length && reprocessNotice(text.reprocess, locale, outcomes, !videoId), reprocessErrorText(text.reprocess, error)].filter(Boolean).join(' '));
    } finally {
      setReprocessBusy(false);
      void load();
    }
  };

  const onAction = (action: VideoRowAction, video: StudioVideo) => {
    if (action === 'copyLink') {
      // The short link (alummahnow.link/v/<id>) where this environment has one
      void copyText(shareLink({ kind: 'video', id: video.id }, `${window.location.origin}${watchHref(video.id)}`, { locale })).then((ok) => { if (ok) setNotice(text.done.copied); });
    } else if (action === 'publishNow' || action === 'retryPublish') {
      void run(() => publishNow(video.id, { channelId }), text.done.published);
    } else if (action === 'cancelSchedule') {
      void run(() => cancelSchedule(video.id, { channelId }), text.done.scheduleCancelled);
    } else if (action === 'delete') {
      setPendingDelete({ ids: [video.id] });
    } else if (action === 'appeal') {
      setAppealFor(video.id);
    } else if (action === 'resubmit') {
      void (async () => {
        const ok = await resubmitVideoReview(video.id).catch(() => false);
        setNotice(ok ? text.review.resubmitted : text.review.resubmitFailed);
        await load();
      })();
    }
  };

  const submitAppeal = async (message: string) => {
    if (!appealFor) return;
    const ok = await appealVideoReview(appealFor, message).catch(() => false);
    setNotice(ok ? text.review.appealDialog.sent : text.review.appealDialog.failed);
    if (ok) setAppealFor(null);
    await load();
  };

  const actionHref = (action: VideoRowAction, video: StudioVideo): string | null => {
    const id = encodeURIComponent(video.id);
    if (action === 'edit' || action === 'schedule' || action === 'reschedule') return `${base}/${id}/edit`;
    if (action === 'analytics') return `${base}/${id}/analytics`;
    if (action === 'view') return watchHref(video.id);
    return null;
  };

  const filtered = Boolean(query.hasTitleSuggestion || query.q || query.category || query.language || query.visibility !== 'all' || query.type !== 'all' || query.duration !== 'all');
  const clearFilters = () => {
    setSearch('');
    update({ q: '', category: '', hasTitleSuggestion: undefined, language: '', visibility: 'all', type: 'all', duration: 'all' });
  };
  const dateFormat = dateTimeFormat(locale, { dateStyle: 'medium' });
  const numberFmt = numberFormat(locale);

  const canBulkEdit = can(role, 'video.edit');
  const canBulkDelete = can(role, 'video.delete');
  const canBulkPlaylists = can(role, 'playlist.manage');

  return (
    <div data-testid="studio-videos">
      <h1 className="sr-only">{t.studio.tabs.videos}</h1>
      <div role="status" aria-live="polite" className={notice ? 'mb-3 flex flex-wrap items-center gap-2 text-sm text-foreground' : 'sr-only'}>
        {notice && <span>{notice}</span>}
        {terms.reviewLink('studio-videos-review-terms')}
      </div>

      <div role="group" aria-label={text.statusLabel} className="mb-4 flex flex-wrap gap-2">
        {STATUSES.map((status) => (
          <Button
            key={status}
            variant={query.status === status ? 'default' : 'outline'}
            aria-pressed={query.status === status}
            onClick={() => update({ status })}
            data-testid={`studio-status-${status}`}
            className="min-h-11 whitespace-nowrap"
          >
            {text.statuses[status]}{counts ? ` (${numberFmt.format(counts[status])})` : ''}
          </Button>
        ))}
        {canBulkDelete && (
          <Button
            variant={showingDeleted ? 'default' : 'outline'}
            aria-pressed={showingDeleted}
            onClick={() => update({ status: 'deleted' })}
            data-testid="studio-status-deleted"
            className="min-h-11 whitespace-nowrap"
          >
            {text.trash.tab}
          </Button>
        )}
      </div>

      {showingDeleted ? (
        <DeletedVideos locale={locale} channelId={channelId} onChanged={() => void load()} />
      ) : (
      <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Input
          type="search"
          // auto only once there is text: an empty box follows the page, so the Arabic placeholder
          // sits at the start (right), not on the left (auto resolves an empty value to left to right)
          dir={search ? 'auto' : undefined}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={text.searchPlaceholder}
          aria-label={text.searchPlaceholder}
          data-testid="studio-videos-search"
          className="min-h-11 w-full md:w-64"
        />
        {recoveryTab && (
          <Button variant="outline" className="min-h-11 md:hidden" aria-expanded={showMobileFilters} aria-controls="studio-video-filters"
            onClick={() => setShowMobileFilters((shown) => !shown)}>
            {text.filters.expand}
          </Button>
        )}
        <div id="studio-video-filters" className={recoveryTab && !showMobileFilters ? 'hidden md:contents' : 'contents'}>
          <select aria-label={text.filters.visibility} className={selectClass} value={query.visibility} onChange={(e) => update({ visibility: e.target.value as VideosQuery['visibility'] })}>
            <option value="all">{text.filters.visibility}: {text.filters.any}</option>
            <option value="public">{text.filters.public}</option>
            <option value="private">{text.filters.private}</option>
          </select>
          <select aria-label={text.filters.type} className={selectClass} value={query.type} onChange={(e) => update({ type: e.target.value as VideosQuery['type'] })}>
            <option value="all">{text.filters.type}: {text.filters.any}</option>
            <option value="videos">{text.filters.videos}</option>
            <option value="shorts">{text.filters.shorts}</option>
          </select>
          <select aria-label={text.filters.duration} className={selectClass} value={query.duration} onChange={(e) => update({ duration: e.target.value as VideosQuery['duration'] })}>
            <option value="all">{text.filters.duration}: {text.filters.any}</option>
            <option value="short">{fillTemplate(locale, text.filters.short, { max: DURATION_FILTER_MINUTES.medium })}</option>
            <option value="medium">{fillTemplate(locale, text.filters.medium, { min: DURATION_FILTER_MINUTES.medium, max: DURATION_FILTER_MINUTES.long })}</option>
            <option value="long">{fillTemplate(locale, text.filters.long, { min: DURATION_FILTER_MINUTES.long })}</option>
          </select>
          <select aria-label={text.filters.category} className={selectClass} value={query.category} onChange={(e) => update({ category: e.target.value })}>
            <option value="">{text.filters.category}: {text.filters.any}</option>
            {pickerCategories(allCategories, query.category).map((category) => (
              <option key={category.value} value={category.value}>{category.label[locale === 'ar' ? 'ar' : 'en']}</option>
            ))}
          </select>
          <select aria-label={text.filters.language} className={selectClass} value={query.language} onChange={(e) => update({ language: e.target.value })}>
            <option value="">{text.filters.language}: {text.filters.any}</option>
            <option value="ar">العربية</option>
            <option value="en">English</option>
            <option value="ur">اردو</option>
            <option value="fr">Français</option>
          </select>
          <select aria-label={text.filters.sort} className={selectClass} value={query.sort} onChange={(e) => update({ sort: e.target.value as VideosQuery['sort'] })}>
            {(['newest', 'oldest', 'views', 'title'] as const).map((sort) => (
              <option key={sort} value={sort}>{text.filters[sort]}</option>
            ))}
          </select>
          {canBulkEdit && !showingCalendar && (
            <Button variant="outline" aria-pressed={!!query.hasTitleSuggestion} className="min-h-11" data-testid="studio-has-caption-title"
              onClick={() => update({ hasTitleSuggestion: query.hasTitleSuggestion ? undefined : 'true' })}>{captionText.filter}</Button>
          )}
          {canBulkEdit && !showingCalendar && (
            <Button variant="outline" className="min-h-11" disabled={selectingAll} data-testid="studio-select-caption-titles"
              onClick={() => void selectAllMatching(true)}>{selectingAll ? captionText.loading : captionText.select}</Button>
          )}
          {filtered && <Button variant="ghost" onClick={clearFilters} className="min-h-11">{text.filters.clear}</Button>}
        </div>
      </div>

      {query.status === 'scheduled' && (
        <div className="mb-4 space-y-3">
          <ViewSwitcher currentView={query.view} onViewChange={(view) => update({ view })} />
          {showingCalendar && (
            <CalendarControls
              currentDate={currentDate}
              viewType={query.calendarView}
              onViewTypeChange={(calendarView) => update({ calendarView })}
              onNavigatePrevious={() => setCurrentDate((date) => navigatePrevious(date, query.calendarView))}
              onNavigateNext={() => setCurrentDate((date) => navigateNext(date, query.calendarView))}
              onNavigateToday={() => setCurrentDate(new Date())}
            />
          )}
        </div>
      )}

      {canBulkEdit && (
        <BulkCaptionTitleDialog key={channelId} locale={locale} channelId={channelId} ids={captionTitleIds} labels={captionLabels}
          onClose={() => setCaptionTitleIds(null)} onChanged={() => { setSelected(new Set()); void load(); }} />
      )}

      {query.status === 'failed' && can(role, 'video.upload') && (
        items.some((video) => video.processingFailure?.recovery === 'process_again') || cursor || (filtered && !!counts?.failed)
      ) && (
        <Button variant="outline" className="mb-4 min-h-11 whitespace-normal text-start" onClick={() => setConfirmReprocess(true)} disabled={reprocessBusy} data-testid="studio-reprocess-all">
          {text.reprocess.processAll}
        </Button>
      )}

      {selected.size > 0 && (
        <div className="sticky bottom-0 z-10 mb-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-2 md:static" data-testid="studio-bulk-bar">
          <span className="text-sm font-medium">{text.bulk.selected.replace('{count}', numberFmt.format(selected.size))}</span>
          {canBulkEdit && <Button variant="outline" onClick={() => setBulkEditOpen(true)} disabled={overEditLimit} className="min-h-11" data-testid="studio-bulk-edit">{text.bulk.edit}</Button>}
          {canBulkEdit && !showingCalendar && <Button variant="outline" onClick={() => setCaptionTitleIds([...selected])} className="min-h-11" data-testid="studio-bulk-caption-titles">{captionText.action}</Button>}
          {can(role, 'playlist.manage') && <Button variant="outline" onClick={() => setBulkDialog('playlist')} disabled={overOtherLimit} className="min-h-11" data-testid="studio-bulk-playlist">{text.bulk.addToPlaylist}</Button>}
          {can(role, 'video.schedule') && bulkScheduleOn && <Button variant="outline" onClick={() => setBulkDialog('schedule')} data-testid="studio-bulk-schedule" disabled={overOtherLimit} className="min-h-11">{text.bulk.schedule}</Button>}
          {canBulkDelete && <Button variant="outline" onClick={() => setPendingDelete({ ids: [...selected] })} disabled={overOtherLimit} className="min-h-11" data-testid="studio-bulk-delete">{text.bulk.delete}</Button>}
          {allSelected && cursor && canBulkEdit && selected.size < MAX_BULK_EDIT_SELECTION && (
            <Button variant="ghost" onClick={() => void selectAllMatching()} disabled={selectingAll} className="min-h-11" data-testid="studio-select-all-matching">
              {selectingAll ? t.bulkEdit.loadingMatching : t.bulkEdit.selectAllMatching.replace('{count}', counts ? numberFmt.format(Math.min(counts[query.status as StudioVideoStatus] ?? 0, MAX_BULK_EDIT_SELECTION)) : '…')}
            </Button>
          )}
          <Button variant="ghost" onClick={() => setSelected(new Set())} className="min-h-11">{text.bulk.clear}</Button>
          {overOtherLimit && <span className="text-sm text-muted-foreground" data-testid="studio-bulk-other-limit">{t.bulkEdit.otherActionsLimit.replace('{max}', formatNumber(locale, MAX_BULK_SELECTION))}</span>}
          {overEditLimit && <span className="text-sm text-muted-foreground">{text.bulk.limit.replace('{max}', formatNumber(locale, MAX_BULK_EDIT_SELECTION))}</span>}
        </div>
      )}

      {failed ? (
        <div className="py-12 text-center">
          <p className="mb-3 text-foreground">{text.loadFailed}</p>
          <Button onClick={() => void load()}>{text.retry}</Button>
        </div>
      ) : loading ? (
        <div className="space-y-2" aria-busy="true" data-testid="studio-videos-loading">
          {[0, 1, 2, 3].map((row) => <Skeleton key={row} className="h-16 w-full" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="py-12 text-center" data-testid="studio-videos-empty">
          <p className="mb-3 text-muted-foreground">
            {filtered ? text.empty.filtered : query.status === 'scheduled' && !uploadOn ? text.empty.scheduledNoUpload : text.empty[query.status as StudioVideoStatus]}
          </p>
          {filtered ? (
            <div className="flex flex-wrap justify-center gap-2">
              {cursor && <Button variant="outline" onClick={() => void load(cursor)}>{text.loadMore}</Button>}
              <Button variant="outline" onClick={clearFilters}>{text.filters.clear}</Button>
            </div>
          ) : query.status === 'published' && uploadOn && can(role, 'video.upload') ? (
            <Button asChild>
              <Link href={studioUploadHref(locale, channelId)}>
                <UploadCloud aria-hidden="true" className="me-2 h-4 w-4" />
                {t.studio.upload}
              </Link>
            </Button>
          ) : null}
        </div>
      ) : showingCalendar ? (
        <ScheduledVideoCalendar
          videos={items}
          viewType={query.calendarView}
          currentDate={currentDate}
          onNavigate={(date: Date, _view: View) => setCurrentDate(date)}
          onEventClick={(id) => router.push(`${base}/${encodeURIComponent(id)}/edit`)}
        />
      ) : (
        <>
          {/* A long title wraps and clamps instead of widening the table past the page (#2260, like #2259) */}
          <table className="block w-full md:table" data-testid="studio-videos-table">
            <thead className="sr-only md:not-sr-only md:table-header-group">
              <tr className="border-b border-border text-start text-xs text-foreground">
                <th className="p-2">
                  <input type="checkbox" aria-label={text.selectAll} checked={allSelected} onChange={toggleAll} className="h-5 w-5" data-testid="studio-select-all" />
                </th>
                <th className="p-2 text-start font-medium">{text.columns.video}</th>
                <th className="p-2 text-start font-medium">{text.columns.date}</th>
                <th className="p-2 text-end font-medium">{text.columns.views}</th>
                <th className="p-2 text-end font-medium">{text.columns.comments}</th>
                <th className="p-2 text-end font-medium">{text.columns.likes}</th>
                <th className="p-2"><span className="sr-only">{text.columns.actions}</span></th>
              </tr>
            </thead>
            <tbody className="block md:table-row-group">
              {items.map((video) => {
                const actions = rowActions(query.status, role, video.isPublic !== false, video.failureKind ?? null, (video as StudioVideo & { review?: CreatorReviewView }).review?.appealUsed === true, uploadOn, !!video.premiere, video.processingFailure?.recovery);
                const issue = query.status === 'failed'
                  ? (video.processingFailure ? text.reprocess.reasons[video.processingFailure.reason] : uploadIssueText(video, t.upload.issue))
                  : null;
                const menuActions = actions.filter((action) => action !== 'processAgain' && action !== 'retryUpload');
                const edit = actionHref('edit', video);
                const shown = video.scheduledPublishDate && query.status === 'scheduled' ? video.scheduledPublishDate : video.dateCreated;
                return (
                  <tr key={video.id} data-testid="studio-video-row" className="mb-3 block rounded-md border border-border p-2 md:mb-0 md:table-row md:rounded-none md:border-0 md:border-b md:p-0">
                    <td className="block md:table-cell md:p-2">
                      <input
                        type="checkbox"
                        aria-label={text.selectVideo.replace('{title}', studioVideoTitle(video, locale))}
                        checked={selected.has(video.id)}
                        onChange={() => toggle(video.id)}
                        className="h-5 w-5"
                        data-testid="studio-video-select"
                        data-video-id={video.id}
                      />
                    </td>
                    <td className="block md:table-cell md:p-2">
                      <div className="flex items-center gap-3">
                        <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded bg-muted">
                          {video.thumbnailUrl?.trim() ? <Image src={video.thumbnailUrl} alt="" fill sizes="96px" className="object-cover" unoptimized /> : null}
                        </div>
                        <div className="min-w-0 flex-1">
                          {edit && actions.includes('edit') ? (
                            <Link href={edit} onClick={() => rememberListUrl(channelId, edit)} onMouseEnter={() => router.prefetch(edit)} onFocus={() => router.prefetch(edit)} dir="auto" className="line-clamp-2 w-fit max-w-full font-medium text-foreground [overflow-wrap:anywhere] hover:underline" data-testid="studio-video-title">{studioVideoTitle(video, locale)}</Link>
                          ) : (
                            <span dir="auto" className="line-clamp-2 w-fit max-w-full font-medium text-foreground [overflow-wrap:anywhere]" data-testid="studio-video-title">{studioVideoTitle(video, locale)}</span>
                          )}
                          <span className="mt-1 flex flex-wrap gap-1 text-xs text-muted-foreground">
                            {video.premiere && <Link href={studioLiveHref(locale, channelId, video.premiere.streamId)} className="rounded bg-muted px-1 underline" data-testid="studio-video-premiere">{video.premiere.startsAt ? t.studio.live.apps.premiereOn.replace('{date}', dateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(video.premiere.startsAt))) : t.studio.live.apps.premiere}</Link>}
                            {!video.premiere && video.isPublic === false && <span className="rounded bg-muted px-1" data-testid="studio-video-visibility">{video.isUnlisted ? text.badges.unlisted : text.badges.private}</span>}
                            {video.isLive && <span className="rounded bg-muted px-1">{text.badges.live}</span>}
                            {isShortOrFlag(video as never) && <span className="rounded bg-muted px-1">{text.badges.short}</span>}
                          </span>
                          {actions.includes('edit') && video.captionTitleReady && (
                            <span className="mt-1 block text-xs text-muted-foreground" data-testid="studio-title-ready">{hasOnlyPlaceholderTitles(video.title, video.titleLocalized) ? captionTitleText(locale).ready : captionText.bulkReady}</span>
                          )}
                          {issue && <span className="mt-1 block max-w-md text-xs text-muted-foreground" data-testid="studio-video-issue">{issue}</span>}
                          {query.status === 'processing' && video.studioTranscode && (
                            <span className="mt-1 block text-xs text-muted-foreground" data-testid="studio-video-transcode">
                              {text.reprocess[video.studioTranscode]}
                            </span>
                          )}
                          <ReviewLine review={(video as StudioVideo & { review?: CreatorReviewView }).review} queueMinutes={reviewQueueMinutes} />
                        </div>
                      </div>
                    </td>
                    <td className="block text-sm text-muted-foreground md:table-cell md:p-2">{video.scheduledPublishDate && query.status === 'scheduled' ? dateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(shown)) : dateFormat.format(new Date(shown))}</td>
                    <td className="inline-block pe-3 text-sm md:table-cell md:p-2 md:text-end"><span className="md:sr-only">{text.columns.views}: </span>{numberFmt.format(video.views ?? 0)}</td>
                    <td className="inline-block pe-3 text-sm md:table-cell md:p-2 md:text-end"><span className="md:sr-only">{text.columns.comments}: </span>{numberFmt.format(video.commentsCount ?? 0)}</td>
                    <td className="inline-block pe-3 text-sm md:table-cell md:p-2 md:text-end"><span className="md:sr-only">{text.columns.likes}: </span>{numberFmt.format(video.likesCount ?? 0)}</td>
                    <td className="inline-block align-middle md:table-cell md:p-2 md:text-end">
                      {actions.includes('processAgain') && (
                        <Button variant="outline" className="min-h-11 whitespace-normal" disabled={reprocessBusy} onClick={() => void reprocess(video.id)} data-testid="studio-video-reprocess">
                          {text.reprocess.processAgain}
                        </Button>
                      )}
                      {actions.includes('retryUpload') && (
                        <Button asChild variant="outline" className="min-h-11 whitespace-normal">
                          <Link href={studioReuploadHref(locale, channelId, video)} data-testid="studio-video-action-retryUpload">{text.actions.retryUpload}</Link>
                        </Button>
                      )}
                      {menuActions.length > 0 && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" className="h-11 w-11" aria-label={text.rowActions.replace('{title}', studioVideoTitle(video, locale))} data-testid="studio-video-actions">
                              <MoreVertical aria-hidden="true" className="h-5 w-5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {menuActions.map((action) => {
                              const href = actionHref(action, video);
                              return href ? (
                                <DropdownMenuItem key={action} asChild><Link data-testid={`studio-video-action-${action}`} href={href} onClick={() => { if (href.startsWith(base)) rememberListUrl(channelId, href); }}>{text.actions[action]}</Link></DropdownMenuItem>
                              ) : (
                                <DropdownMenuItem key={action} data-testid={`studio-video-action-${action}`} onSelect={() => onAction(action, video)}>{text.actions[action]}</DropdownMenuItem>
                              );
                            })}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {cursor && (
            <div className="mt-4 text-center">
              <Button variant="outline" onClick={() => void load(cursor)}>{text.loadMore}</Button>
            </div>
          )}
        </>
      )}
      </>
      )}

      <BulkEditPanel
        open={bulkEditOpen}
        onOpenChange={(open) => {
          setBulkEditOpen(open);
          if (!open) void load();
        }}
        videos={panelVideos}
        playlists={canBulkPlaylists ? { list: channelPlaylists.playlists, loading: channelPlaylists.loading, failed: channelPlaylists.failed, create: channelPlaylists.create } : null}
        knownTags={knownTags}
        selectedTags={panelTags}
        loadExistingTitles={loadExistingTitles}
      />
      <AddToPlaylistDialog
        open={bulkDialog === 'playlist'}
        onOpenChange={(open) => setBulkDialog(open ? 'playlist' : null)}
        channelId={channelId}
        videos={items.filter((video) => selected.has(video.id)).map(toPicked)}
      />
      <BulkScheduleDialog open={bulkScheduleOn && bulkDialog === 'schedule'} videoIds={[...selected]} onOpenChange={(open) => setBulkDialog(open ? 'schedule' : null)} onDone={finishBulk} />

      <AppealDialog open={appealFor !== null} onOpenChange={(open) => { if (!open) setAppealFor(null); }} onSubmit={submitAppeal} />

      <ConfirmDialog
        open={pendingDelete !== null}
        onResult={(confirmed) => { if (confirmed) void deleteConfirmed(); else setPendingDelete(null); }}
        title={pendingDelete && pendingDelete.ids.length > 1 ? fillTemplate(locale, text.confirmDelete.bulkTitle, { count: pendingDelete.ids.length }) : text.confirmDelete.title}
        description={fillTemplate(locale, text.confirmDelete.body, { days: restoreDays })}
        confirmLabel={text.confirmDelete.confirm}
        cancelLabel={text.confirmDelete.cancel}
        testId="studio-confirm-delete"
      />
      <ConfirmDialog
        open={confirmReprocess}
        onResult={(confirmed) => { setConfirmReprocess(false); if (confirmed) void reprocess(); }}
        title={text.reprocess.processAll}
        description={text.reprocess.confirmBody}
        confirmLabel={text.reprocess.processAll}
        danger={false}
        testId="studio-confirm-reprocess"
      />
      {terms.dialog}
    </div>
  );
}
