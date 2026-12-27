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
import { RailFrame } from './RailFrame';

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

export function HomeRails({ rails }: { rails: HomeRail[] }) {
  const { t, lang } = useLanguage();
  // Without the channels the viewer blocked and what they are not interested in; a rail left empty is not shown (wiki AUN-VIEWER-BLOCKS)
  const { filter } = useViewerBlocks();
  const { filter: filterSuggestions } = useSuggestions();
  const shown = rails.flatMap((rail) => {
    const heading = homeRailHeading(rail, t.rails, lang);
    const data = filterSuggestions(filter(rail.data, (v) => ({ channelId: v.channelId })));
    return heading && data.length ? [{ rail: data === rail.data ? rail : { ...rail, data }, heading }] : [];
  });
  if (shown.length === 0) return null;
  return (
    <div className="hr-stack" data-testid="home-rails">
      {shown.map(({ rail, heading }, index) => (
        <HomeRailRow key={`${rail.key}:${rail.category ?? ''}`} rail={rail} heading={heading} index={index} />
      ))}
    </div>
  );
}
