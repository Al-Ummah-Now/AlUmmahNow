'use client';

/** Every Short as tall cards, newest first, more as the viewer scrolls (wiki AUN-FEED-RANKING §10.2, SH7). */
import { useCallback } from 'react';
import type { VideoObject } from '@al-ummah/shared-types';
import { LoadMore } from '@/components/ChannelTabs/LoadMore';
import { SuggestionSurface, useSuggestions } from '@/components/not-interested/NotInterestedProvider';
import { VideoGrid } from '@/components/VideoGrid';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useCursorList, type CursorPage } from '@/hooks/useCursorList';
import { useLanguage } from '@/hooks/useLanguage';
import { getShortsPage } from '@/lib/api/shorts';
import { useKeptList } from './useKeptList';

function ShortsList({ initialPage }: { initialPage?: CursorPage<VideoObject> }) {
  const { t, dir } = useLanguage();
  const { filter } = useViewerBlocks();
  const { filter: filterSuggestions } = useSuggestions();
  const fetchPage = useCallback(async (cursor: string | undefined) => {
    const page = await getShortsPage(cursor);
    if (!page) throw new Error('shorts unavailable');
    return page;
  }, []);
  const kept = useKeptList('all', initialPage);
  const list = useCursorList<VideoObject>('all', fetchPage, 'shorts', kept.initialPage);
  const shown = filterSuggestions(filter(list.items, (v) => ({ channelId: v.channelId })));
  return (
    <main dir={dir} className="w-full p-4" data-testid="all-shorts" onClickCapture={kept.onClickCapture(list)}>
      <h1 className="home-h street-plate mb-4 text-2xl font-bold text-[var(--fanous-color-text-primary)]">{t.rails.shorts}</h1>
      {list.failed ? (
        <div role="alert" className="c empty">
          <p>{t.common.error}</p>
          <button type="button" className="b b-secondary" onClick={list.retry}>{t.common.retry}</button>
        </div>
      ) : (
        <>
          {/* A page of nothing but blocked channels: the next one is on its way */}
          <VideoGrid videos={shown} loading={list.loading || (shown.length === 0 && list.hasMore && !list.moreFailed)} emptyMessage={t.video.noVideosAvailable} leading tall />
          <LoadMore hasMore={list.hasMore} loading={list.loadingMore} failed={list.moreFailed} onLoadMore={list.loadMore} />
        </>
      )}
    </main>
  );
}

export function AllShorts(props: { initialPage?: CursorPage<VideoObject> }) {
  return (
    <SuggestionSurface>
      <ShortsList {...props} />
    </SuggestionSurface>
  );
}
