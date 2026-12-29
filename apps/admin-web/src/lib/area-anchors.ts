/**
 * Old section links into a split area (owner 2026-12-20: one Save per page, so long settings pages became tabs). A
 * section's address is its setting's `route` in SETTINGS_REGISTRY, so a link to the area's first page that names a
 * section now on another tab (`?focus=<anchor>`, `#<anchor>`) is sent to that tab. Pure: the page, the browser
 * redirect and the tests read the same rule.
 */
import { SETTINGS_REGISTRY } from '@/lib/settings-relations';
import { sectionOfAnchor } from '@/components/settings/anchor';

/** Sections without a registered setting: anchor → the path of the tab that holds it. */
export type ExtraAnchors = Readonly<Record<string, string>>;

/** Costs › Connections held the rates until 2026-12-20; they are their own tab now. */
export const CONNECTIONS_ANCHORS: ExtraAnchors = { rates: '/costs/rates' };

/** The path of the tab of `area` that holds an anchor, or null when the area has no such section. */
export function tabPathForAnchor(area: string, anchor: string | null | undefined, extra: ExtraAnchors = {}): string | null {
  if (!anchor) return null;
  const section = sectionOfAnchor(anchor);
  if (Object.hasOwn(extra, section)) return extra[section]!;
  const setting = Object.values(SETTINGS_REGISTRY).find((s) => s.anchor === section && (s.route === area || s.route.startsWith(`${area}/`)));
  return setting?.route ?? null;
}

/** Where an old link to `area` goes: the tab with its section, the other parameters kept; null when it stays. */
export function areaAnchorRedirect(area: string, anchor: string | null | undefined, search = '', extra: ExtraAnchors = {}): string | null {
  const path = tabPathForAnchor(area, anchor, extra);
  if (!path || path === area) return null;
  const params = new URLSearchParams(search);
  params.set('focus', anchor!);
  return `${path}?${params.toString()}#${encodeURIComponent(anchor!)}`;
}
