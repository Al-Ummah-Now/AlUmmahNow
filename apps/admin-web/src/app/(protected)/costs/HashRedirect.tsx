'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Costs was one long page until 2026-11-30: its old anchors (/costs#connections, the Errors page's and emails'
 * links) open the tab that now holds that section. A hash never reaches the server, so this runs in the browser.
 */
export const COSTS_HASH_TABS: Record<string, string> = {
  connections: '/costs/settings#connections',
  thresholds: '/costs/settings#thresholds',
  'my-alerts': '/costs/settings',
  'fixed-costs': '/costs/fixed',
  databases: '/costs/databases',
  cloudflare: '/costs/cloudflare',
  drivers: '/costs/trend',
  trend: '/costs/trend',
  movers: '/costs/trend',
};

export function CostsHashRedirect() {
  const router = useRouter();
  useEffect(() => {
    const target = COSTS_HASH_TABS[window.location.hash.replace(/^#/, '')];
    if (target) router.replace(target);
  }, [router]);
  return null;
}
