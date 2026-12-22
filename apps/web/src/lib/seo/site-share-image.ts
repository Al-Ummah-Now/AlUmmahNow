/**
 * Share images for page metadata (large previews, 2026-11-15). Every og:image is a 1200x630 JPEG:
 * a page's own card from /og/<kind>/<id>.jpg (lib/share-card), or the site's brand card. With a wide
 * image and `summary_large_image`, WhatsApp, Telegram, iMessage, Facebook/Messenger, LinkedIn, Slack,
 * Discord and X show the big preview (image on top, text under), not the small side thumbnail.
 *
 * Next merges metadata per key, so a page that sets its own `openGraph` or `twitter` replaces the
 * root's and loses the site card unless it lists one: every such page goes through these helpers.
 */
import { CARD_HEIGHT, CARD_TYPE, CARD_WIDTH, siteCardPath } from '@/lib/share-card/layout';
import { pageBrand } from '@/lib/brand';

/**
 * The brand's art, 1200x630 (Al Ummah Now's: public/brand/og-mosque-night.jpg, same file as www). A new picture gets
 * a new file name: chat apps keep the old one for an address they already know.
 */
export const siteShareImage = () => ({ url: siteCardPath(), width: CARD_WIDTH, height: CARD_HEIGHT, type: CARD_TYPE }) as const;

/** The X card for every page with a share image (the watch page keeps its player card) */
export const LARGE_CARD = 'summary_large_image' as const;

export type OgImage = { url: string; secureUrl?: string; type: string; width: number; height: number; alt?: string };

/** og:image for a page: its own card (a 1200x630 /og/ URL), else the site's. */
export function ogImages(card: string | null | undefined, alt?: string): OgImage[] {
  const image: OgImage = card ? { url: card, secureUrl: card, type: CARD_TYPE, width: CARD_WIDTH, height: CARD_HEIGHT } : { ...siteShareImage() };
  return [alt ? { ...image, alt } : image];
}

/** twitter:image for a page: its own card, else the site's. */
export function twitterImages(card: string | null | undefined): string[] {
  return [card || siteCardPath()];
}

/** The brand's X account, if it has one: a page that sets its own `twitter` object replaces the root's twitter:site */
export const twitterSite = (): string | undefined => pageBrand().social?.x;

/**
 * The root layout's `other` tags. A page that sets `other` replaces them (Next merges metadata
 * one key deep), so it spreads these first.
 */
export const SITE_OTHER_META = { referrer: 'origin' } as const;

/**
 * og:locale and og:locale:alternate for a page in `locale` (Facebook, LinkedIn and Telegram read
 * them; the watch page always had them). A page that sets `openGraph` replaces the root's.
 */
export function ogLocale(locale: string): { locale: string; alternateLocale: string[] } {
  return locale === 'ar' ? { locale: 'ar_AR', alternateLocale: ['en_US'] } : { locale: 'en_US', alternateLocale: ['ar_AR'] };
}
