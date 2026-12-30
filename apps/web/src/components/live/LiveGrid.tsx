'use client';

/** Who is live, on the live page: a grid that changes every half minute and never moves what the person is about to tap (hooks/useSteadyList.ts). */
import { useMemo, type ComponentType, type ReactNode, type Ref } from 'react';
import type { LiveEventType, LiveStream } from '@al-ummah/shared-types';
import { LiveStreamCardSkeleton } from '@/components/live-streaming/LiveStreamCard/Skeleton';
import type { LiveStreamCardProps } from '@/components/live-streaming/LiveStreamCard/types';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useLanguage } from '@/hooks/useLanguage';
import { useSteadyList, type SteadyPlace } from '@/hooks/useSteadyList';
import { cn } from '@/lib/utils';

export type LiveCard = ComponentType<Pick<LiveStreamCardProps, 'stream' | 'onPlay' | 'priority'>>;

export function StreamGrid({ children, className, ref, testId }: { children: ReactNode; className?: string; ref?: Ref<HTMLDivElement>; testId?: string }) {
  return (
    <div ref={ref} data-testid={testId} className={cn('grid gap-4 sm:gap-6 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4', className)}>
      {children}
    </div>
  );
}

/** One cell per place. A stream that is over leaves its cell, with a line saying so when `over` */
export function StreamPlaces({ places, card: CardView, onOpen, over = false }: { places: SteadyPlace<LiveStream>[]; card: LiveCard; onOpen: (id: string) => void; over?: boolean }) {
  const { t } = useLanguage();
  return places.map(({ id, item, space }, index) => item
    ? <CardView key={id} stream={item} onPlay={() => onOpen(id)} priority={index < 4} />
    : (
      <div key={id} className="grid place-items-center" style={{ minHeight: space }}>
        {over && <p role="status" className="street-plate text-sm text-[var(--fanous-color-text-secondary)]" data-testid="live-over">{t.explore.liveOver}</p>}
      </div>
    ));
}

/** At least as tall as a card: the first stream that starts takes this place and moves nothing under it */
function CardSpace({ children }: { children: ReactNode }) {
  return (
    <div className="grid [&>*]:[grid-area:1/1]">
      <StreamGrid className="invisible"><div aria-hidden="true" inert><LiveStreamCardSkeleton /></div></StreamGrid>
      {children}
    </div>
  );
}

interface LiveNowGridProps {
  /** undefined until they are known */
  streams: LiveStream[] | undefined;
  eventType: LiveEventType | undefined;
  card: LiveCard;
  onOpen: (id: string) => void;
  /** Shown while no one is live */
  empty: ReactNode;
  count: (n: number) => string;
  /** What stands under the grid: never moved by a stream that starts */
  children: ReactNode;
}

export function LiveNowGrid({ streams, eventType, card, onOpen, empty, count, children }: LiveNowGridProps) {
  const { t } = useLanguage();
  // Streams of channels the viewer blocked are not listed (wiki AUN-VIEWER-BLOCKS)
  const { filter, index } = useViewerBlocks();
  // Another filter or a new block draws the list again
  const scope = useMemo(() => ({ eventType, index }), [eventType, index]);
  const shown = streams && filter(streams, (s) => ({ channelId: s.channel?.id }));
  const { grid, after, tail, places, late } = useSteadyList(shown, { scope });
  return (
    <>
      {shown && (
        <>
          {places.length === 0
            ? <CardSpace>{empty}</CardSpace>
            : <StreamGrid ref={grid} testId="live-now-grid"><StreamPlaces places={places} card={card} onOpen={onOpen} over /></StreamGrid>}
          {/* Its line is there with no one live too */}
          <div className="mt-6 min-h-5 text-center text-sm text-[var(--fanous-color-text-secondary)]">{shown.length > 0 && count(shown.length)}</div>
        </>
      )}
      <div ref={after}>{children}</div>
      {late.length > 0 && (
        <section ref={tail} className="mt-10" aria-labelledby="live-late" data-testid="live-late">
          <h2 id="live-late" className="mb-4 text-xl font-semibold text-foreground">{t.explore.liveNow}</h2>
          <StreamGrid><StreamPlaces places={late.map((item) => ({ id: item.id, item, space: undefined }))} card={card} onOpen={onOpen} /></StreamGrid>
        </section>
      )}
    </>
  );
}
