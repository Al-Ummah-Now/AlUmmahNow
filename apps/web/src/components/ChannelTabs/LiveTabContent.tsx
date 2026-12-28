'use client';

import React, { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { VideoGrid } from '@/components/VideoGrid';
import { LiveStreamCard } from '@/components/live-streaming/LiveStreamCard';
import { LiveStreamCardRTL } from '@/components/live-streaming/LiveStreamCard/rtl';
import { toLiveStreamCardModel } from '@/components/ChannelSections/sectionData';
import { useLanguage } from '@/hooks/useLanguage';
import { useCursorList } from '@/hooks/useCursorList';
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
 * Loaded as the viewer scrolls (useCursorList), and again when a stream starts or ends.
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
  const list = useCursorList<ChannelLiveItem>(`${channelId}:${viewer ?? ''}:${changes}`, fetchPage, 'channel live streams');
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
      ) : list.loading || list.items.length === 0 ? (
        <VideoGrid videos={[]} loading={list.loading} emptyMessage={t.explore.noLive} />
      ) : (
        <>
          <ul data-testid="channel-live-grid" role="list" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {list.items.map((item) => (
              <li key={item.id} className="min-w-0">
                <Card
                  stream={toLiveStreamCardModel(toChannelLiveStream(item), '', locale)}
                  showChannel={item.channelId !== channelId || !!item.collaborators?.length}
                  onPlay={() => router.push(`/${locale}/live/${encodeURIComponent(item.id)}`)}
                />
              </li>
            ))}
          </ul>
          <LoadMore hasMore={list.hasMore} loading={list.loadingMore} failed={list.moreFailed} onLoadMore={list.loadMore} />
        </>
      )}
    </div>
  );
}
