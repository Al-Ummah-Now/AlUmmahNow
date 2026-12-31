'use client';

/**
 * The row of Shorts on Home (wiki AUN-FEED-RANKING §10.2): the newest ones as tall cards after the first row of
 * videos. Each opens in the Shorts player. Styles: `.hr-shorts` in theme/home-rails.css.
 */
import React from 'react';
import type { VideoObject } from '@al-ummah/shared-types';
import { ShortsIcon } from '@/components/shorts/ShortsIcon';
import VideoCard from '@/components/videoCard/index';
import { TallSkeleton } from '@/components/VideoGrid';
import { useSuggestions } from '@/components/not-interested/NotInterestedProvider';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useLanguage } from '@/hooks/useLanguage';
import { HOME_SHORTS_MIN } from '@/lib/home/shorts';
import { RailFrame } from './RailFrame';

/** The Shorts this viewer sees in the row: none when what is left after their blocks is too few for a row */
export function useHomeShorts(shorts: readonly VideoObject[]): VideoObject[] {
  const { filter } = useViewerBlocks();
  const { filter: filterSuggestions } = useSuggestions();
  const left = filterSuggestions(filter(shorts, (v) => ({ channelId: v.channelId })));
  return left.length >= HOME_SHORTS_MIN ? left : [];
}

export function HomeShorts({ shorts }: { shorts: VideoObject[] }) {
  const { t, lang } = useLanguage();
  return (
    <RailFrame
      icon={ShortsIcon}
      heading={t.rails.shorts}
      headingId="home-shorts"
      testId="home-shorts"
      className="hr-shorts"
      placeName="home-shorts"
      all={{ href: `/${lang}/shorts`, label: t.rails.seeAll, name: t.rails.seeAllLabel.replace('{rail}', t.rails.shorts) }}
      previousLabel={t.rails.previousShorts}
      nextLabel={t.rails.nextShorts}
    >
      {shorts.map((short) => <li key={short.id}><VideoCard {...short} tall /></li>)}
    </RailFrame>
  );
}

/** The row's place while it is read: as tall as the row, so what is under it does not move */
export function HomeShortsPlaceholder() {
  return (
    <div className="hr hr-shorts" aria-hidden="true" data-testid="home-shorts-loading">
      <div className="hr-head">
        <span className="hr-badge" />
        <span className="hr-title flex h-[1lh] items-center"><span className="sk block h-[1em] w-24" /></span>
      </div>
      <div className="hr-track">
        <ul className="hr-list !overflow-hidden">
          {Array.from({ length: 8 }, (_, i) => <li key={i}><TallSkeleton /></li>)}
        </ul>
      </div>
    </div>
  );
}
