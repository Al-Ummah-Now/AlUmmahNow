'use client';

import { logger } from '@/lib/logger-client';
import React, { useState, useEffect, useRef, useCallback } from "react";
import { VideoObject } from "@/interfaces";
import VideoCardLTR from "@/components/videoCard/index";
import VideoCardRTL from "@/components/videoCard/rtl/index";
import { useQueryState } from "nuqs";
import type { VideoSectionResponse } from "@/lib/api/sections";
import type { WebVideoCategory } from "@/lib/api/categories";
import { useViewerCategories } from "@/hooks/useVideoCategories";
import { HOME_CATEGORY_PARAM } from "@/lib/home/category";
import { fetchVideosWithPagination } from "@/lib/api/videos";
import { getNextVideosCursor } from "./videos/VideosPageClient";
import { useOptionalMultiAccount } from "@/hooks/useMultiAccount";
import { useLanguage } from "@/hooks/useLanguage";
import { LibraryRow } from "@/components/home/LibraryRow";
import type { HomeLibraryCard } from "@/lib/home/library-row";
import { HomeHero, HomeHeroPlaceholder } from "@/components/ThemeDemo/HomeHero";
import { pickHomeFeatured } from "@/lib/video/hero";
import type { PaginationResponse } from "@/lib/api/types";
import { mergeFresh } from "@/lib/ssr/merge-fresh";
import { SignInBanner } from "@/components/home/SignInBanner";
import { HomeLiveNow } from "@/components/live/LiveNowRow";
import { HomeRails } from "@/components/home/HomeRails";
import { CategoryChips } from "@/components/home/CategoryChips";
import { CategoryFeed } from "@/components/home/CategoryFeed";
import { HOME_GRID, HomeGridPlaceholder, HomeLoadMore, cardLoading } from "@/components/home/HomeGrid";
import { SuggestionSurface, useSuggestions } from "@/components/not-interested/NotInterestedProvider";
import { PrayerStrip } from "@/components/islamic/PrayerStrip";
import { RamadanRail } from "@/components/islamic/RamadanRail";
import { getHomeRails } from "@/lib/api/discovery-home";
import { getHomeShorts } from "@/lib/api/shorts";
import { getFeatured } from "@/lib/api/featured";
import { useViewerBlocks } from "@/components/viewer-blocks/ViewerBlocksProvider";
import type { OnAirStream } from "@/lib/live/on-air";
import type { HomeRail } from "@/lib/discovery/home-rails";
import Link from "@/components/common/AppLink";
import { AlertCircle, ChevronRight, Compass, Film } from "lucide-react";

interface HomePageClientProps {
  /**
   * The first page of videos, read on the server (page.tsx) so the HTML carries the hero and the
   * cards. Missing when the API was slow or down: the page then fetches it after hydration.
   */
  initialPage?: PaginationResponse<VideoObject>;
  /** The server dropped an image only the viewer may see: reload the first page after hydration */
  initialPartial?: boolean;
  /**
   * The ranked rails (wiki E07 "Discovery ranking"), read on the server in the page language. Missing
   * when the API was slow or down: the page then fetches them after hydration.
   */
  initialRails?: HomeRail[];
  /** The server dropped an image in the rails: reload them after hydration */
  initialRailsPartial?: boolean;
  /** The newest Shorts for their row, read on the server. Missing when the API was slow or down: the page then asks after hydration */
  initialShorts?: VideoObject[];
  /** Who is live, as a visitor sees it, read on the server. Missing when the API was slow or down: the row asks itself */
  initialOnAir?: OnAirStream[];
  /** The server dropped an image of a live card: the row asks again after hydration */
  initialOnAirPartial?: boolean;
  /**
   * The featured video (wiki AUN-FEED-RANKING §3: an admin's pin for this viewer, else the automatic
   * pick), read on the server. null: no public video qualifies. Missing when the API was slow or
   * down, or its image only the viewer may see: the page then asks after hydration.
   */
  initialFeatured?: VideoObject | null;
  /**
   * The signed-in viewer's "Your library" cards, read on the server (page.tsx) so the row is in the
   * first HTML paint with zero layout shift. An empty array means the server confirmed nothing to
   * show (signed out or empty lists). Omitted only when the server timed out or failed: the fallback
   * then mounts below the feed so its late arrival never shifts content above the fold.
   */
  initialLibrary?: HomeLibraryCard[];
  /** The server dropped a signed thumbnail on a library card: refresh thumbnails in place after hydration */
  initialLibraryPartial?: boolean;
  /** Which signed-in user `initialLibrary` belongs to */
  initialLibraryUserId?: string | null;
  /** The categories for the chips; missing when the server could not read them (they show once the browser has). Empty: hidden from viewers */
  initialCategories?: WebVideoCategory[];
  /** The first page of the category in the URL (`?category=`), read on the server */
  initialCategoryPage?: { category: string; page: VideoSectionResponse };
}

const HomePage: React.FC<HomePageClientProps> = ({
  initialPage,
  initialPartial = false,
  initialRails,
  initialRailsPartial = false,
  initialShorts,
  initialOnAir,
  initialOnAirPartial,
  initialFeatured,
  initialLibrary,
  initialLibraryPartial = false,
  initialLibraryUserId,
  initialCategories,
  initialCategoryPage,
}) => {
  const { t, isRTL, lang } = useLanguage();
  const [rails, setRails] = useState<HomeRail[]>(() => initialRails ?? []);
  const [railsPending, setRailsPending] = useState(initialRails === undefined);
  const [shorts, setShorts] = useState<VideoObject[]>(() => initialShorts ?? []);
  const [shortsPending, setShortsPending] = useState(initialShorts === undefined);
  // undefined while unknown; null when the API answered that nothing qualifies, or could not be read
  const [featuredVideo, setFeaturedVideo] = useState<VideoObject | null | undefined>(initialFeatured);
  const [featuredFailed, setFeaturedFailed] = useState(false);
  const session = useOptionalMultiAccount();
  const actingChannelId = session?.user?.channel?.id;
  const viewerKey = JSON.stringify([session?.user?.id, actingChannelId, lang]);
  const serverLibraryReady = initialLibrary !== undefined;
  const { active, pending: categoriesPending } = useViewerCategories();
  const categories = initialCategories ?? active;
  // In the URL, so a picked category can be shared and Back returns to the one before
  const [categoryParam, setCategoryParam] = useQueryState(HOME_CATEGORY_PARAM, { shallow: true, history: 'push' });
  const category = categories.find((c) => c.value === categoryParam) ?? null;
  const [videos, setVideos] = useState<VideoObject[]>(() => initialPage?.data ?? []);
  const [_cursor, setCursor] = useQueryState("cursor", { shallow: true });
  const [nextCursor, setNextCursor] = useState<string | null>(() => (initialPage ? getNextVideosCursor(initialPage) : null));
  // Without a server page it starts true: the first page is fetched on mount, and rendering the
  // placeholders from the first paint avoids a layout shift
  const [loading, setLoading] = useState(!initialPage);
  // The first page could not be read (API down or slow): a retry instead of an empty grid
  const [failed, setFailed] = useState(false);
  const [isCollapsed, _setIsCollapsed] = useState(true);

  // Select VideoCard component based on locale
  const VideoCard = isRTL ? VideoCardRTL : VideoCardLTR;

  // Prevent duplicate initial fetch (none at all when the server sent the first page)
  const hasInitialFetch = useRef(!!initialPage);

  const fetchVideos = useCallback(async (cursor: string | null) => {
    setLoading(true);
    setFailed(false);
    try {
      // A non-Flight response can be a transient gateway page. Retry only this read,
      // once, with the same cursor. Missing action IDs have a separate skew signal.
      const data = await fetchVideosWithPagination(cursor, 'video').catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'An unexpected response was received from the server.') throw error;
        return fetchVideosWithPagination(cursor, 'video');
      });

      if (!data) {
        logger.error("Failed to fetch videos");
        setFailed(true);
        return;
      }

      // Append new videos to the existing list, avoiding duplicates
      setVideos((prevVideos) => {
        const existingIds = new Set(prevVideos.map(video => video.id));
        const newVideos = data.data.filter(video => !existingIds.has(video.id));
        return [...prevVideos, ...newVideos];
      });
      // GET /api/videos returns a top-level `cursor` ("" when there are no more pages)
      setNextCursor(getNextVideosCursor(data));
    } catch (error) {
      logger.error("Error fetching videos:", error);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  // Fresh copies (signed images included) of the server's first page, when it had to drop some
  const refreshed = useRef(false);
  useEffect(() => {
    if (!initialPartial || refreshed.current) return;
    refreshed.current = true;
    fetchVideosWithPagination(null, 'video')
      .then((page) => {
        if (page?.data) setVideos((shown) => mergeFresh(shown, page.data));
      })
      .catch((error) => logger.warn('VideosPage: refreshing the first page failed', { error }));
  }, [initialPartial]);

  useEffect(() => {
    // Prevent duplicate initial fetch
    if (hasInitialFetch.current) {
      logger.debug('VideosPage: Skipping duplicate initial fetch');
      return;
    }

    logger.debug('VideosPage: Performing initial fetch');
    hasInitialFetch.current = true;
    fetchVideos(null);
  }, [fetchVideos]);

  // The rails when the server could not read them (or dropped an image only the viewer may see)
  const railsLoaded = useRef(!!initialRails && !initialRailsPartial);
  useEffect(() => {
    if (railsLoaded.current) return;
    railsLoaded.current = true;
    getHomeRails(lang === 'ar' ? 'ar' : 'en')
      .then((fresh) => {
        if (fresh) setRails(fresh);
      })
      .catch((error) => logger.warn('VideosPage: loading the home rails failed', { error }))
      .finally(() => setRailsPending(false));
  }, [lang]);

  // The Shorts likewise, once Home itself is shown (not a category). When they cannot be read there is no row and no message
  const shortsLoaded = useRef(!!initialShorts);
  const onHome = !category;
  useEffect(() => {
    if (!onHome || shortsLoaded.current) return;
    shortsLoaded.current = true;
    getHomeShorts()
      .then((fresh) => {
        if (fresh) setShorts(fresh);
      })
      .catch((error) => logger.warn('VideosPage: loading the Shorts failed', { error }))
      .finally(() => setShortsPending(false));
  }, [onHome]);

  // The featured video when the server could not read it (or dropped an image only the viewer may see)
  // The multi-account provider hydrates after the server pick. Associate that pick with
  // the first resolved session so signed-in viewers also keep their server-rendered hero.
  const initialViewer = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (initialFeatured !== undefined && session?.loading && initialViewer.current === undefined) return;
    if (initialViewer.current === undefined) initialViewer.current = viewerKey;
    if (viewerKey !== initialViewer.current) initialViewer.current = null;
    if (initialViewer.current && initialFeatured !== undefined) {
      setFeaturedVideo(initialFeatured);
      setFeaturedFailed(false);
      return;
    }
    let live = true;
    setFeaturedVideo(undefined);
    setFeaturedFailed(false);
    getFeatured('home', lang === 'ar' ? 'ar' : 'en')
      .then((result) => {
        if (!live) return;
        if (result) setFeaturedVideo(result.video);
        else setFeaturedFailed(true);
      })
      .catch((error) => {
        if (!live) return;
        logger.warn('VideosPage: loading the featured video failed', { error });
        setFeaturedFailed(true);
      });
    return () => { live = false; };
  }, [lang, viewerKey, initialFeatured, session?.loading]);

  // The admin's pin or the automatic pick; when the API failed, a ready landscape video from the list (lib/video/hero.ts)
  // A blocked channel's video is never the hero (wiki AUN-VIEWER-BLOCKS), nor one the viewer is not interested
  // in (Epic 29.11): the grid's pick takes its place
  const { isChannelBlocked, filter: filterBlocked } = useViewerBlocks();
  const { isHidden, filter: filterSuggestions } = useSuggestions();
  const shownVideos = filterSuggestions(filterBlocked(videos, (v) => ({ channelId: v.channelId })));
  const pinned = featuredVideo && (isChannelBlocked(featuredVideo.channelId) || isHidden(featuredVideo.id)) ? null : featuredVideo;
  const featured = pinned ?? ((featuredFailed || featuredVideo) && !session?.loading ? pickHomeFeatured(actingChannelId ? shownVideos.filter(v => v.channelId !== actingChannelId) : shownVideos) : undefined);
  const featuredPending = featuredVideo === undefined && !featuredFailed;

  // Every video read so far is hidden for this viewer, and there are more: read on instead of showing nothing
  const readOn = !loading && !failed && shownVideos.length === 0 && nextCursor !== null;
  useEffect(() => {
    if (readOn) void fetchVideos(nextCursor);
  }, [readOn, fetchVideos, nextCursor]);

  // The empty Home stays as it is: no row of Shorts over it
  const noVideos = !loading && !failed && !readOn && shownVideos.length === 0 && rails.length === 0;

  const handleNextPage = () => {
    if (nextCursor) {
      setCursor(nextCursor); // Update the cursor in the query state
      fetchVideos(nextCursor); // Fetch the next page of videos
    }
  };

  return (
        <main
          className={`flex flex-col p-4 w-full transition-all duration-300 ${
            isCollapsed ? (isRTL ? "md:pr-20" : "md:pl-20") : (isRTL ? "md:pr-56" : "md:pl-56")
          }`}
          style={{ direction: isRTL ? "rtl" : "ltr" }}
        >
{/* Islamic features (wiki E21): only with the viewer's own switch on and a city chosen */}
<PrayerStrip />
{/* Signed-out visitors only, decided on the server (no flash for the signed-in) */}
<SignInBanner />
<CategoryChips categories={categories} pending={!initialCategories && categoriesPending} picked={category?.value ?? null} onPick={(value) => void setCategoryParam(value)} />
{category ? (
  <CategoryFeed
    key={category.value}
    category={category.value}
    name={lang === 'ar' ? category.label.ar : category.label.en}
    initialPage={initialCategoryPage?.category === category.value ? initialCategoryPage.page : undefined}
    onShowAll={() => void setCategoryParam(null)}
  />
) : (
<>
<HomeLiveNow initial={initialOnAir} initialPartial={initialOnAirPartial} />
{serverLibraryReady && (
  <LibraryRow
    initialCards={initialLibrary}
    initialPartial={initialLibraryPartial}
    initialUserId={initialLibraryUserId}
  />
)}
{featured ? <HomeHero video={featured} late={featured !== initialFeatured} /> : (featuredPending || ((loading || readOn) && shownVideos.length === 0)) && <HomeHeroPlaceholder />}
<RamadanRail />
<HomeRails rails={rails} pending={railsPending} shorts={noVideos ? undefined : shorts} shortsPending={!noVideos && shortsPending} />
<div className="mb-4 mt-[var(--fanous-spacing-xl)] flex items-center justify-between gap-3">
  <h1 className="home-h !mt-0 street-plate text-2xl font-bold text-[var(--fanous-color-text-primary)]">{t.video.videos}</h1>
  {/* On a phone Explore is not in the tab bar */}
  <Link href={`/${lang}/explore`} className="hr-all sm:hidden" data-testid="home-explore">{t.navigation.explore}<ChevronRight aria-hidden="true" /></Link>
</div>
          {(loading || readOn) && shownVideos.length === 0 ? (
            <HomeGridPlaceholder />
          ) : shownVideos.length === 0 && failed ? (
            // The first page failed: say so and offer a retry (never a blank page)
            <div role="alert" data-testid="home-load-failed" className="c empty">
              <AlertCircle aria-hidden="true" />
              <p>{t.video.homeLoadFailed}</p>
              <button type="button" className="b b-secondary" onClick={() => fetchVideos(null)}>{t.common.retry}</button>
            </div>
          ) : shownVideos.length === 0 ? (
            // No public videos yet (#1629, no hollow pages): what will appear here and where to go
            // meanwhile. No upload invitation: uploading depends on the creator tier.
            <div data-testid="home-empty" className="c empty">
              <Film aria-hidden="true" />
              <h4>{t.video.homeEmptyTitle}</h4>
              <p>{t.video.homeEmptyBody}</p>
              <Link href={`/${lang}/explore`} className="b b-secondary" data-testid="home-empty-explore">
                <Compass aria-hidden="true" />
                {t.video.homeEmptyAction}
              </Link>
            </div>
          ) : (
            <div data-testid="video-grid" className={HOME_GRID}>
              {shownVideos.map((video, index) => (
                <VideoCard key={video.id} {...video} imageLoading={cardLoading(index, !!featured, railsPending || rails.length > 0)} />
              ))}
            </div>
          )}
          {/* Only when there is a next page (or one is loading). Rendered always, it sat under the
              6-card placeholder and jumped up into view when a short first page replaced it:
              CLS 0.38 on a phone (release spec home-hero, QA 2026-11-12). */}
          {shownVideos.length > 0 && (nextCursor || loading) && (
            <HomeLoadMore onClick={handleNextPage} loading={loading} disabled={!nextCursor || loading} />
          )}
          {/* Server library timed out or failed: mount the client fallback below the feed so its late arrival never shifts content above the fold (CLS 0) */}
          {!serverLibraryReady && <LibraryRow />}
</>
)}
        </main>
  );
};

export default function HomePageClient(props: HomePageClientProps) {
  return (
    <SuggestionSurface>
      <HomePage {...props} />
    </SuggestionSurface>
  );
}
