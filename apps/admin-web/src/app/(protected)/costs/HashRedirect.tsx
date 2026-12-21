'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { SUB_PAGES, visibleSubPages, type NavAccess } from '@/components/shell/nav-model';
import { useNavAccess } from '@/components/shell/nav-access';

/**
 * Costs was one long page until 2026-11-30: its old anchors (/costs#connections, the Errors page's and emails'
 * links) open the tab that now holds that section. A hash never reaches the server, so this runs in the browser.
 */
export const COSTS_HASH_TABS: Record<string, string> = {
  connections: '/costs/connections#connections',
  rates: '/costs/rates#rates',
  thresholds: '/costs/alerts#thresholds',
  'my-alerts': '/costs/alerts',
  'fixed-costs': '/costs/fixed',
  databases: '/operations/d1',
  cloudflare: '/costs/cloudflare',
  drivers: '/costs/trend',
  trend: '/costs/trend',
  movers: '/costs/trend',
};

/**
 * The old "Alerts and connections" tab (/costs/settings) was split on 2026-12-09 into Alerts and Connections.
 * middleware.ts sends /costs/settings to /costs/alerts (and ?focus=connection… to /costs/connections, ?focus=rates to /costs/rates) and the browser
 * keeps the hash, so on Alerts a hash of a section that moved to another tab opens it.
 */
export const ALERTS_HASH_TABS: Record<string, string> = {
  connections: '/costs/connections#connections',
  rates: '/costs/rates#rates',
};

/**
 * Where a hash on a Costs tab goes (the tab's table, or one credential's card `connection-<provider>`), or null. Never
 * to a Costs tab this admin may not open (Connections is for super admins): that tab would send them back to their
 * first one, which holds the same hash, round and round. They stay where they are. Only the table's own keys count:
 * `#toString` or `#constructor` must not reach Object.prototype (a function, not a path).
 */
export function costsHashTarget(table: Record<string, string>, hash: string, access: NavAccess | null = null): string | null {
  const id = hash.replace(/^#/, '');
  if (!id) return null;
  const target = /^connection-[a-z_]+$/.test(id) ? `/costs/connections#${id}` : Object.hasOwn(table, id) ? table[id]! : null;
  if (!target || !access) return target;
  const tab = SUB_PAGES['/costs']!.find((p) => p.href === target.split('#')[0]);
  return tab && !visibleSubPages('/costs', access).includes(tab) ? null : target;
}

export function CostsHashRedirect({ tab = 'overview' }: { tab?: 'overview' | 'alerts' }) {
  const router = useRouter();
  const access = useNavAccess();
  useEffect(() => {
    const target = costsHashTarget(tab === 'alerts' ? ALERTS_HASH_TABS : COSTS_HASH_TABS, window.location.hash, access);
    if (target) router.replace(target);
  }, [router, tab, access]);
  return null;
}
