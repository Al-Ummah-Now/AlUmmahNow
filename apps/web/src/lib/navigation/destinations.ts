/**
 * Where each destination lives. A destination belongs to exactly one place:
 * the sidebar is for browsing, the account menu for account and channel scope,
 * and the header for its own actions.
 */
import { formatNumber } from '@al-ummah/shared-types';
import { brandOrigin, tenantForHost } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';
export const SIDEBAR_PATHS = {
  home: '/',
  explore: '/explore',
  subscriptions: '/subscriptions',
  events: '/events',
  library: '/library',
  history: '/history',
  watchLater: '/library/watch-later',
  liked: '/library/liked',
  privacy: '/settings/privacy',
  about: '/about',
  guidelines: '/community-guidelines',
  contact: '/contact',
} as const;

export const ACCOUNT_MENU_PATHS = {
  /** The creator home: videos, scheduling, analytics, channel settings (/studio opens the active channel) */
  studio: '/studio',
  settings: '/settings',
  /** Channel invitations waiting for this account (shown with their count) */
  channelInvites: '/settings/channel-invites',
} as const;

export const HEADER_PATHS = {
  search: '/search',
  upload: '/upload',
  notifications: '/notifications',
} as const;

/**
 * The public status page (apps/status) of this site's brand, for the env it runs in (status[.qa|.stage].…),
 * production otherwise (local dev included). Arabic opens /ar. '' when the brand has none.
 */
export function statusPageUrl(hostname: string, lang: string): string {
  const brand = tenantForHost(hostname)?.brand ?? pageBrand();
  const env = (['qa', 'stage'] as const).find((e) => Object.values(brand.domains[e]).includes(hostname.toLowerCase())) ?? 'production';
  const origin = brandOrigin(brand, 'status', env);
  return origin ? `${origin}${lang === 'ar' ? '/ar' : '/'}` : '';
}

/** Unread badge text: past 9 the exact number is noise. */
export function unreadBadge(count: number, lang: string): string {
  return count > 9 ? `${formatNumber(lang, 9)}+` : formatNumber(lang, count);
}
