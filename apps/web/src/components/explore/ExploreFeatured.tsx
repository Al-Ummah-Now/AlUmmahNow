'use client';

/**
 * The featured video at the top of Explore (wiki AUN-FEED-RANKING §3.1: "Explore top": an admin's
 * pin for this viewer, else the automatic "Explore pick"). Same 16:9 hero as the home page. The
 * frame is reserved while it loads, and the section is left out when no video qualifies or the API
 * could not be read (Explore's lists still show).
 */
import { useEffect, useState } from 'react';
import type { VideoObject } from '@/interfaces';
import { HomeHero, HomeHeroPlaceholder } from '@/components/ThemeDemo/HomeHero';
import { useOptionalMultiAccount } from '@/hooks/useMultiAccount';
import { useLanguage } from '@/hooks/useLanguage';
import { getFeatured } from '@/lib/api/featured';
import { logger } from '@/lib/logger-client';

export function ExploreFeatured() {
  const { lang } = useLanguage();
  const session = useOptionalMultiAccount();
  // undefined while loading; null when there is none to show
  const [video, setVideo] = useState<VideoObject | null | undefined>(undefined);

  useEffect(() => {
    let live = true;
    setVideo(undefined);
    getFeatured('explore', lang === 'ar' ? 'ar' : 'en')
      .then((result) => {
        if (live) setVideo(result?.video ?? null);
      })
      .catch((error) => {
        logger.warn('Explore: loading the featured video failed', { error });
        if (live) setVideo(null);
      });
    return () => {
      live = false;
    };
  }, [lang, session?.user?.id, session?.user?.channel?.id]);

  if (video === undefined) return <HomeHeroPlaceholder />;
  if (!video) return null;
  return (
    <div data-testid="explore-featured">
      <HomeHero video={video} />
    </div>
  );
}
