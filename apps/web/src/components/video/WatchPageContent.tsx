'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { Player } from "video.js";
import Link from '@/components/common/AppLink';
import { Ban, Edit, Flag, MoreHorizontal, VideoOff } from "lucide-react";
import { logger } from '@/lib/logger-client';
import { keepDocumentTitle } from '@/lib/seo/document-title';
import VideoPlayer from "@/components/VideoPagePlayer/index";
import VideoPlayerRTL from "@/components/VideoPagePlayer/rtl/index";
import { useWatchAd, WatchAd } from "@/components/ads/AdSlot";
import RelatedVideosSection from "@/components/related/index";
import RelatedVideosSectionRTL from "@/components/related/rtl/index";
import { MAIN_CONTENT_ID, VIDEO_PLAYER_ID, COMMENTS_ID } from "@/components/SkipLinks";
import CommentsSection from "@/components/commentsSection/index";
import CommentsSectionRTL from "@/components/commentsSection/rtl/index";
import ReportContentButton from "@/components/moderation/ReportContentButton";
import { VideoMetricsDisplay } from "@/components/videoMetrics/VideoMetricsDisplay";
import SaveToPlaylist from "@/components/SaveToPlaylist";
import SaveToPlaylistRTL from "@/components/SaveToPlaylist/rtl";
import { WatchLaterButton } from "@/components/library/WatchLaterButton";
import { DownloadVideoButton, isWatchDownloadAvailable } from "@/components/video/DownloadVideoButton";
import ShareDialog from "@/components/video/ShareDialog";
import { MenuButton } from "@/components/common/MenuButton";
import { useActionRowFit } from "@/hooks/useActionRowFit";
import { parseTime } from "@/lib/embed/params";
import { PlayerOptions, isVideoUnavailable } from "@/components/VideoPagePlayer/interface";
import { VideoDetails } from "@/components/VideoPagePlayer/VideoDetails";
import { VideoProcessingState } from "@/components/video/VideoProcessingState";
import { playerChannelHref, playerChannelName } from "@/lib/video/player-channel";
import { removeUnwantedChars } from "@/lib/utility";
import { fetchVideoById } from "@/lib/api/videos";
import { useRelatedVideos } from "@/hooks/useRelatedVideos";
import { useAuth } from "@/components/AuthProvider/authContext";
import { useViewerBlocks } from "@/components/viewer-blocks/ViewerBlocksProvider";
import { blockNames } from "@/lib/viewer-blocks/store";
import { WatchSources } from "./WatchSources";
import { ShortSourceAttribution } from "./ShortSourceAttribution";
import { useFeatures } from "@/hooks/useFeatures";
import { useLanguage } from "@/hooks/useLanguage";
import { useAccountContext } from "@/hooks/multiAccountContext";
import { isOwnContent } from "@/lib/own-content";
import { can, getLocalizedValue } from "@al-ummah/shared-types";
import { enableWatchPageFeatures, getPlayerUi, subscribePlayerUi, updatePlayerUi } from "@/lib/video/player-ui";
import { CommentsSkeleton, WatchDetailsSkeleton } from "@/components/video/WatchPageSkeleton";
import { PlaylistPane } from "@/components/video/PlaylistPane";
import { usePlaylistPlayback } from "@/hooks/usePlaylistPlayback";
import { useViewerTranslation } from "@/hooks/useViewerTranslation";
import { shareableList } from "@/lib/playlists/playback";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { clearAutoplayIntent, hasAutoplayIntent, isAutoAdvance, requestAutoplay } from "@/lib/video/autoplay-intent";
import { pickUpNext, recordWatched, watchedThisSession } from "@/lib/video/up-next";
import { useAutoplaySetting } from "@/hooks/useAutoplaySetting";
import { navigateOrLoad } from "@/lib/navigation/navigate-or-load";
import { channelLabel } from '@/lib/channel-name';
import { creditNames } from '@/lib/collaborations/credit';
import { WatchMetaDetail, WatchMetaSummary } from '@/components/VideoDate';
import { ShortStage } from "@/components/shorts/ShortStage";
import { OpenInAppBar } from "@/components/open-in-app/OpenInAppBar";
import { useShortsMoves } from "@/components/shorts/useShortsMoves";
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';

/** The list a share link carries: public playlists only, never the viewer's WL / LL (spec 2.4) */
function shareListOf(list: string | null, index: number | null): { id: string; index: number | null } | null {
  const id = shareableList(list);
  return id ? { id, index } : null;
}

/**
 * Details of a video about to play (the next item, up next), fetched ahead so a seamless next
 * swaps the source as soon as it is pressed. Taken once: a later visit fetches fresh details.
 */
const preloaded = new Map<string, Promise<PlayerOptions | undefined>>();
function preloadVideo(id: string): void {
  if (!preloaded.has(id)) preloaded.set(id, fetchVideoById(id).catch(() => undefined));
}
function loadVideo(id: string): Promise<PlayerOptions | undefined> {
  const ahead = preloaded.get(id);
  preloaded.delete(id);
  return ahead ? ahead.then((v) => v ?? fetchVideoById(id)) : fetchVideoById(id);
}
/** How long a video plays before the next one's details are fetched */
const PRELOAD_AFTER_MS = 5_000;

type VideoState =
  | { status: 'loading' }
  | { status: 'ready'; video: PlayerOptions }
  | { status: 'notFound' };

/**
 * Watch page body shared by /[locale]/video/[id] and the legacy
 * /[locale]/video?vid= route, so both render the same player, actions,
 * comments and related videos (LTR or RTL variants by language).
 */
/**
 * `skeleton` is the server's details placeholder (filled in with the video's
 * title and poster when known); without one a plain placeholder is shown.
 * `short`: the Shorts player (components/shorts/ShortStage.tsx) around the same parts.
 */
export default function WatchPageContent({ videoId, skeleton, short = false }: { videoId: string; skeleton?: React.ReactNode; short?: boolean }) {
  const [state, setState] = useState<VideoState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // Started alongside the video details, not after them
  const { videos: fetchedRelated, status: relatedStatus, retry: retryRelated } = useRelatedVideos(videoId, !short);
  const { user } = useAuth();
  // Blocked channels never come up next nor in the list beside the player (wiki AUN-VIEWER-BLOCKS)
  const { filter: filterBlocked, index: blockIndex, requestBlock } = useViewerBlocks();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- blockIndex stands for filterBlocked
  const relatedVideos = useMemo(() => filterBlocked(fetchedRelated, (v) => ({ channelId: v.channelId })), [fetchedRelated, blockIndex]);
  const { t, lang, isRTL } = useLanguage();
  const blockText = useViewerBlocksText();
  // ?t=754 / ?t=12m34s starts the video there (share links "at current time")
  const searchParams = useSearchParams();
  const startTime = parseTime(searchParams?.get('t')) ?? undefined;
  const playerRef = useRef<Player | null>(null);
  const handlePlayerReady = useCallback((player: Player) => {
    playerRef.current = player;
    // The Shorts player starts with the focus on play (wiki AUN-FEED-RANKING §10.5), unless the viewer has it elsewhere
    if (!short) return;
    const focusPlay = () => {
      const holder = document.activeElement;
      // The large play button keeps the focus for a moment after it is gone
      if ((holder !== document.body && !holder?.classList.contains('vjs-big-play-button')) || player.isDisposed()) return;
      // The bar's button is there once it has played, the large one until then
      const buttons = player.el()?.querySelectorAll<HTMLElement>('.vjs-play-control,.vjs-big-play-button') ?? [];
      [...buttons].find((el) => el.getClientRects().length)?.focus({ preventScroll: true });
    };
    focusPlay();
    player.one('playing', focusPlay);
  }, [short]);
  const getCurrentTime = useCallback(() => {
    const player = playerRef.current;
    if (!player || player.isDisposed()) return 0;
    return player.currentTime() || 0;
  }, []);

  const Comments = isRTL ? CommentsSectionRTL : CommentsSection;
  const Player = isRTL ? VideoPlayerRTL : VideoPlayer;
  const SaveToPlaylistControl = isRTL ? SaveToPlaylistRTL : SaveToPlaylist;
  // "Up next" (the owner's "auto play like youtube"): the first related video of the same format
  // (long to long, Short to Short) not yet watched in this session, shown first in the list
  const current = state.status === 'ready' ? state.video : null;
  const isCurrentVideo = current?.id === videoId;
  const currentShort = current?.isShort;
  const currentWidth = current?.width;
  const currentHeight = current?.height;
  const currentDuration = current?.duration;
  const { next, ordered: related } = useMemo(
    () => pickUpNext({ id: videoId, isShort: currentShort, width: currentWidth, height: currentHeight, duration: typeof currentDuration === 'number' ? currentDuration : undefined }, relatedVideos, watchedThisSession()),
    [videoId, relatedVideos, currentShort, currentWidth, currentHeight, currentDuration],
  );
  useEffect(() => recordWatched(videoId), [videoId]);

  // Theatre, mini player and up next belong to the watch page (docs/specs/VIDEO-PLAYER.md section 5)
  const router = useRouter();
  // The router is read through a ref so the up-next entry depends only on the next video itself:
  // a new router or related-array identity must not republish it (each publish re-renders this page)
  const routerRef = useRef(router);
  routerRef.current = router;
  // Report lives in the action row's "more" menu; its dialog is opened from there or from the player's settings
  const [reportOpen, setReportOpen] = useState(false);
  // The Shorts player has the comments in a sheet; a link to them (#comments) opens it
  const [commentsOpen, setCommentsOpen] = useState(false);
  useEffect(() => {
    if (!short) return undefined;
    const open = () => {
      if (window.location.hash === `#${COMMENTS_ID}`) setCommentsOpen(true);
    };
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, [short]);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  useEffect(() => setDownloadError(null), [videoId]);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const { theatre } = useSyncExternalStore(subscribePlayerUi, getPlayerUi, getPlayerUi);
  useEffect(() => enableWatchPageFeatures({ short }), [short]);
  const nextId = next?.id;
  const nextTitle = next?.title;
  const nextChannel = creditNames(next, lang);
  const nextThumbnail = next?.thumbnail;
  // Playlist playback (docs/specs/PLAYLIST-PLAYBACK.md): with a list in the URL, up next is the
  // list's next item and the related video never follows the list
  const playback = usePlaylistPlayback(videoId, lang, { replace: short });
  const moves = useShortsMoves(videoId, lang, short, playback);
  const shortUpNext = moves.upNext;
  const playlistUpNext = playback.upNext;
  const playlistReplay = playback.replayList;
  // Autoplay: a usable list in the URL, or an in-app advance asked for it (never a plain link, D3)
  const autoplayIntent = useMemo(() => short || !!playback.list || hasAutoplayIntent(videoId), [short, videoId, playback.list]);
  // Started by the countdown, not the viewer: counted as an autoplayed view
  const autoplayedView = useMemo(() => isAutoAdvance(videoId), [videoId]);
  // "Autoplay next" follows the signed-in viewer's account across devices
  useAutoplaySetting(user?.id);
  const suggestions = related.slice(1, 3);
  const suggestionKey = suggestions.map((v) => v.id).join(',');
  useEffect(() => clearAutoplayIntent(videoId), [videoId]);
  useEffect(() => {
    // While navigating to a new video (loadVideo in flight), the player still holds the previous
    // video: clear upNext until the new video loads so a previous EndScreen cannot skip it (#1623).
    if (!isCurrentVideo) {
      updatePlayerUi({ upNext: null, replayList: null, suggestions: [] });
      return;
    }
    if (short) {
      updatePlayerUi({ upNext: shortUpNext, replayList: null, suggestions: [] });
      return;
    }
    if (playback.active) {
      updatePlayerUi({ upNext: playlistUpNext, replayList: playlistReplay, suggestions: [] });
      return;
    }
    const goTo = (id: string, auto = false) => {
      requestAutoplay(id, { auto });
      navigateOrLoad((href) => routerRef.current.push(href), `/${lang}/video/${encodeURIComponent(id)}`);
    };
    updatePlayerUi({
      replayList: null,
      upNext: nextId
        ? {
            title: nextTitle ?? '',
            channel: nextChannel,
            thumbnail: nextThumbnail,
            go: (opts) => goTo(nextId, opts?.auto === true),
          }
        : null,
      suggestions: suggestions.map((v) => ({ id: v.id, title: getLocalizedValue(v.titleLocalized, v.title, lang), channel: creditNames(v, lang), thumbnail: v.thumbnail, go: () => goTo(v.id) })),
    });
    // suggestionKey stands for the suggestions (a new array each render)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCurrentVideo, short, shortUpNext, playback.active, playlistUpNext, playlistReplay, nextId, nextTitle, nextChannel, nextThumbnail, lang, suggestionKey]);
  useEffect(() => {
    updatePlayerUi({
      reportProblem: () => setReportOpen(true),
    });
  }, []);
  // Preload what plays next: its details (so the swap starts at once) and, in a playlist, its
  // stream manifest (the URL the API chose for it), once this video has played a few seconds
  const preloadId = short ? moves.nextId : playback.active ? playback.nextVideo?.id ?? null : nextId ?? null;
  const preloadManifest = playback.active ? playback.nextVideo?.playUrl ?? null : null;
  useEffect(() => {
    if (!preloadId) return undefined;
    let link: HTMLLinkElement | null = null;
    const timer = window.setTimeout(() => {
      preloadVideo(preloadId);
      if (preloadManifest) {
        link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'fetch';
        link.crossOrigin = 'anonymous';
        link.href = preloadManifest;
        document.head.appendChild(link);
      }
    }, PRELOAD_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      link?.remove();
    };
  }, [preloadId, preloadManifest]);
  // One pane, placed by width: the side column from lg (the related column), else under the player
  const wide = useMediaQuery('(min-width: 1024px)');
  const renderPane = (slot: 'side' | 'below') =>
    playback.active && playback.list && (slot === 'side') === wide ? (
      <PlaylistPane
        queue={playback.queue}
        listId={playback.list}
        loop={playback.loop}
        shuffle={playback.shuffle}
        collapsed={playback.collapsed}
        canPrevious={playback.canPrevious}
        canNext={playback.canNext}
        onToggleLoop={playback.toggleLoop}
        onToggleShuffle={playback.toggleShuffle}
        onToggleCollapsed={playback.toggleCollapsed}
        onPrevious={playback.previous}
        onNext={playback.next}
        onPlay={playback.play}
        hrefFor={playback.hrefFor}
      />
    ) : null;
  // Nothing related (the list may also have held only this video): the shelf is hidden, never an error (#1552)
  const shelfStatus = relatedStatus === 'loaded' && related.length === 0 ? 'empty' : relatedStatus;
  const renderRelated = (keyPrefix: string) =>
    isRTL
      ? <RelatedVideosSectionRTL relatedVideos={related} status={shelfStatus} onRetry={retryRelated} />
      : <RelatedVideosSection relatedVideos={related} keyPrefix={keyPrefix} status={shelfStatus} onRetry={retryRelated} />;
  const sidePane = renderPane('side');
  const hasSide = !!sidePane || shelfStatus !== 'empty';

  useEffect(() => {
    let cancelled = false;
    // Seamless next (the watch layout keeps this page and its player): the last video stays on
    // screen until the next one's details arrive, then the player swaps its source in place.
    // Only a first load (or after "not found") shows the skeleton.
    setState((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }));
    // In the Shorts player a lost connection reads as a Short that did not load, with a way to try again
    loadVideo(videoId).catch((error: unknown) => { if (short) return undefined; throw error; }).then((details) => {
      if (cancelled) return;
      // A Short only its owner or a signed-in viewer may see: the server, which asks without the account, left it on /video
      if (details?.isShort && !short) {
        preloaded.set(videoId, Promise.resolve(details));
        routerRef.current.replace(`/${lang}/shorts/${encodeURIComponent(videoId)}${window.location.search}${window.location.hash}`);
        return;
      }
      if (!details) logger.warn('[WatchPage] Video not found or not viewable', { videoId });
      setState(details ? { status: 'ready', video: details } : { status: 'notFound' });
    });
    return () => {
      cancelled = true;
    };
  }, [videoId, short, lang, attempt]);

  const videoDetails = current;
  // Never beside a Short; beside which videos the server decides (docs/features/ads.md)
  const pageAd = useWatchAd(short ? null : videoDetails);
  // The tab title follows the video shown. /video/[id] sets it from the server's metadata too; the
  // legacy /video?vid= route has none, and either way it must not lag behind a seamless next.
  const shownTitle = videoDetails && isCurrentVideo ? getLocalizedValue(videoDetails.titleLocalized, videoDetails.title, lang) : null;
  // The router applies a route's metadata after its own commit, which can land after this effect
  // (the legacy route's default title): keepDocumentTitle puts the video's title back then
  useEffect(() => (shownTitle ? keepDocumentTitle(document, shownTitle) : undefined), [shownTitle]);
  // A processing video swaps in the player once its check sees it ready
  const handleProcessed = useCallback((fresh: PlayerOptions) => setState({ status: 'ready', video: fresh }), []);
  // By the channel, not only the uploader: an import or a teammate may have uploaded it
  const viewerChannels = useAccountContext()?.user?.channels;
  const isOwnVideo = isOwnContent({ id: user?.id, channels: viewerChannels }, { userId: videoDetails?.userId, channelId: videoDetails?.channelId });
  const canEditVideo = !!user && (videoDetails?.channelId
    ? can(viewerChannels?.find((channel) => channel.id === videoDetails.channelId)?.role, 'video.edit')
    : isOwnVideo);
  const detailsLocale = isRTL ? 'ar' : lang;
  const detailsChannelName = videoDetails ? playerChannelName(videoDetails, detailsLocale) : '';
  const blockChannel = () => {
    if (videoDetails?.channelId) void requestBlock({ kind: 'channel', id: videoDetails.channelId, name: detailsChannelName || channelLabel(videoDetails, lang), names: blockNames(videoDetails.channelName, videoDetails.channelNameLocalized) });
  };
  const { features: watchFeatures } = useFeatures(videoDetails?.channelId ?? null);
  const canShowDownload =
    Boolean(user) &&
    isCurrentVideo &&
    watchFeatures.offlineDownloads === true &&
    isWatchDownloadAvailable(videoDetails);
  // One line of actions at every width: labels drop to icons, then the comment pill goes
  useActionRowFit(actionsRef, [videoDetails?.id, !!user, isOwnVideo, canEditVideo, canShowDownload, lang]);

  if (state.status === 'notFound' && !short) {
    return (
      <main
        id={MAIN_CONTENT_ID}
        className="flex flex-1 flex-col items-center justify-center p-8"
        dir={isRTL ? 'rtl' : 'ltr'}
        data-testid="video-not-found"
      >
        <div className="text-center" role="alert">
          <VideoOff className="w-16 h-16 text-gray-400 mx-auto mb-4" aria-hidden="true" />
          <h1 className="text-2xl font-bold mb-2">{t.video.videoNotFound}</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-6">{t.video.videoNotFoundDescription}</p>
          <Link href={`/${lang}`} className="text-blue-700 dark:text-blue-400 hover:underline">
            {t.navigation.home}
          </Link>
        </div>
      </main>
    );
  }

  // The page's parts, the same on the watch page and in the Shorts player
  const title = videoDetails ? getLocalizedValue(videoDetails.titleLocalized, videoDetails.title, lang) : '';
  // "Open in app" only for what anyone with the address can watch
  const inApp = !!videoDetails && !isVideoUnavailable(videoDetails) && (videoDetails.isPublic !== false || videoDetails.isUnlisted === true);
  const player = videoDetails && (isVideoUnavailable(videoDetails) ? (
    <>
      <VideoProcessingState video={videoDetails} isOwner={isOwnVideo} onReady={handleProcessed} />
      <VideoDetails
        title={getLocalizedValue(videoDetails.titleLocalized, videoDetails.title, detailsLocale)}
        channelName={detailsChannelName}
        channelHref={playerChannelHref(detailsLocale, videoDetails)}
        options={videoDetails}
        avatarAlt={isRTL ? (t.a11y?.channelAvatar?.replace('{channel}', removeUnwantedChars(detailsChannelName)) ?? '') : undefined}
      />
    </>
  ) : (
    <Player
      options={videoDetails}
      startTime={startTime}
      onPlayerReady={handlePlayerReady}
      autoplayIntent={autoplayIntent}
      autoplayedView={autoplayedView}
      offerResume={playback.active}
      below={inApp && !short && <OpenInAppBar target={{ kind: 'video', id: videoDetails.id }} player={playerRef} place="player" />}
    />
  ));
  const metrics = videoDetails && (
    <VideoMetricsDisplay
      key={videoDetails.id}
      videoId={videoDetails.id}
      channelId={videoDetails.channelId || undefined}
      initialViewCount={parseInt(videoDetails.views?.replace(/[^\d]/g, '') || '0')}
      initialLikesCount={videoDetails.likesCount || 0}
      initialCommentsCount={videoDetails.commentsCount || 0}
      likes={videoDetails.likes}
      onComments={short ? () => setCommentsOpen(true) : undefined}
      onMetricsUpdate={(metrics) => {
        logger.debug('[WatchPage] Video metrics updated', { metrics });
      }}
    />
  );
  const share = videoDetails && (
    <ShareDialog
      videoId={videoDetails.id}
      title={title}
      lang={lang === 'ar' ? 'ar' : 'en'}
      getCurrentTime={getCurrentTime}
      list={playback.active ? shareListOf(playback.list, playback.queue.items.find((i) => i.position === playback.queue.position)?.index ?? null) : null}
    />
  );
  const download = videoDetails && user && isCurrentVideo && (
    <DownloadVideoButton
      key={videoDetails.id}
      videoId={videoDetails.id}
      channelId={videoDetails.channelId}
      allowDownloads={videoDetails.allowDownloads}
      isPublic={videoDetails.isPublic}
      isUnlisted={videoDetails.isUnlisted}
      isLive={videoDetails.isLive}
      contentUrl={videoDetails.contentUrl}
      onError={setDownloadError}
    />
  );
  const downloadFailed = isCurrentVideo && downloadError && (
    <div
      role="alert"
      data-testid="watch-download-error"
      className="watch-download-error mt-2 w-full rounded-lg border border-s-4 border-[var(--fanous-color-error-fill)] bg-[color-mix(in_srgb,var(--fanous-color-error-fill)_14%,var(--fanous-color-surface))] px-4 py-2.5 text-sm text-[var(--fanous-color-error-text)]"
    >
      {downloadError}
    </div>
  );
  const report = videoDetails && !isOwnVideo && (
    <ReportContentButton
      hideTrigger
      open={reportOpen}
      onOpenChange={setReportOpen}
      contentType="video"
      contentId={videoDetails.id}
      contentTitle={title}
    />
  );
  const about = videoDetails && (
    <>
      <ShortSourceAttribution source={videoDetails.sourceVideo} />
      <details className="watch-desc aun-start-text" open={false}>
        {/* Like the cards (YouTube style): views • relative time; the exact count and what the date
            is on hover or focus, and in full when expanded */}
        <WatchMetaSummary video={videoDetails} views={videoDetails.views} lang={lang} describedById="watch-meta-tip" />
        <WatchMetaDetail video={videoDetails} views={videoDetails.views} lang={lang} />
        <WatchDescription video={videoDetails} lang={lang} />
      </details>
      <WatchSources sources={videoDetails.captionSources} lang={lang} enabled={watchFeatures.playerCredits} />
    </>
  );
  const comments = videoDetails ? (
    <Comments
      key={videoDetails.id}
      videoId={videoDetails.id}
      videoOwnerId={videoDetails?.userId}
      videoChannelId={videoDetails?.channelId}
      user={user}
    />
  ) : <CommentsSkeleton />;

  if (short) {
    return (
      <ShortStage
        id={videoId}
        lang={lang}
        title={title}
        player={player}
        skeleton={skeleton}
        playerRef={playerRef}
        inApp={videoDetails ? inApp : state.status !== 'notFound'}
        moves={moves}
        retry={state.status === 'notFound' ? () => setAttempt((n) => n + 1) : undefined}
        actions={<>{metrics}{share}</>}
        more={{
          report: !videoDetails || isOwnVideo ? undefined : user ? () => setReportOpen(true) : `/${lang}/report?type=video&id=${encodeURIComponent(videoDetails.id)}`,
          block: !isOwnVideo && videoDetails?.channelId ? blockChannel : undefined,
          canSave: !!user,
          edit: canEditVideo && videoDetails ? `/${lang}/studio/video/${videoDetails.id}/edit` : undefined,
        }}
        commentsOpen={commentsOpen}
        onCommentsOpenChange={setCommentsOpen}
        about={<>{about}{user && videoDetails && <div className="short-keep"><WatchLaterButton videoId={videoDetails.id} />{download}</div>}{downloadFailed}</>}
        comments={comments}
      >
        {report}
      </ShortStage>
    );
  }

  return (
    // Below lg the related list stacks under the video (never beside it: at
    // tablet widths a side column squeezed the player to half the page). From lg
    // the player column takes what the side column leaves; the side column is
    // 300-402px of compact rows (thumbnail beside text).
    <main id={MAIN_CONTENT_ID} className="flex flex-1 flex-col overflow-hidden" dir={isRTL ? 'rtl' : 'ltr'} data-theatre={theatre || undefined}>
      {/* No clipping on the columns: <main> (overflow-hidden) already keeps wide content from scrolling the page
          sideways, and min-w-0 lets the player column shrink. A clip here cut the cards' glow at the cards' own
          edges into a hard-edged box (overflow-clip-margin only applies when both axes clip). */}
      <div className={`flex flex-col ${theatre ? '' : 'lg:flex-row'} gap-4 p-4 w-full mt-0 lg:mt-0`} data-theatre={theatre || undefined} data-testid="watch-layout">
        {/* The width is set here, not left over by the side column: the page can be drawn before that column has arrived,
            and the player was then full width for a moment */}
        <div className={`flex flex-col w-full min-w-0 ${theatre ? '' : hasSide ? 'lg:flex-none lg:w-[calc(100%-1rem-clamp(300px,30%,402px))]' : 'lg:flex-1'}`} data-testid="watch-primary">
          {!videoDetails && <div data-testid="watch-skeleton" className="watch-skeleton w-full">{skeleton ?? <WatchDetailsSkeleton />}</div>}
          {videoDetails && (
            <div className="flex flex-col w-full mt-0 items-center">
              <section id={VIDEO_PLAYER_ID} className="w-full" tabIndex={-1}>
                {player}
              </section>

              <div className="watch-actions" ref={actionsRef} data-testid="watch-actions">
                {metrics}
                {share}
                  {user && <WatchLaterButton videoId={videoDetails.id} />}
                  {user && <SaveToPlaylistControl videoId={videoDetails.id} />}
                  {download}
                  {canEditVideo && (
                    <Link
                      href={`/${lang}/studio/video/${videoDetails.id}/edit`}
                      data-testid="video-owner-edit-link"
                      title={t.video.editVideo}
                    >
                      <Edit size={20} aria-hidden="true" />
                      <span className="wa-label">{t.video.editVideo}</span>
                    </Link>
                  )}
                  {!isOwnVideo && (user || videoDetails.channelId) && (
                    <MenuButton
                      label={t.a11y.moreVideoActions}
                      testId="watch-more-button"
                      items={[
                        ...(user ? [{
                          id: 'report',
                          label: t.reportContent.report,
                          icon: <Flag className="h-4 w-4" />,
                          testId: 'watch-more-report',
                          onSelect: () => setReportOpen(true),
                        }] : []),
                        // Signed out too: the list is kept on this device until sign-in
                        ...(videoDetails.channelId ? [{
                          id: 'block-channel',
                          label: blockText.blockChannel,
                          icon: <Ban className="h-4 w-4" />,
                          testId: 'watch-more-block-channel',
                          onSelect: blockChannel,
                        }] : []),
                      ]}
                    >
                      <MoreHorizontal aria-hidden="true" />
                    </MenuButton>
                  )}
              </div>
              {downloadFailed}
              {report}
              {about}
            </div>
          )}

          {/* Below lg the playlist pane sits under the player, above the comments */}
          <div className="w-full mt-4 empty:hidden">{renderPane('below')}</div>
          {videoDetails && !(wide && hasSide) && <WatchAd page={pageAd} videoId={videoDetails.id} />}

          <div className="flex flex-col w-full mt-6 gap-6">
            <div id={COMMENTS_ID} tabIndex={-1} className="w-full max-w-4xl mx-auto px-4">
              {comments}
            </div>
          </div>
        </div>

        {/* Not a scroll box either (it has no height of its own, so overflow-auto only clipped): the
            clip cut the related card's glow at the column's top and outer edge (re-audit 7).
            With nothing to hold (no playlist pane, no related videos) the column goes and the player takes the width (#1552) */}
        {hasSide && (
          <div className={`hidden lg:block min-w-0 ${theatre ? 'lg:w-full' : 'lg:flex-none lg:w-[clamp(300px,30%,402px)]'} pt-4`} data-testid="watch-secondary">
            {sidePane}
            {videoDetails && wide && <WatchAd page={pageAd} videoId={videoDetails.id} side={!theatre} early={relatedStatus === 'loading'} />}
            {renderRelated("t_")}
          </div>
        )}
      </div>

      {shelfStatus !== 'empty' && (
        <div className="block lg:hidden w-full min-w-0 mt-4 px-4" data-testid="watch-secondary-below">
          {renderRelated("b_")}
        </div>
      )}
    </main>
  );
}

/** The description, or its machine translation while the title shows one (same "Show original" choice). */
function WatchDescription({ video, lang }: { video: { id: string; title: string; titleLocalized?: Record<string, string>; description?: string | null }; lang: string }) {
  const viewer = useViewerTranslation(video, lang);
  const translated = viewer.showing ? viewer.translation!.description : null;
  if (translated) return <p className="own-dir" lang={viewer.translation!.lang} dir="auto" data-machine-translation="true">{translated}</p>;
  // The creator’s own words take their own direction (an English description on the Arabic page ends on the right)
  return video.description ? <p className="own-dir" dir="auto">{video.description}</p> : null;
}
