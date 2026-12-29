/**
 * Anchor and URL helpers for cross-linked admin settings.
 *
 * Pure functions (no DOM or React imports) so they can be used in server components,
 * client components, and unit tests.
 *
 * Links carry `?focus=<anchor>` in addition to `#<anchor>` so the target section
 * survives an OAuth sign-in redirect (middleware -> /login?return=... -> /api/callback
 * preserves query params, whereas browsers drop URL fragments across OAuth hops, and
 * CSS `:target` does not trigger after client/server redirects).
 */
import {
  SETTINGS_REGISTRY,
  type SettingDefinition,
  type SettingId,
} from '@/lib/settings-relations';

/** Query parameter that carries the target section anchor across sign-in redirects. */
export const FOCUS_PARAM = 'focus';

/** Standard scroll offset class so the sticky admin header never covers a targeted section. */
export const SETTING_SECTION_CLASS = 'scroll-mt-24';

/**
 * A section's id (`caption-budget`) or one setting in it (`caption-budget.monthlyBudget`, lib/settings-search): the part
 * before the first dot is always the section, so a link still lands on the section when the setting is not shown.
 */
const SAFE_ANCHOR = /^[A-Za-z0-9_-]{1,120}(\.[A-Za-z0-9_-]{1,120}){0,4}$/;

/** The section an anchor is in: itself, or the part before the first dot of a setting's. */
export function sectionOfAnchor(anchor: string): string {
  return anchor.split('.', 1)[0]!;
}

/** Stable DOM `id` for a registered setting section. */
export function settingAnchorId(id: SettingId): string {
  return SETTINGS_REGISTRY[id].anchor;
}

/**
 * Build the canonical href for a registered setting, preserving any filter query parameters
 * (e.g. Costs `?vendor=cloudflare&product=workers_ai`, Payments `?tab=providers`) and carrying
 * the anchor in both `?focus=<anchor>` and `#<anchor>` when an anchor exists.
 */
export function settingHref(
  idOrTarget: SettingId | Pick<SettingDefinition, 'route' | 'anchor' | 'query'>,
  extraQuery?: Readonly<Record<string, string>>,
  /** One setting of the section (its `data-setting`); the section itself when absent */
  setting?: string,
): string {
  const def = typeof idOrTarget === 'string' ? SETTINGS_REGISTRY[idOrTarget] : idOrTarget;
  const params = new URLSearchParams();
  if (def.query) {
    for (const [k, v] of Object.entries(def.query)) {
      params.set(k, v);
    }
  }
  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery)) {
      params.set(k, v);
    }
  }
  if (def.anchor) {
    params.set(FOCUS_PARAM, setting ?? def.anchor);
  }
  const qs = params.toString();
  const hash = def.anchor ? `#${encodeURIComponent(def.anchor)}` : '';
  return `${def.route}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Read the target section anchor from a URL's query string and hash.
 * `?focus=` takes precedence because it survives the sign-in redirect; `#hash` is supported
 * as a fallback for direct anchor links.
 */
export function readFocusAnchor(search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  const fromQuery = params.get(FOCUS_PARAM)?.trim();
  if (fromQuery && SAFE_ANCHOR.test(fromQuery)) {
    return fromQuery;
  }
  const rawHash = hash.replace(/^#/, '').trim();
  if (!rawHash) return null;
  try {
    const decoded = decodeURIComponent(rawHash).trim();
    return SAFE_ANCHOR.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}
