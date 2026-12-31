/**
 * A store's own badge, linking to the app's page there. The pictures in public/brand/stores are the stores' files,
 * unchanged: never recolour, crop or redraw them. Where they come from:
 *   Google Play  play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png
 *                rules: partnermarketinghub.withgoogle.com, Google Play, "Lockups, icons, & badges"
 *   App Store    tools.applemediaservices.com/api/badges/download-on-the-app-store/black/en-us
 */
import type { AppStoreId } from '@al-ummah/tenancy';
import { APPS_COPY, type AppLocale } from '@/lib/apps/copy';
import type { StoreListing } from '@/lib/apps/stores';

/**
 * Google: at least 28px high, a quarter of its height clear on every side (its file has that margin inside), and never
 * smaller than another store's badge. Both badges are 48px high here; `className` lines up their edges.
 */
const BADGES: Record<AppStoreId, { src: Record<AppLocale, string>; width: number; height: number; className: string }> = {
  googlePlay: {
    // Google's public Arabic file still has the old logo, which its rules forbid. The current one is only in its partner
    // hub: put it here when we have it, and the caption below goes
    src: { en: '/brand/stores/google-play-en.png', ar: '/brand/stores/google-play-en.png' },
    width: 186,
    height: 72,
    className: '-ms-3',
  },
  appStore: {
    src: { en: '/brand/stores/app-store-en.svg', ar: '/brand/stores/app-store-en.svg' },
    width: 144,
    height: 48,
    className: 'my-3',
  },
};

export function StoreBadge({ listing, locale, testId }: { listing: StoreListing; locale: AppLocale; testId: string }) {
  const copy = APPS_COPY[locale];
  const badge = BADGES[listing.store];
  const src = badge.src[locale];
  // A badge without Arabic words says them under the picture
  const caption = locale === 'ar' && src === badge.src.en;
  return (
    <a
      href={listing.url[locale]}
      rel="noopener"
      aria-label={`${copy.storeBadges[listing.store]}: ${copy.appNames[listing.app].name}`}
      data-testid={testId}
      className={`inline-block max-w-full shrink-0 rounded-xl text-foreground no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${badge.className}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- the store's file as it is: an optimiser would change it */}
      <img src={src} alt="" width={badge.width} height={badge.height} className="block h-auto max-w-full" />
      {caption ? <span className="block px-3 pb-1 text-sm font-medium">{copy.storeBadges[listing.store]}</span> : null}
    </a>
  );
}
