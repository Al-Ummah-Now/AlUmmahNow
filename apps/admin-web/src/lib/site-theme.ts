/**
 * The site's active theme, which the admin follows (owner decision 2026-11-11): the same answer and
 * the same safety rules as the videos site (apps/web/src/lib/theme/site-theme.ts). Built-in themes
 * ship in the admin's stylesheet; a custom package's compiled CSS is inlined by the root layout.
 */
import { DEFAULT_SITE_THEME, isBuiltInSiteTheme, resolveSiteTheme, type PublicSiteTheme } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger';
import { perTenant } from '@al-ummah/shared-types/per-tenant';

/** How long a change may take to reach the admin. */
const TTL_SECONDS = 30;
/** The theme must never hold up the page; on a slow answer the default renders. */
const TIMEOUT_MS = 500;
/** A published package's CSS never changes; it is fetched once per version and kept. */
const PACKAGE_TTL_SECONDS = 86400;
const PACKAGE_TIMEOUT_MS = 1500;
const MAX_CSS_BYTES = 1024 * 1024;
/** How long the last theme stands in for reads that fail. */
const LAST_GOOD_MS = 24 * 60 * 60 * 1000;

export interface ActiveSiteTheme {
  /** The html[data-theme] id */
  id: string;
  /** Compiled CSS of a custom package; null for a built-in theme */
  css: string | null;
}

const fallback: ActiveSiteTheme = { id: DEFAULT_SITE_THEME, css: null };

/** For a page that is not worth a read (the not-found page of a missing file). */
export const defaultSiteTheme: ActiveSiteTheme = fallback;

/** A custom package's compiled CSS, or null when it cannot be used. Exported for tests. */
export function acceptPackageCss(css: string, id: string): string | null {
  // Compiled from a validated package; still never let it out of its <style> or past its scope
  if (css.length > MAX_CSS_BYTES || /<\/?style|<script/i.test(css) || !css.includes(`html[data-theme='${id}']`)) return null;
  return css;
}

async function packageCss(url: string, id: string): Promise<string | null> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(PACKAGE_TIMEOUT_MS), next: { revalidate: PACKAGE_TTL_SECONDS } });
    if (!response.ok) return null;
    return acceptPackageCss(await response.text(), id);
  } catch (error) {
    logger.debug('[site-theme] Package CSS unavailable', { id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const lastGood = perTenant<{ theme: ActiveSiteTheme; at: number } | null>(() => null);

/** Forgets the isolate's last theme (tests). */
export function resetSiteThemeCache(): void {
  lastGood.value = null;
}

function good(theme: ActiveSiteTheme): ActiveSiteTheme {
  lastGood.value = { theme, at: Date.now() };
  return theme;
}

/** A read that did not answer with a theme that can render: the last one, else the default. */
const unanswered = (): ActiveSiteTheme => (lastGood.value && Date.now() - lastGood.value.at < LAST_GOOD_MS ? lastGood.value.theme : fallback);

/** Any failure renders this isolate's last theme, else the default; the admin never waits on this for long. */
export async function getSiteTheme(): Promise<ActiveSiteTheme> {
  const pinned = process.env.NEXT_PUBLIC_ACTIVE_THEME;
  if (pinned) return { id: resolveSiteTheme(pinned), css: null };
  const adminApi = process.env.ADMIN_API_URL;
  if (!adminApi) return fallback;
  try {
    const response = await fetch(`${adminApi}/public/site-theme`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
      next: { revalidate: TTL_SECONDS },
    });
    if (!response.ok) return unanswered();
    const answer = (await response.json()) as Partial<PublicSiteTheme> | null;
    if (isBuiltInSiteTheme(answer?.theme)) return good({ id: answer.theme, css: null });
    const pkg = answer?.package;
    if (!pkg || pkg.id !== answer?.theme || !/^[a-z][a-z0-9-]{1,39}$/.test(pkg.id)
      || typeof pkg.version !== 'string' || !/^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(pkg.version)) return unanswered();
    const url = new URL('/public/themes/' + pkg.id + '/' + pkg.version + '/theme.css', adminApi);
    const css = await packageCss(url.href, pkg.id);
    return css ? good({ id: pkg.id, css }) : unanswered();
  } catch (error) {
    logger.debug('[site-theme] Site theme unavailable, using the last one or the default', { error: error instanceof Error ? error.message : String(error) });
    return unanswered();
  }
}
