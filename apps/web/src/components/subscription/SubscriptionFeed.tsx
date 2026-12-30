'use client';
import { fillTemplate, formatTime } from '@al-ummah/shared-types';
import { HelpLink } from '@/components/help/HelpLink';
import { logger } from '@/lib/logger-client';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/components/AuthProvider/authContext';
import { VideoObject } from '@/interfaces';
import VideoCardLTR from '@/components/videoCard';
import VideoCardRTL from '@/components/videoCard/rtl';
import { Button } from '@/components/ui/button';
import { RefreshCw, Users } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { getSubscriptionFeed } from '@/lib/api/channels';
import { useSubscriptionRow } from '@/lib/subscriptions/menu-store';
import { visitFeed } from '@/lib/subscriptions/visits';
import { LiveSlot } from '@/components/live/LiveSlot';
import { LiveNowRow } from '@/components/live/LiveNowRow';
import { useOnAir } from '@/hooks/useOnAir';
import { useBriefWait } from '@/hooks/useBriefWait';
import { useSteadyStreams } from '@/hooks/useSteadyStreams';
import { SignInPrompt } from '@/components/common/SignInPrompt';
import { SubscriptionChannels } from './SubscriptionChannels';

const FEED_PAGE_SIZE = 24;

interface SubscriptionFeedProps {
  className?: string;
}

export const SubscriptionFeed: React.FC<SubscriptionFeedProps> = ({
  className = ''
}) => {
  const router = useRouter();
  const { user } = useAuth();
  const { t, lang, isRTL } = useLanguage();
  const VideoCard = isRTL ? VideoCardRTL : VideoCardLTR;
  const userId = user?.id;
  const isAuthenticated = !!user;
  const [videos, setVideos] = useState<VideoObject[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  /** The visit before this one (ms): videos published after it are new. Null on a first visit */
  const [lastVisit, setLastVisit] = useState<number | null>(null);
  // Set on the client after the first load: a server-rendered time would not
  // match the client's and break hydration (React error #418)
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);

  const { streams: onAir, pending: onAirPending } = useOnAir({ subscribed: true }, { enabled: !!userId, userId });

  // The live row and the videos come together: a row that came later would have to wait until it is out of view
  const awaitsLive = useBriefWait(onAirPending);

  const row = useSubscriptionRow(userId ?? null);
  const { refresh: refreshRow } = row;
  // Who is live is asked every half minute for the live row: when that changes, so does the channels' order
  const liveChannels = onAir.map((stream) => stream.channelId).sort().join();
  const shownLive = useRef(liveChannels);
  useEffect(() => {
    if (shownLive.current === liveChannels) return;
    shownLive.current = liveChannels;
    refreshRow();
  }, [liveChannels, refreshRow]);

  const loadSubscriptionFeed = useCallback(async () => {
    setIsLoading(true);
    setLoadError(false);
    try {
      const response = await getSubscriptionFeed({ limit: FEED_PAGE_SIZE });
      if (!response?.success) {
        logger.warn('[SubscriptionFeed] Feed request failed');
        setLoadError(true);
        return;
      }
      setVideos(response.data || []);
      if (userId) setLastVisit(visitFeed(userId, response.lastVisitAt));
      setNextCursor(response.cursor);
      setLastRefresh(new Date());
    } catch (error) {
      logger.error('[SubscriptionFeed] Failed to load subscription feed', { error });
      setLoadError(true);
    } finally {
      setIsLoading(false);
    }
  }, [userId]);

  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    setIsLoadingMore(true);
    try {
      const response = await getSubscriptionFeed({ limit: FEED_PAGE_SIZE, cursor: nextCursor });
      if (!response?.success) {
        setLoadError(true);
        return;
      }
      setVideos((prev) => {
        const seen = new Set(prev.map((v) => v.id));
        return [...prev, ...(response.data || []).filter((v) => !seen.has(v.id))];
      });
      setNextCursor(response.cursor);
    } catch (error) {
      logger.error('[SubscriptionFeed] Failed to load more feed videos', { error });
      setLoadError(true);
    } finally {
      setIsLoadingMore(false);
    }
  }, [nextCursor]);

  useEffect(() => {
    if (isAuthenticated && user) {
      loadSubscriptionFeed();
    }
  }, [isAuthenticated, user, loadSubscriptionFeed]);

  const refreshFeed = () => {
    refreshRow();
    loadSubscriptionFeed();
  };

  // Without videos the page says why, so it waits for the channels too (their failure is an answer)
  const waiting = awaitsLive || (videos.length === 0 && !loadError && (isLoading || !lastRefresh || (!row.menu && !row.failed)));
  const live = useSteadyStreams(onAir, { free: waiting, scope: userId });

  if (!isAuthenticated) {
    return <SignInPrompt title={t.subscriptions.subscriptionFeed} message={t.subscriptions.loginToSeeVideos} />;
  }

  const emptyTitle = !row.menu ? t.subscriptions.noVideosInFeed : row.menu.total === 0 ? t.subscriptions.notSubscribed : t.subscriptions.noVideosFromChannels;

  const isNew = (video: VideoObject) => lastVisit !== null && Date.parse(String(video.publishedAt ?? video.dateCreated ?? '')) > lastVisit;
  const fresh = videos.filter(isNew);
  const earlier = videos.filter((video) => !isNew(video));
  const heading = 'street-plate mb-4 text-xl font-semibold text-[var(--fanous-color-text-primary)]';
  const grid = (list: VideoObject[], testId: string) => (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6" data-testid={testId}>
      {list.map((video) => (
        <VideoCard key={video.id} {...video} channel={video.channel || video.channelName} />
      ))}
    </div>
  );

  return (
    <div className={`max-w-7xl mx-auto p-6 ${className}`} dir={isRTL ? 'rtl' : 'ltr'}>
      <div className="flex flex-wrap justify-between items-center gap-3 mb-6">
        <div className="min-w-0">
          <h1 className="street-plate text-3xl font-bold">{t.subscriptions.subscriptionFeed}</h1>
          <p className="street-plate text-gray-600 dark:text-gray-400 mt-1">
            {t.subscriptions.latestVideos}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          {lastRefresh && (
            <span className="street-plate text-sm text-gray-500 dark:text-gray-400" data-testid="feed-last-updated">
              {t.subscriptions.lastUpdated} {formatTime(lang === 'ar' ? 'ar' : 'en-US', lastRefresh, { timeStyle: 'medium' })}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={refreshFeed}
            disabled={isLoading}
            className="flex items-center gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            {t.subscriptions.refresh}
          </Button>
        </div>
      </div>

      <SubscriptionChannels row={row} />

      <LiveSlot row={live}>
        <LiveNowRow streams={live.shown} testId="subscriptions-live-now" />
      </LiveSlot>

      {waiting ? (
        <div className="flex justify-center py-12">
          <div className="flex items-center gap-3">
            <RefreshCw className="w-5 h-5 animate-spin" />
            <span>{t.subscriptions.loadingFeed}</span>
          </div>
        </div>
      ) : loadError && videos.length === 0 ? (
        <div className="text-center py-12" role="alert">
          <p className="text-gray-600 dark:text-gray-400 mb-4">{t.subscriptions.loadFailed}</p>
          <Button variant="outline" onClick={refreshFeed}>
            {t.subscriptions.refresh}
          </Button>
        </div>
      ) : videos.length === 0 ? (
        <div className="text-center py-12" data-testid="feed-empty">
          <Users className="w-16 h-16 text-gray-400 mx-auto mb-4" />
          <h2 className="text-balance text-xl font-semibold mb-2">{emptyTitle}</h2>
          <p className="text-gray-600 dark:text-gray-400 mb-4">
            {row.menu && row.menu.total > 0 ? t.subscriptions.channelsHaveNoVideos : t.subscriptions.subscribeToSeeVideos}
          </p>
          <p className="mb-4 mt-2"><HelpLink topic="identity" section="what-you-can-do" /></p>
          <Button variant="outline" onClick={() => router.push(`/${lang}`)}>
            {t.subscriptions.discoverChannels}
          </Button>
        </div>
      ) : (
        <>
          {fresh.length > 0 && <h2 className={heading} data-testid="feed-new-heading">{t.subscriptions.newSinceLastVisit}</h2>}
          {fresh.length > 0 && grid(fresh, 'feed-new')}
          {fresh.length > 0 && earlier.length > 0 && <h2 className={`${heading} mt-8`} data-testid="feed-earlier-heading">{t.subscriptions.earlier}</h2>}
          {earlier.length > 0 && grid(earlier, 'feed-earlier')}

          {nextCursor && (
            <div className="flex justify-center mt-8">
              <Button variant="outline" onClick={loadMore} disabled={isLoadingMore}>
                {isLoadingMore ? t.common.loading : t.subscriptions.loadMore}
              </Button>
            </div>
          )}
        </>
      )}

      {videos.length > 0 && (
        <div className="mt-8 p-4 bg-gray-50 dark:bg-gray-800 rounded-lg text-center">
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {fillTemplate(lang, t.subscriptions.showingVideosFrom, { count: videos.length })}{' '}
            <span className="font-medium">
              {t.subscriptions.wantMore}
            </span>
          </p>
        </div>
      )}

      {live.late.length > 0 && (
        <div ref={live.tail} className="mt-8">
          <LiveNowRow streams={live.late} testId="subscriptions-live-now" />
        </div>
      )}
    </div>
  );
};

export default SubscriptionFeed;