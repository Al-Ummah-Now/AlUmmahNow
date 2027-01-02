'use client';

/**
 * The home page's ranked rails (wiki E07 "Discovery ranking"), between the hero and the full video
 * grid. Which rails, in what order, comes from the videos admin; each heading is what the list is
 * right now (`info.label`): with no viewer signal yet Trending reads "New this week" and Popular
 * reads "Featured". Each is a RailFrame. Depth is the active theme's (theme/home-rails.css).
 */
import React from 'react';
import { Flame, LayoutGrid, Sparkles, Star, TrendingUp, type LucideIcon } from 'lucide-react';
import VideoCardLTR from '@/components/videoCard/index';
import VideoCardRTL from '@/components/videoCard/rtl/index';
import { useLanguage } from '@/hooks/useLanguage';
import { homeRailHeading, homeRailHref, type HomeRail } from '@/lib/discovery/home-rails';
import { useSuggestions } from '@/components/not-interested/NotInterestedProvider';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { useSteady } from '@/hooks/useSteady';
import type { VideoObject } from '@al-ummah/shared-types';
import { CardPlaceholder } from './HomeGrid';
import { HomeShorts, HomeShortsPlaceholder, useHomeShorts } from './HomeShorts';
import { RailFrame } from './RailFrame';
import { HomeAd } from '@/components/ads/AdSlot';

const MODE_ICONS: Record<string, LucideIcon> = {
  trending: Flame,
  new: Sparkles,
  featured: Star,
  popular: TrendingUp,
  top: LayoutGrid,
};

interface HomeRailRowProps {
  rail: HomeRail;
  heading: string;
  index: number;
  /** A seasonal rail (E21 Ramadan) brings its own badge icon, "See all" link and a line under the heading */
  icon?: LucideIcon;
  href?: string | null;
  subtitle?: React.ReactNode;
  testId?: string;
}

export function HomeRailRow({ rail, heading, index, icon, href, subtitle, testId = 'home-rail' }: HomeRailRowProps) {
  const { t, lang, isRTL } = useLanguage();
  const VideoCard = isRTL ? VideoCardRTL : VideoCardLTR;
  const Icon = icon ?? MODE_ICONS[rail.info.mode] ?? LayoutGrid;
  const headingId = testId === 'home-rail' ? `home-rail-${index}` : `${testId}-${index}`;
  const allHref = href === undefined ? homeRailHref(rail, lang) : href;

  return (
    <RailFrame
      icon={Icon}
      heading={heading}
      headingId={headingId}
      testId={testId}
      subtitle={subtitle}
      all={allHref ? { href: allHref, label: t.rails.seeAll, name: t.rails.seeAllLabel.replace('{rail}', heading) } : null}
      previousLabel={t.rails.previous}
      nextLabel={t.rails.next}
      data={{ 'data-rail': rail.key, 'data-label': rail.info.label, 'data-category': rail.category }}
    >
      {rail.data.map((video, i) => (
        <li key={video.id}>
          <VideoCard {...video} imageLoading={index === 0 && i < 2 ? 'eager' : undefined} />
        </li>
      ))}
    </RailFrame>
  );
}

/** The first rail's place while the rails are read: as tall as a rail, so what is under it does not move */
function RailPlaceholder() {
  return (
    <div className="hr" aria-hidden="true" data-testid="home-rails-loading">
      <div className="hr-head">
        <span className="hr-badge" />
        <span className="hr-title flex h-[1lh] items-center"><span className="sk block h-[1em] w-36" /></span>
      </div>
      <div className="hr-track">
        <ul className="hr-list !overflow-hidden">
          {Array.from({ length: 5 }, (_, i) => <li key={i}><CardPlaceholder /></li>)}
        </ul>
      </div>
    </div>
  );
}

/**
 * `pending`: the server could not read them and the page is asking. One rail's place is kept meanwhile; how many
 * more there will be is not known, so those come once their place is out of view (hooks/useSteady.ts).
 *
 * The Shorts stand after the first rail, or in its place when there is none (HomeShorts.tsx).
 */
export function HomeRails({ rails, pending = false, shorts = [], shortsPending = false }: { rails: HomeRail[]; pending?: boolean; shorts?: VideoObject[]; shortsPending?: boolean }) {
  const { t, lang } = useLanguage();
  // Without the channels the viewer blocked and what they are not interested in; a rail left empty is not shown (wiki AUN-VIEWER-BLOCKS)
  const { filter } = useViewerBlocks();
  const { filter: filterSuggestions } = useSuggestions();
  const shown = rails.flatMap((rail) => {
    const heading = homeRailHeading(rail, t.rails, lang);
    const data = filterSuggestions(filter(rail.data, (v) => ({ channelId: v.channelId })));
    return heading && data.length ? [{ rail: data === rail.data ? rail : { ...rail, data }, heading }] : [];
  });
  const first = useSteady(shown.slice(0, 1), { present: pending || shown.length > 0 });
  const shownShorts = useHomeShorts(shorts);
  const tall = useSteady(shownShorts, { present: shortsPending || shownShorts.length > 0 });
  const rest = useSteady(shown.slice(1), { present: shown.length > 1 });
  const row = ({ rail, heading }: (typeof shown)[number], index: number) => (
    <HomeRailRow key={`${rail.key}:${rail.category ?? ''}`} rail={rail} heading={heading} index={index} />
  );
  const noFirst = !pending && shown.length === 0 && !first.space;
  const noShorts = !(shortsPending && !shownShorts.length) && tall.shown.length === 0 && !tall.space;
  return (
    <div className="hr-stack" data-testid="home-rails" hidden={noFirst && noShorts}>
      <div ref={first.slot} style={{ minHeight: first.space }} hidden={noFirst}>
        {pending && shown.length === 0 ? <RailPlaceholder /> : first.shown.map(row)}
      </div>
      <div ref={tall.slot} style={{ minHeight: tall.space }} hidden={noShorts}>
        {shortsPending && shownShorts.length === 0 ? <HomeShortsPlaceholder /> : tall.shown.length > 0 && <HomeShorts shorts={tall.shown} />}
      </div>
      <HomeAd />
      <div ref={rest.slot} className="hr-rest" style={{ minHeight: rest.space }} hidden={rest.shown.length === 0 && !rest.space}>
        {rest.shown.map((item, i) => row(item, i + 1))}
      </div>
    </div>
  );
}
