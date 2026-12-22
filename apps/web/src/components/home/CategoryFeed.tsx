'use client';

/**
 * One category's videos on Home, in place of the hero, the rails and the full list (Epic 29.11, #372): the
 * category's ranked list (GET /api/videos/sections/by-category), best first. Mounted per category (its key).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Film } from 'lucide-react';
import { fillTemplate, type VideoObject } from '@al-ummah/shared-types';
import VideoCardLTR from '@/components/videoCard/index';
import VideoCardRTL from '@/components/videoCard/rtl/index';
import { useSuggestions } from '@/components/not-interested/NotInterestedProvider';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useLanguage } from '@/hooks/useLanguage';
import { getCategoryVideos, type VideoSectionResponse } from '@/lib/api/sections';
import { HOME_CATEGORY_LIMIT } from '@/lib/home/category';
import { logger } from '@/lib/logger-client';
import { HOME_GRID, HomeGridPlaceholder, HomeLoadMore, cardLoading } from './HomeGrid';

interface CategoryFeedProps {
  category: string;
  /** The category's name in the page language */
  name: string;
  /** Its first page, when the server read it */
  initialPage?: VideoSectionResponse;
  onShowAll: () => void;
}

export function CategoryFeed({ category, name, initialPage, onShowAll }: CategoryFeedProps) {
  const { t, lang, isRTL } = useLanguage();
  const VideoCard = isRTL ? VideoCardRTL : VideoCardLTR;
  const { filter: filterBlocked } = useViewerBlocks();
  const { filter } = useSuggestions();
  const [videos, setVideos] = useState<VideoObject[]>(() => initialPage?.data ?? []);
  const [cursor, setCursor] = useState<string | null>(() => initialPage?.cursor || null);
  const [loading, setLoading] = useState(!initialPage);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (from: string | null) => {
    setLoading(true);
    setFailed(false);
    const page = await getCategoryVideos(category, { limit: HOME_CATEGORY_LIMIT, ...(from ? { cursor: from } : {}) }).catch((error: unknown) => {
      logger.warn('[CategoryFeed] Loading failed', { category, error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    // `degraded`: the API could not read the list and answered an empty one
    if (!page || page.metadata?.degraded) setFailed(true);
    else {
      setVideos((shown) => {
        const seen = new Set(shown.map((v) => v.id));
        return [...shown, ...page.data.filter((v) => !seen.has(v.id))];
      });
      setCursor(page.cursor || null);
    }
    setLoading(false);
  }, [category]);

  const started = useRef(!!initialPage);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load(null);
  }, [load]);

  const shown = filter(filterBlocked(videos, (v) => ({ channelId: v.channelId })));
  // Everything read so far is hidden for this viewer, and there is more: read on instead of showing nothing
  const readOn = !loading && !failed && shown.length === 0 && cursor !== null;
  useEffect(() => {
    if (readOn) void load(cursor);
  }, [readOn, load, cursor]);

  return (
    <section aria-labelledby="home-category" data-testid="home-category" data-category={category}>
      <h1 id="home-category" className="home-h street-plate text-2xl font-bold text-[var(--fanous-color-text-primary)] mb-4">{name}</h1>
      {shown.length > 0 ? (
        <div data-testid="video-grid" className={HOME_GRID}>
          {shown.map((video, index) => (
            <VideoCard key={video.id} {...video} imageLoading={cardLoading(index, false)} />
          ))}
        </div>
      ) : loading || readOn ? (
        <HomeGridPlaceholder />
      ) : !failed ? (
        <div data-testid="home-category-empty" className="c empty">
          <Film aria-hidden="true" />
          <h2 className="text-lg font-bold">{fillTemplate(lang, t.homeFeed.emptyTitle, { category: name })}</h2>
          <p>{t.homeFeed.emptyBody}</p>
          <button type="button" className="b b-secondary" onClick={onShowAll}>{t.homeFeed.emptyAction}</button>
        </div>
      ) : null}
      {failed && (
        <div role="alert" data-testid="home-category-failed" className="c empty mt-4">
          <AlertCircle aria-hidden="true" />
          <p>{t.video.homeLoadFailed}</p>
          <button type="button" className="b b-secondary" onClick={() => void load(cursor)}>{t.common.retry}</button>
        </div>
      )}
      {shown.length > 0 && !failed && (cursor || loading) && <HomeLoadMore onClick={() => void load(cursor)} loading={loading} disabled={loading} />}
    </section>
  );
}
