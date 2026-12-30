'use client';

import React, { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { VideoGrid } from '@/components/VideoGrid';
import { LiveStreamCard } from '@/components/live-streaming/LiveStreamCard';
import { LiveStreamCardRTL } from '@/components/live-streaming/LiveStreamCard/rtl';
import { toLiveStreamCardModel } from '@/components/ChannelSections/sectionData';
import { useLanguage } from '@/hooks/useLanguage';
import { useCursorList } from '@/hooks/useCursorList';
import { useSteadyList } from '@/hooks/useSteadyList';
import { LiveOver } from '@/components/live/LiveOver';
import { useChannelLiveChanges, useViewerId } from '@/hooks/useChannelLiveNow';
import { getChannelLiveStreams } from '@/lib/api/channels';
import { toChannelLiveStream, type ChannelLiveItem } from '@/lib/live/channel-live';
import { LoadMore } from './LoadMore';

const PAGE_SIZE = 24;

interface LiveTabContentProps {
  channelId: string;
}

/**
 * The channel's streams in the server's order: live now, upcoming, then past ones with a recording.
 * Loaded as the viewer scrolls (useCursorList), and again when a stream starts or ends, without moving what is on
 * the page (useSteadyList).
 */
export function LiveTabContent({ channelId }: LiveTabContentProps) {
  const { t, locale, isRTL } = useLanguage();
  const router = useRouter();
  const changes = useChannelLiveChanges(channelId);
  const viewer = useViewerId();
  const fetchPage = useCallback(async (cursor: string | undefined) => {
    const page = await getChannelLiveStreams(channelId, { limit: PAGE_SIZE, cursor });
    // The API helper answers null on any failure
    if (!page) throw new Error('channel live streams unavailable');
    return page;
  }, [channelId]);
  const key = `${channelId}:${viewer ?? ''}`;
  const list = useCursorList<ChannelLiveItem>(key, fetchPage, 'channel live streams', undefined, changes);
  const known = !list.loading && !list.failed;
  const { grid, places } = useSteadyList<ChannelLiveItem, HTMLUListElement>(known ? list.items : undefined, { scope: key });
  const Card = isRTL ? LiveStreamCardRTL : LiveStreamCard;

  return (
    <div role="tabpanel" id="tabpanel-live" data-testid="tabpanel-live" aria-labelledby="tab-live">
      {list.failed ? (
        <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center text-[var(--fanous-color-text-secondary)]">
          <p>{t.common.error}</p>
          <button type="button" onClick={list.retry} className="rounded-full border border-border px-5 py-2 text-sm font-semibold text-[var(--fanous-color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fanous-color-primary)]">
            {t.common.retry}
          </button>
        </div>
      ) : list.loading || places.length === 0 ? (
        <VideoGrid videos={[]} loading={list.loading} emptyMessage={t.explore.noLive} />
      ) : (
        <>
          <ul ref={grid} data-testid="channel-live-grid" role="list" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {places.map(({ id, item, space }) => item ? (
              <li key={id} className="min-w-0">
                <Card
                  stream={toLiveStreamCardModel(toChannelLiveStream(item), '', locale)}
                  showChannel={item.channelId !== channelId || !!item.collaborators?.length}
                  onPlay={() => router.push(`/${locale}/live/${encodeURIComponent(id)}`)}
                />
              </li>
            ) : (
              <li key={id} className="grid place-items-center" style={{ minHeight: space }}><LiveOver /></li>
            ))}
          </ul>
          <LoadMore hasMore={list.hasMore} loading={list.loadingMore} failed={list.moreFailed} onLoadMore={list.loadMore} />
        </>
      )}
    </div>
  );
}
