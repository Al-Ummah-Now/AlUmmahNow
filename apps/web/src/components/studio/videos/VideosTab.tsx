'use client';

import { bulkCaptionTitleText } from '@/lib/bulk-caption-title-text';
import { BulkCaptionTitleDialog } from './BulkCaptionTitleDialog';
import { bulkTranscribeText } from '@/lib/bulk-transcribe-text';
import { BulkTranscribeDialog } from './BulkTranscribeDialog';
import { captionTitleText } from '@/lib/caption-title-text';
import { refreshFeatures, useFeatures } from '@/hooks/useFeatures';
import { useVideoCategories } from '@/hooks/useVideoCategories';
import { pickerCategories } from '@/lib/api/categories';
import { activeVideoFilterCount, clearAllVideoFilters } from '@/lib/studio/filter-state';
import { VideosFilterBar } from './VideosFilterBar';
import { addressParams, writeAddress } from '@/lib/url/address-filters';
import { attentionHref } from '@/lib/studio/attention';
import { copyText } from '@/lib/share/copy';
import { shareLink } from '@/lib/share/short-link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import VideoThumbnail from '@/components/VideoThumbnail';
import Link from '@/components/common/AppLink';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle, AudioLines, CalendarClock, CheckCheck, ListChecks, ListPlus, MoreVertical, Pencil, Play, RefreshCw, Sparkles, Trash2, UploadCloud, X } from 'lucide-react';
import type { View } from 'react-big-calendar';
import { BULK_CAPTION_TITLE_LIMIT, hasOnlyPlaceholderTitles, type CreatorReviewView, type StudioReprocessOutcome, type StudioVideoStatus, dateTimeFormat, numberFormat, fillTemplate, formatNumber } from '@al-ummah/shared-types';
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
import { IconActionBar, IconActionButton, type IconAction } from '@/components/ui/IconActionBar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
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

const PAGE = 30;
const CALENDAR_PAGE = 100;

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
  const terms = useCreatorTermsPrompt<{ work: () => Promise<unknown>; success: string }>(({ work, success }) => run(work, success));
  const [pendingDelete, setPendingDelete] = useState<Pending>(null);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [captionTitleIds, setCaptionTitleIds] = useState<string[] | null>(null);
  /** `?transcribe=1`: opened from a video's Subtitles section */
  const [transcribeOpen, setTranscribeOpen] = useState(() => searchParams.get('transcribe') === '1');
  /** The videos it was opened for; null: the whole channel */
  const [transcribeIds, setTranscribeIds] = useState<string[] | null>(null);
  const openTranscribe = (ids: string[] | null) => { setTranscribeIds(ids); setTranscribeOpen(true); };
  const [bulkDialog, setBulkDialog] = useState<'playlist' | 'schedule' | null>(null);
  // Hidden when off: bulk scheduling only while features.bulkSchedule is on for this channel
  const { features } = useFeatures(channelId);
  const bulkScheduleOn = features.bulkSchedule;
  // Hidden when off: no upload invitation or Retry upload while features.upload is off
  const uploadOn = features.upload === true;
  const [currentDate, setCurrentDate] = useState(new Date());
  const [search, setSearch] = useState(query.q);

  const update = useCallback((changes: Partial<VideosQuery>) => {
    writeAddress(pathname, videosQueryString({ ...parseVideosQuery(addressParams()), ...changes }));
  }, [pathname]);

  const showingCalendar = query.status === 'scheduled' && query.view === 'calendar';
  const showingDeleted = query.status === 'deleted';
  const attentionView = query.status === 'needs_attention';
  /** All and Needs attention mix statuses: each row shows and acts as its own */
  const mixedView = attentionView || query.status === 'all';
  /** Rows list their reasons where the list is about problems: Needs attention and Has duplicates */
  const showReasons = attentionView || !!query.duplicates;
  const recoveryTab = query.status === 'failed' || query.status === 'processing';

  // Rows and counts from the API, cached (lib/studio/content-client.ts): a return to the
  // list shows the cached rows at once and revalidates in the background
  const queryClient = useQueryClient();
  // Any list with a video that is being processed follows it to its end, not only Processing and Failed
  const refreshEvery = (processing: boolean) => (recoveryTab || processing ? STUDIO_PROCESSING_REFRESH_MS : false);
  const listQuery = useInfiniteQuery({
    queryKey: studioListKey(channelId, `${queryKey}|${showingCalendar ? 'calendar' : 'list'}`),
    queryFn: ({ pageParam, signal }) => fetchContentPage(channelId, { ...query, view: undefined, calendarView: undefined, status: query.status, cursor: pageParam ?? undefined, limit: showingCalendar ? CALENDAR_PAGE : PAGE }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.cursor,
    enabled: !showingDeleted,
    staleTime: STUDIO_LIST_STALE_MS,
    refetchInterval: ({ state }) => refreshEvery(!!state.data?.pages.some((page) => page.items.some((item) => item.studioStatus === 'processing'))),
    retry: 1,
  });
  const countsQuery = useQuery({
    queryKey: studioCountsKey(channelId),
    queryFn: ({ signal }) => fetchContentCounts(channelId, signal),
    staleTime: STUDIO_LIST_STALE_MS,
    refetchInterval: ({ state }) => refreshEvery((state.data?.processing ?? 0) > 0),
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
        description: v.description,
        descriptionLocalized: v.descriptionLocalized,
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

  const filtered = Boolean(query.q) || activeVideoFilterCount(query) > 0;
  const clearFilters = () => {
    setSearch('');
    update(clearAllVideoFilters());
  };
  const dateFormat = dateTimeFormat(locale, { dateStyle: 'medium' });
  const numberFmt = numberFormat(locale);

  const canBulkEdit = can(role, 'video.edit');
  // Hidden when off: transcription follows the owner's plan and the captions switch
  const canTranscribe = canBulkEdit && features.captionsTranscribe === true;
  const closeTranscribe = () => {
    setTranscribeOpen(false);
    // The link's parameter goes too, or a reload would open it again
    if (searchParams.get('transcribe')) update({});
  };
  const canBulkDelete = can(role, 'video.delete');
  const canBulkPlaylists = can(role, 'playlist.manage');

  const otherLimit = t.bulkEdit.otherActionsLimit.replace('{max}', formatNumber(locale, MAX_BULK_SELECTION));
  const editLimit = text.bulk.limit.replace('{max}', formatNumber(locale, MAX_BULK_EDIT_SELECTION));
  /** Actions on a selection: shown without one too, so every action keeps its place */
  const needs = (over: boolean, limit: string) => (
    selected.size === 0 ? { disabled: true, hint: text.bulk.selectFirst } : over ? { disabled: true, hint: limit } : {});
  const canReprocessAll = query.status === 'failed' && can(role, 'video.upload')
    && (items.some((video) => video.processingFailure?.recovery === 'process_again') || !!cursor || (filtered && !!counts?.failed));
  // The page's video actions, in their one order
  const actions: IconAction[] = [
    ...(canBulkEdit ? [{ id: 'edit', icon: Pencil, label: text.bulk.edit, onSelect: () => setBulkEditOpen(true), testId: 'studio-bulk-edit', ...needs(overEditLimit, editLimit) }] : []),
    // With nothing selected, the whole channel
    ...(canTranscribe ? [{ id: 'transcribe', icon: AudioLines, label: bulkTranscribeText(locale).action, onSelect: () => openTranscribe(selected.size ? [...selected] : null), testId: 'studio-transcribe', ...(overEditLimit ? { disabled: true, hint: editLimit } : {}) }] : []),
    ...(canReprocessAll ? [{ id: 'reprocess', icon: RefreshCw, label: text.reprocess.processAll, onSelect: () => setConfirmReprocess(true), disabled: reprocessBusy, busy: reprocessBusy, testId: 'studio-reprocess-all' }] : []),
    ...(canBulkPlaylists ? [{ id: 'playlist', icon: ListPlus, label: text.bulk.addToPlaylist, onSelect: () => setBulkDialog('playlist'), testId: 'studio-bulk-playlist', ...needs(overOtherLimit, otherLimit) }] : []),
    ...(can(role, 'video.schedule') && bulkScheduleOn ? [{ id: 'schedule', icon: CalendarClock, label: text.bulk.schedule, onSelect: () => setBulkDialog('schedule'), testId: 'studio-bulk-schedule', ...needs(overOtherLimit, otherLimit) }] : []),
    ...(canBulkEdit && !showingCalendar ? [{ id: 'caption-titles', icon: Sparkles, label: captionText.action, onSelect: () => setCaptionTitleIds([...selected]), testId: 'studio-bulk-caption-titles', ...needs(false, '') }] : []),
    ...(canBulkDelete ? [{ id: 'delete', icon: Trash2, label: text.bulk.delete, onSelect: () => setPendingDelete({ ids: [...selected] }), testId: 'studio-bulk-delete', ...needs(overOtherLimit, otherLimit) }] : []),
  ];
  /** What changes the selection, beside its count */
  const selectors: IconAction[] = [
    ...(canBulkEdit && !showingCalendar && query.hasTitleSuggestion ? [{ id: 'select-suggested', icon: ListChecks, label: selectingAll ? captionText.loading : captionText.select, onSelect: () => void selectAllMatching(true), disabled: selectingAll, busy: selectingAll, testId: 'studio-select-caption-titles' }] : []),
    ...(selected.size > 0 && allSelected && cursor && canBulkEdit && selected.size < MAX_BULK_EDIT_SELECTION ? [{
      id: 'select-matching', icon: CheckCheck, onSelect: () => void selectAllMatching(), disabled: selectingAll, busy: selectingAll, testId: 'studio-select-all-matching',
      label: selectingAll ? t.bulkEdit.loadingMatching : t.bulkEdit.selectAllMatching.replace('{count}', counts ? numberFmt.format(Math.min(counts[query.status as StudioVideoStatus] ?? 0, MAX_BULK_EDIT_SELECTION)) : '…'),
    }] : []),
  ];

  return (
    <div data-testid="studio-videos">
      <h1 className="sr-only">{t.studio.tabs.videos}</h1>
      <div role="status" aria-live="polite" className={notice ? 'mb-3 flex flex-wrap items-center gap-2 text-sm text-foreground' : 'sr-only'}>
        {notice && <span>{notice}</span>}
        {terms.reviewLink('studio-videos-review-terms')}
      </div>

      <VideosFilterBar
        locale={locale}
        query={query}
        update={update}
        counts={counts}
        search={search}
        onSearch={setSearch}
        categories={pickerCategories(allCategories, query.category).map((category) => ({ value: category.value, label: category.label[locale === 'ar' ? 'ar' : 'en'] }))}
        canSeeTrash={canBulkDelete}
        canFilterTitleSuggestion={canBulkEdit && !showingCalendar}
      />

      {canTranscribe && !showingDeleted && (
        <BulkTranscribeDialog key={channelId} locale={locale} channelId={channelId} videoIds={transcribeIds} open={transcribeOpen} onClose={closeTranscribe}
          onFeatureOff={() => { closeTranscribe(); void refreshFeatures(channelId); }} />
      )}

      {showingDeleted ? (
        <DeletedVideos locale={locale} channelId={channelId} onChanged={() => void load()} />
      ) : (
      <>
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

      {(actions.length > 0 || selectors.length > 0 || selected.size > 0) && (
        <div className="mb-3">
          <IconActionBar label={text.bulk.toolbar} moreLabel={text.bulk.more} actions={actions} testId="studio-bulk-bar">
            {selected.size > 0 && <span className="shrink-0 text-sm font-medium" data-testid="studio-selected-count">{text.bulk.selected.replace('{count}', numberFmt.format(selected.size))}</span>}
            {(selectors.length > 0 || selected.size > 0) && (
              <div className="flex shrink-0 items-center gap-1">
                {selectors.map((action) => <IconActionButton key={action.id} action={action} />)}
                {selected.size > 0 && <IconActionButton action={{ id: 'clear', icon: X, label: text.bulk.clear, onSelect: () => setSelected(new Set()), testId: 'studio-bulk-clear' }} />}
              </div>
            )}
          </IconActionBar>
          {overOtherLimit && <p className="mt-1 text-sm text-muted-foreground" data-testid="studio-bulk-other-limit">{otherLimit}</p>}
          {overEditLimit && <p className="mt-1 text-sm text-muted-foreground">{editLimit}</p>}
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
            {filtered ? text.empty.filtered : query.status === 'scheduled' && !uploadOn ? text.empty.scheduledNoUpload : text.empty[query.status as StudioVideoStatus | 'all' | 'needs_attention']}
          </p>
          {filtered ? (
            <div className="flex flex-wrap justify-center gap-2">
              {cursor && <Button variant="outline" onClick={() => void load(cursor)}>{text.loadMore}</Button>}
              <Button variant="outline" onClick={clearFilters}>{text.filters.clear}</Button>
            </div>
          ) : (query.status === 'published' || query.status === 'all') && uploadOn && can(role, 'video.upload') ? (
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
          {/* Rows stack below lg: next to the Studio sidebar a 768px window leaves the six columns too narrow */}
          <table className="block w-full lg:table" data-testid="studio-videos-table">
            <thead className="sr-only lg:not-sr-only lg:table-header-group">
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
            <tbody className="block lg:table-row-group">
              {items.map((video) => {
                // All and Needs attention mix statuses: each row acts as the list its own status lives in
                const rowStatus = mixedView ? video.studioStatus : query.status;
                const actions = rowActions(rowStatus, role, video.isPublic !== false, video.failureKind ?? null, (video as StudioVideo & { review?: CreatorReviewView }).review?.appealUsed === true, uploadOn, !!video.premiere, video.processingFailure?.recovery);
                const issue = rowStatus === 'failed'
                  ? (video.processingFailure ? text.reprocess.reasons[video.processingFailure.reason] : uploadIssueText(video, t.upload.issue))
                  : null;
                const menuActions = actions.filter((action) => action !== 'processAgain' && action !== 'retryUpload');
                const edit = actionHref('edit', video);
                const shown = video.scheduledPublishDate && rowStatus === 'scheduled' ? video.scheduledPublishDate : video.dateCreated;
                return (
                  <tr key={video.id} data-testid="studio-video-row" className="mb-3 block rounded-md border border-border p-2 lg:mb-0 lg:table-row lg:rounded-none lg:border-0 lg:border-b lg:p-0">
                    <td className="block lg:table-cell lg:p-2">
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
                    <td className="block lg:table-cell lg:p-2">
                      {/* Larger text on a phone: less than 8rem beside the thumbnail, and the title goes under it */}
                      <div className="flex flex-wrap items-center gap-3 lg:flex-nowrap">
                        {/* No thumbnail, or one that fails to load: the placeholder tile, never the browser's broken image */}
                        {/* Fixed box: VideoThumbnail's wrapper is w-full and would otherwise take the title's width */}
                        <div className="h-14 w-24 shrink-0 overflow-hidden rounded" data-testid="studio-video-thumb">
                          <VideoThumbnail src={video.thumbnailUrl?.trim() || null} alt="" sizes="96px" className="h-full"
                            placeholder={<Play aria-hidden className="size-5 text-muted-foreground" />} />
                        </div>
                        <div className="min-w-0 flex-1 basis-32 lg:basis-0">
                          {edit && actions.includes('edit') ? (
                            <Link href={edit} onClick={() => rememberListUrl(channelId, edit)} onMouseEnter={() => router.prefetch(edit)} onFocus={() => router.prefetch(edit)} dir="auto" className="own-dir line-clamp-2 font-medium text-foreground [overflow-wrap:anywhere] hover:underline" data-testid="studio-video-title">{studioVideoTitle(video, locale)}</Link>
                          ) : (
                            <span dir="auto" className="own-dir line-clamp-2 font-medium text-foreground [overflow-wrap:anywhere]" data-testid="studio-video-title">{studioVideoTitle(video, locale)}</span>
                          )}
                          <span className="mt-1 flex flex-wrap gap-1 text-xs text-muted-foreground">
                            {mixedView && <span className="rounded bg-muted px-1 font-medium text-foreground" data-testid="studio-video-status">{text.statuses[video.studioStatus]}</span>}
                            {video.premiere && <Link href={studioLiveHref(locale, channelId, video.premiere.streamId)} className="rounded bg-muted px-1 underline" data-testid="studio-video-premiere">{video.premiere.startsAt ? t.studio.live.apps.premiereOn.replace('{date}', dateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(video.premiere.startsAt))) : t.studio.live.apps.premiere}</Link>}
                            {!video.premiere && video.isPublic === false && <span className="rounded bg-muted px-1" data-testid="studio-video-visibility">{video.isUnlisted ? text.badges.unlisted : text.badges.private}</span>}
                            {video.isLive && <span className="rounded bg-muted px-1">{text.badges.live}</span>}
                            {isShortOrFlag(video as never) && <span className="rounded bg-muted px-1">{text.badges.short}</span>}
                          </span>
                          {actions.includes('edit') && video.captionTitleReady && (
                            <span className="mt-1 block text-xs text-muted-foreground" data-testid="studio-title-ready">{hasOnlyPlaceholderTitles(video.title, video.titleLocalized) ? captionTitleText(locale).ready : captionText.bulkReady}</span>
                          )}
                          {showReasons && video.attention && video.attention.length > 0 && (
                            <ul aria-label={text.attention.label} className="mt-1.5 flex flex-wrap gap-1.5" data-testid="studio-video-attention">
                              {video.attention.map((reason) => (
                                <li key={reason}>
                                  <Link href={attentionHref(reason, locale, channelId, video.id, video.duplicateGroupId)} data-reason={reason}
                                    className="inline-flex min-h-6 items-center gap-1 rounded-full border border-[var(--fanous-color-primary-edge)] bg-[var(--m-control)] px-2 text-xs font-medium text-foreground hover:underline">
                                    <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
                                    {text.attention[reason]}
                                  </Link>
                                </li>
                              ))}
                            </ul>
                          )}
                          {issue && <span className="mt-1 block max-w-md text-xs text-muted-foreground" data-testid="studio-video-issue">{issue}</span>}
                          {rowStatus === 'processing' && video.studioTranscode && (
                            <span className="mt-1 block text-xs text-muted-foreground" data-testid="studio-video-transcode">
                              {text.reprocess[video.studioTranscode]}
                            </span>
                          )}
                          <ReviewLine review={(video as StudioVideo & { review?: CreatorReviewView }).review} queueMinutes={reviewQueueMinutes} />
                        </div>
                      </div>
                    </td>
                    <td className="block text-sm text-muted-foreground lg:table-cell lg:p-2">{video.scheduledPublishDate && rowStatus === 'scheduled' ? dateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(shown)) : dateFormat.format(new Date(shown))}</td>
                    <td className="inline-block pe-3 text-sm lg:table-cell lg:p-2 lg:text-end"><span className="lg:sr-only">{text.columns.views}: </span>{numberFmt.format(video.views ?? 0)}</td>
                    <td className="inline-block pe-3 text-sm lg:table-cell lg:p-2 lg:text-end"><span className="lg:sr-only">{text.columns.comments}: </span>{numberFmt.format(video.commentsCount ?? 0)}</td>
                    <td className="inline-block pe-3 text-sm lg:table-cell lg:p-2 lg:text-end"><span className="lg:sr-only">{text.columns.likes}: </span>{numberFmt.format(video.likesCount ?? 0)}</td>
                    <td className="inline-block align-middle lg:table-cell lg:p-2 lg:text-end">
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
                              const item = href ? (
                                <DropdownMenuItem key={action} asChild><Link data-testid={`studio-video-action-${action}`} href={href} onClick={() => { if (href.startsWith(base)) rememberListUrl(channelId, href); }}>{text.actions[action]}</Link></DropdownMenuItem>
                              ) : (
                                <DropdownMenuItem key={action} data-testid={`studio-video-action-${action}`} onSelect={() => onAction(action, video)}>{text.actions[action]}</DropdownMenuItem>
                              );
                              if (action !== 'edit' || !canTranscribe || rowStatus === 'failed') return item;
                              return [item, <DropdownMenuItem key="transcribe" data-testid="studio-video-action-transcribe" onSelect={() => openTranscribe([video.id])}>{bulkTranscribeText(locale).action}</DropdownMenuItem>];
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
        channelId={channelId}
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
