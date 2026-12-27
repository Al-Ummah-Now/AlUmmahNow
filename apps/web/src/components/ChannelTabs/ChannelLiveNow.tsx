'use client';

import { SectionHeader } from '@/components/ChannelSections/SectionHeader';
import { LiveShelf } from '@/components/ChannelSections/shelves/LiveShelf';
import { useLanguage } from '@/hooks/useLanguage';
import { inLanguage, type ChannelLiveStream } from '@/lib/live/channel-live';

/** Top of the Home tab while the channel is live: its streams on air. Nothing when there are none. */
export function ChannelLiveNow({ streams }: { streams: ChannelLiveStream[] }) {
  const { t, locale } = useLanguage();
  if (streams.length === 0) return null;
  return (
    <section data-section="events" data-testid="channel-live-now" className="mb-8 space-y-4">
      <SectionHeader title={t.explore.liveNow} />
      <LiveShelf streams={streams.map((s) => inLanguage(s, locale))} />
    </section>
  );
}
