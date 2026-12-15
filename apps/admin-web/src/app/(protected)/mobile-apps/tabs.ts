/**
 * The tabs of the Mobile apps page (owner 2026-12-15: "split that page into tabs"). Pure: no React or DOM, so
 * the form, the settings registry and the tests (test/mobile-apps-tabs.test.ts) read the same rules.
 *
 * The tab lives in the URL as `?tab=<id>` (the admin's way, as on Payments and Moderation review), so every tab
 * is a link and back/forward moves between tabs. An older link to a section (`?focus=mobile-apps-android` or
 * `#mobile-apps-android`, from Related settings or the help) opens the tab that holds that section.
 */
import { readFocusAnchor } from '@/components/settings/anchor';

export const MOBILE_APPS_TABS = ['apple', 'android', 'attestation', 'files', 'history'] as const;
export type MobileAppsTab = (typeof MOBILE_APPS_TABS)[number];

export const DEFAULT_MOBILE_APPS_TAB: MobileAppsTab = 'apple';
export const MOBILE_APPS_TAB_PARAM = 'tab';

/** The section anchor (settings registry) each settings tab holds */
export const MOBILE_APPS_TAB_ANCHORS: Readonly<Partial<Record<MobileAppsTab, string>>> = {
  apple: 'mobile-apps-apple',
  android: 'mobile-apps-android',
  attestation: 'mobile-apps-enforce',
};

export function isMobileAppsTab(value: unknown): value is MobileAppsTab {
  return typeof value === 'string' && (MOBILE_APPS_TABS as readonly string[]).includes(value);
}

/** The tab that holds a section anchor, or null for an anchor that is not on this page */
export function tabForAnchor(anchor: string | null | undefined): MobileAppsTab | null {
  if (!anchor) return null;
  for (const tab of MOBILE_APPS_TABS) if (MOBILE_APPS_TAB_ANCHORS[tab] === anchor) return tab;
  return null;
}

/** The tab a URL opens: `?tab=` first, then the section a `?focus=` or `#hash` names, else Apple */
export function tabFromLocation(search: string, hash = ''): MobileAppsTab {
  const value = new URLSearchParams(search).get(MOBILE_APPS_TAB_PARAM);
  if (isMobileAppsTab(value)) return value;
  return tabForAnchor(readFocusAnchor(search, hash)) ?? DEFAULT_MOBILE_APPS_TAB;
}

/**
 * The URL of a tab, from the current query: `?tab=` set (left out for Apple, the page's own address), other
 * parameters kept, and the section focus (`?focus=`, `#…`) dropped, so the page does not jump back to a section
 * of another tab.
 */
export function tabHref(pathname: string, search: string, tab: MobileAppsTab): string {
  const params = new URLSearchParams(search);
  params.delete('focus');
  if (tab === DEFAULT_MOBILE_APPS_TAB) params.delete(MOBILE_APPS_TAB_PARAM);
  else params.set(MOBILE_APPS_TAB_PARAM, tab);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** The tab whose fields a settings problem path ("android.apps.0.sha256Fingerprints") belongs to */
export function tabOfProblem(path: string): MobileAppsTab {
  if (path.startsWith('android')) return 'android';
  if (path.startsWith('attestation')) return 'attestation';
  return 'apple';
}

/** The tabs that have a problem, in tab order */
export function tabsWithProblems(paths: Iterable<string>): MobileAppsTab[] {
  const found = new Set<MobileAppsTab>();
  for (const path of paths) found.add(tabOfProblem(path));
  return MOBILE_APPS_TABS.filter((tab) => found.has(tab));
}

/**
 * Where a save with problems takes the admin: the current tab when it has a problem (they are fixing it there),
 * else the first tab with one. Null when there are none.
 */
export function errorTabToShow(current: MobileAppsTab, paths: Iterable<string>): MobileAppsTab | null {
  const tabs = tabsWithProblems(paths);
  if (tabs.length === 0) return null;
  return tabs.includes(current) ? current : tabs[0];
}

/** Which settings tabs differ from the saved settings (the parts of MobileAppsSettings each one edits) */
export function changedTabs<T extends { apple: unknown; android: unknown; attestation: unknown }>(saved: T, draft: T): MobileAppsTab[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const out: MobileAppsTab[] = [];
  if (!same(saved.apple, draft.apple)) out.push('apple');
  if (!same(saved.android, draft.android)) out.push('android');
  if (!same(saved.attestation, draft.attestation)) out.push('attestation');
  return out;
}
