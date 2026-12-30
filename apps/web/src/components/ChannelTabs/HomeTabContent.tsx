'use client';

import React from 'react';
import { LiveSlot } from '@/components/live/LiveSlot';
import { ChannelLiveNow } from './ChannelLiveNow';
import { ChannelSections } from '@/components/ChannelSections';
import { useSteadyStreams } from '@/hooks/useSteadyStreams';
import { useViewerId } from '@/hooks/useChannelLiveNow';
import type { ChannelHomeFallback, PopulatedChannelSection } from '@/components/ChannelSections/sectionData';
import type { ChannelHomeLayout } from '@/lib/channel-design/home-layout';
import type { ChannelLiveStream } from '@/lib/live/channel-live';

const NONE: ChannelLiveStream[] = [];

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
  const viewer = useViewerId();
  const live = useSteadyStreams(liveNow ?? NONE, { scope: `${channelId}|${viewer ?? ''}` });
  return (
    <div role="tabpanel" id="tabpanel-home" data-testid="tabpanel-home" aria-labelledby="tab-home">
      <LiveSlot row={live}>
        <ChannelLiveNow streams={live.shown} />
      </LiveSlot>
      <ChannelSections channelId={channelId} initialSections={initialSections} initialFallback={initialFallback} initialPartial={initialPartial} layout={layout} liveNow={live.late.length > 0 ? live.shown : liveNow} />
      {live.late.length > 0 && (
        <div ref={live.tail} className="mt-8">
          <ChannelLiveNow streams={live.late} />
        </div>
      )}
    </div>
  );
}
