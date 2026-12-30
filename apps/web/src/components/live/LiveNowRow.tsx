'use client';

/**
 * Streams on air as a row of live cards (Home, search, the subscriptions feed). Nothing when no one is live.
 */
import { useRouter } from 'next/navigation';
import { Radio } from 'lucide-react';
import { toLiveStreamCardModel } from '@/components/ChannelSections/sectionData';
import { LiveSlot } from './LiveSlot';
import { RailFrame } from '@/components/home/RailFrame';
import { LiveStreamCard } from '@/components/live-streaming/LiveStreamCard';
import { LiveStreamCardRTL } from '@/components/live-streaming/LiveStreamCard/rtl';
import { useLanguage } from '@/hooks/useLanguage';
import { useOnAir } from '@/hooks/useOnAir';
import { useSteadyStreams } from '@/hooks/useSteadyStreams';
import type { OnAirStream } from '@/lib/live/on-air';

interface LiveNowRowProps {
  streams: OnAirStream[];
  testId: string;
  /** "View all", to the live page */
  viewAll?: boolean;
  /** At the top of the page: its first pictures are loaded at once */
  first?: boolean;
}

export function LiveNowRow({ streams, testId, viewAll = false, first = false }: LiveNowRowProps) {
  const { t, lang, isRTL } = useLanguage();
  const router = useRouter();
  if (streams.length === 0) return null;
  const Card = isRTL ? LiveStreamCardRTL : LiveStreamCard;
  const heading = t.explore.liveNow;
  return (
    <RailFrame
      icon={Radio}
      heading={heading}
      headingId={testId}
      testId={testId}
      className="hr-live"
      all={viewAll ? { href: `/${lang}/live`, label: t.explore.viewAll, name: `${t.explore.viewAll}: ${heading}` } : null}
      previousLabel={t.rails.previousLive}
      nextLabel={t.rails.nextLive}
    >
      {streams.map((stream, i) => (
        <li key={stream.id} data-stream-id={stream.id}>
          <Card
            stream={toLiveStreamCardModel(stream, '', lang)}
            className="h-full"
            priority={first && i < 2}
            onPlay={() => router.push(`/${lang}/live/${encodeURIComponent(stream.id)}`)}
          />
        </li>
      ))}
    </RailFrame>
  );
}

/**
 * Home's row: in the page's HTML as a visitor sees it, for the owner of a private stream too, then kept up to date.
 * It comes and goes while its place is out of view, so the page never moves under the person's finger.
 */
export function HomeLiveNow({ initial, initialPartial }: { initial?: OnAirStream[]; initialPartial?: boolean }) {
  const { streams } = useOnAir({}, { initial, initialPartial });
  const row = useSteadyStreams(streams);
  return (
    <LiveSlot row={row}>
      <LiveNowRow streams={row.shown} testId="home-live-now" viewAll first />
    </LiveSlot>
  );
}
