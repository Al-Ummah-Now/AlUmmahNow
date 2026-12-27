'use client';

import React from 'react';
import { ChannelLiveNow } from './ChannelLiveNow';
import { ChannelSections } from '@/components/ChannelSections';
import type { ChannelHomeFallback, PopulatedChannelSection } from '@/components/ChannelSections/sectionData';
import type { ChannelHomeLayout } from '@/lib/channel-design/home-layout';
import { shownLiveNow, type ChannelLiveStream } from '@/lib/live/channel-live';

interface HomeTabContentProps {
  channelId: string;
  /** The sections the server already read (server-rendered tab): not fetched again */
  initialSections?: PopulatedChannelSection[];
  initialFallback?: ChannelHomeFallback;
  initialPartial?: boolean;
  /** The published layout (channel design): blocks and sections in the owner's order */
  layout?: ChannelHomeLayout | null;
  /** The channel's streams on air; undefined while that is not known */
  liveNow?: ChannelLiveStream[];
}

export function HomeTabContent({ channelId, initialSections, initialFallback, initialPartial, layout = null, liveNow }: HomeTabContentProps) {
  return (
    <div role="tabpanel" id="tabpanel-home" data-testid="tabpanel-home" aria-labelledby="tab-home">
      <ChannelLiveNow streams={shownLiveNow(liveNow)} />
      <ChannelSections channelId={channelId} initialSections={initialSections} initialFallback={initialFallback} initialPartial={initialPartial} layout={layout} liveNow={liveNow} />
    </div>
  );
}
