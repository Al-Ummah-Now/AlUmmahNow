'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { readFocusAnchor } from '@/components/settings/anchor';
import { logger } from '@/lib/logger-client';
import { anchorRedirect } from './tabs';

/**
 * Captions & translation was one long page until 2026-12-20: a link to one of its sections by `#hash` alone (an Errors
 * page item's `/captions-settings#deepl-key`, an older bookmark) opens the tab that now holds it. A hash never
 * reaches the server, so this runs in the browser; `?focus=` links are sent on by the page itself.
 */
export function CaptionsAnchorRedirect() {
  const router = useRouter();
  useEffect(() => {
    const target = anchorRedirect(readFocusAnchor('', window.location.hash), window.location.search);
    if (!target) return;
    logger.debug('[caption-settings] Old section link', { hash: window.location.hash, target });
    router.replace(target);
  }, [router]);
  return null;
}
