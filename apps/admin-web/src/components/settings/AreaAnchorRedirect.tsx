'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { areaAnchorRedirect, type ExtraAnchors } from '@/lib/area-anchors';
import { logger } from '@/lib/logger-client';
import { readFocusAnchor } from './anchor';

/**
 * On the first tab of an area that used to be one long page: an old link to a section by `#hash` alone opens the tab
 * that now holds it. A hash never reaches the server, so this runs in the browser; redirectOldAnchor (lib/area-access)
 * sends on the `?focus=` links.
 */
export function AreaAnchorRedirect({ area, extra }: { area: string; extra?: ExtraAnchors }) {
  const router = useRouter();
  useEffect(() => {
    const target = areaAnchorRedirect(area, readFocusAnchor('', window.location.hash), window.location.search, extra);
    if (!target) return;
    logger.debug('[settings] Old section link', { area, target });
    router.replace(target);
  }, [area, extra, router]);
  return null;
}
