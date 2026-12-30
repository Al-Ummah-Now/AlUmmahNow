'use client';

/**
 * The featured video at the top of Explore (wiki AUN-FEED-RANKING §3.1: "Explore top": an admin's
 * pin for this viewer, else the automatic "Explore pick"). Same 16:9 hero as the home page. The
 * server sends it with the page; when it could not, or the viewer changes, it is read here. The
 * frame is reserved while it loads, and the section is left out when no video qualifies or the API
 * could not be read (Explore's lists still show).
 */
import { useEffect, useRef, useState } from 'react';
import type { VideoObject } from '@/interfaces';
import { HomeHero, HomeHeroPlaceholder } from '@/components/ThemeDemo/HomeHero';
import { useOptionalMultiAccount } from '@/hooks/useMultiAccount';
import { useLanguage } from '@/hooks/useLanguage';
import { getFeatured } from '@/lib/api/featured';
import { logger } from '@/lib/logger-client';

export function ExploreFeatured({ initial }: { initial?: VideoObject | null }) {
  const { lang } = useLanguage();
  const session = useOptionalMultiAccount();
  // undefined while loading; null when there is none to show
  const [video, setVideo] = useState<VideoObject | null | undefined>(initial);
  // Whom the server read it for: the first viewer known here (app/[locale]/HomePageClient.tsx)
  const viewerKey = JSON.stringify([session?.user?.id, session?.user?.channel?.id, lang]);
  const initialViewer = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (initial !== undefined && session?.loading && initialViewer.current === undefined) return;
    if (initialViewer.current === undefined) initialViewer.current = viewerKey;
    if (viewerKey !== initialViewer.current) initialViewer.current = null;
    if (initialViewer.current && initial !== undefined) {
      setVideo(initial);
      return;
    }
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
  }, [lang, viewerKey, initial, session?.loading]);

  if (video === undefined) return <HomeHeroPlaceholder />;
  return video && <div data-testid="explore-featured"><HomeHero video={video} late={video !== initial} /></div>;
}
