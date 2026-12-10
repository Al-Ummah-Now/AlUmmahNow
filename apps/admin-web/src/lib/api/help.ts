'use server';

/**
 * The help panel's page (wiki AUN-ADMIN-HELP "Help beside the page"): one article of the synced guide,
 * resolved for drawing, by help id (a page id or alias, a card's or badge's tip id) or by the admin page
 * it explains. Read-only; every admin role reads every page (AH-D5).
 */
import { getLocale } from '@/i18n/server';
import { loadGuide } from '@/lib/help/guide';
import { areaForRoute, areaViews, findHelp, pageForRoute, pageView, type HelpAreaView, type HelpPageView } from '@/lib/help/guide-model';

export type HelpPanelResult =
  | { state: 'page'; page: HelpPageView; anchor: string | null; commit: string }
  /** No article explains this admin page yet: the articles of its area instead */
  | { state: 'no-article'; area: HelpAreaView | null }
  /** A help id this copy does not have */
  | { state: 'unknown' }
  /** Not synced yet, or admin-api could not answer */
  | { state: 'unavailable' };

const HELP_ID = /^[A-Za-z0-9._-]{1,200}$/;
const ANCHOR = /^[A-Za-z0-9_-]{1,120}$/;

export async function helpPanelPage(input: { id?: string | null; anchor?: string | null; route?: string | null }): Promise<HelpPanelResult> {
  const locale = await getLocale();
  const loaded = await loadGuide(locale);
  if (loaded.state !== 'ready') return { state: 'unavailable' };
  const { guide } = loaded;
  const anchorIn = typeof input.anchor === 'string' && ANCHOR.test(input.anchor) ? input.anchor : null;

  if (typeof input.id === 'string' && input.id) {
    if (!HELP_ID.test(input.id)) return { state: 'unknown' };
    const found = findHelp(guide, input.id);
    if (!found) return { state: 'unknown' };
    return { state: 'page', page: pageView(guide, found.page), anchor: anchorIn ?? found.anchor, commit: guide.commit };
  }

  const route = typeof input.route === 'string' && input.route.startsWith('/') && input.route.length <= 512 ? input.route : '/';
  const page = pageForRoute(guide, route);
  if (page) return { state: 'page', page: pageView(guide, page), anchor: anchorIn, commit: guide.commit };
  const area = areaForRoute(guide, route);
  return { state: 'no-article', area: area ? (areaViews(guide).find((a) => a.id === area.id) ?? null) : null };
}
