'use client';

import React from 'react';
import { useSearchParams } from 'next/navigation';
import { ChannelTab } from './index';
import { HomeTabContent } from './HomeTabContent';
import { VideosTabContent } from './VideosTabContent';
import { ShortsTabContent } from './ShortsTabContent';
import { LiveTabContent } from './LiveTabContent';
import { PlaylistsTabContent } from './PlaylistsTabContent';
import { CommunityTabContent } from './CommunityTabContent';
import { ChannelsTabContent } from './ChannelsTabContent';
import { AboutTabContent } from './AboutTabContent';
import { TabManageLink } from './TabManageLink';
import { ChannelUpcomingEvents } from '@/components/events/ChannelUpcomingEvents';
import { useChannelLiveNow } from '@/hooks/useChannelLiveNow';
import type { ChannelTabInitial } from './initial';
import type { ChannelHomeLayout } from '@/lib/channel-design/home-layout';

interface ChannelTabContentProps {
  channelId: string;
  defaultTab?: ChannelTab;
  /** The active tab's first data, read on the server (page.tsx): used only while that tab shows */
  initial?: ChannelTabInitial;
  /** The Home tab's published layout (channel design); null: the sections as they are */
  homeLayout?: ChannelHomeLayout | null;
}

export function ChannelTabContent({
  channelId,
  defaultTab = 'home',
  initial,
  homeLayout = null,
}: ChannelTabContentProps) {
  const searchParams = useSearchParams();

  // Get active tab from URL or use default
  const activeTab = (searchParams.get('tab') as ChannelTab) || defaultTab;
  // Only the tab the server read for: a tab changed without a server round trip loads its own data
  const seed = initial?.tab === activeTab ? initial : undefined;

  // The server's answer until the page's own arrives
  const liveNow = useChannelLiveNow(channelId) ?? initial?.liveNow;

  return (
    <div className="p-5">
      {/* Manage link for people who run the channel (nothing for visitors) */}
      <TabManageLink channelId={channelId} tab={activeTab} />

      {/* Upcoming online events schedule strip (hidden when eventCalendar is off or empty) */}
      {(activeTab === 'home' || activeTab === 'live') && <ChannelUpcomingEvents channelId={channelId} hideLive={liveNow !== undefined} />}

      {/* Home Tab */}
      {activeTab === 'home' && <HomeTabContent channelId={channelId} initialSections={seed?.sections} initialFallback={seed?.fallback} initialPartial={seed?.partial} layout={homeLayout} liveNow={liveNow} />}

      {/* Videos Tab */}
      {activeTab === 'videos' && <VideosTabContent channelId={channelId} initialPage={seed?.page} />}

      {/* Shorts Tab */}
      {activeTab === 'shorts' && <ShortsTabContent channelId={channelId} initialPage={seed?.page} />}

      {/* Live Tab */}
      {activeTab === 'live' && <LiveTabContent channelId={channelId} />}

      {/* Playlists Tab */}
      {activeTab === 'playlists' && <PlaylistsTabContent channelId={channelId} />}

      {/* Community Tab */}
      {activeTab === 'community' && <CommunityTabContent channelId={channelId} />}

      {/* Channels Tab */}
      {activeTab === 'channels' && <ChannelsTabContent channelId={channelId} />}

      {/* About Tab */}
      {activeTab === 'about' && <AboutTabContent channelId={channelId} />}
    </div>
  );
}
