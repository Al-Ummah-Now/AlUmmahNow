/**
 * Headings of the ranked video rails (wiki E07 "Discovery ranking"): the home page rails, Explore's
 * Trending and the sections page. The API says which list a rail is showing right now
 * (`info.label` / `metadata.rail.label` / `rail.label`): with too little viewer signal Trending
 * reads "New this week" and Popular reads "Featured", so a heading never claims more than the
 * list is. en/ar, shared by the web static fallback and the api-videos translation seed.
 *
 * Tone (wiki "Copy Tone Guide"): videos, channels, watch; Arabic says «مرئي / مرئيات», never «فيديو».
 */

/** Every label the ranking can give a rail (api-videos RailLabel). */
export const RAIL_LABELS = [
  'trending_today',
  'trending_this_week',
  'trending_this_month',
  'popular',
  'new_today',
  'new_this_week',
  'new_this_month',
  'latest',
  'featured',
  'top',
] as const;
export type RailLabelKey = (typeof RAIL_LABELS)[number];

export interface RailTranslations {
  /** Heading per label; `top` takes `{category}` */
  labels: Record<RailLabelKey, string>;
  /** Link to the full list */
  seeAll: string;
  /** Accessible name of the "See all" link, `{rail}` is the heading */
  seeAllLabel: string;
  /** Accessible names of the rail's scroll buttons */
  previous: string;
  next: string;
  /** The same buttons on a row of live streams */
  previousLive: string;
  nextLive: string;
  /** And on the row of subscribed channels */
  previousChannels: string;
  nextChannels: string;
  /** And on the row of Shorts, with its heading (also the title of the page with all of them) */
  previousShorts: string;
  nextShorts: string;
  shorts: string;
  /** The page with all Shorts, for search engines */
  shortsDescription: string;
  /** In the Shorts player: one that did not load (removed, or no connection), with "Try again" beside it */
  shortFailed: string;
  shortFailedHint: string;
  /** Only Shorts of blocked channels came in the last pages: with the Next button, and on a phone by swiping */
  shortsKeepLooking: string;
  shortsKeepLookingSwipe: string;
}

export const RAILS_EN: RailTranslations = {
  labels: {
    trending_today: 'Trending today',
    trending_this_week: 'Trending this week',
    trending_this_month: 'Trending this month',
    popular: 'Popular',
    new_today: 'New today',
    new_this_week: 'New this week',
    new_this_month: 'New this month',
    latest: 'Latest videos',
    featured: 'Recommended',
    top: 'Top in {category}',
  },
  seeAll: 'See all',
  seeAllLabel: 'See all: {rail}',
  previous: 'Previous videos',
  next: 'More videos',
  previousLive: 'Previous live streams',
  nextLive: 'More live streams',
  previousChannels: 'Previous channels',
  nextChannels: 'More channels',
  previousShorts: 'Previous Shorts',
  nextShorts: 'More Shorts',
  shorts: 'Shorts',
  shortsDescription: 'The newest Shorts from every channel.',
  shortFailed: 'This Short did not load',
  shortFailedHint: 'It may have been removed, or the connection was lost.',
  shortsKeepLooking: 'Nothing new yet. Press Next to keep looking.',
  shortsKeepLookingSwipe: 'Nothing new yet. Swipe up to keep looking.',
};

export const RAILS_AR: RailTranslations = {
  labels: {
    trending_today: 'الرائج اليوم',
    trending_this_week: 'الرائج هذا الأسبوع',
    trending_this_month: 'الرائج هذا الشهر',
    popular: 'الأكثر مشاهدة',
    new_today: 'جديد اليوم',
    new_this_week: 'جديد هذا الأسبوع',
    new_this_month: 'جديد هذا الشهر',
    latest: 'أحدث المرئيات',
    featured: 'موصى به',
    top: 'الأبرز في {category}',
  },
  seeAll: 'عرض الكل',
  seeAllLabel: 'عرض الكل: {rail}',
  previous: 'المرئيات السابقة',
  next: 'مرئيات أخرى',
  previousLive: 'البثوث المباشرة السابقة',
  nextLive: 'بثوث مباشرة أخرى',
  previousChannels: 'القنوات السابقة',
  nextChannels: 'قنوات أخرى',
  previousShorts: 'المقاطع القصيرة السابقة',
  nextShorts: 'مقاطع قصيرة أخرى',
  shorts: 'المقاطع القصيرة',
  shortsDescription: 'أحدث المقاطع القصيرة من كل القنوات.',
  shortFailed: 'لم يُحمَّل هذا المقطع القصير',
  shortFailedHint: 'ربما حُذف، أو انقطع الاتصال.',
  shortsKeepLooking: 'لا جديد بعد. اضغط «التالي» لمتابعة البحث.',
  shortsKeepLookingSwipe: 'لا جديد بعد. اسحب للأعلى لمتابعة البحث.',
};

/** The heading for a rail label, or null for a label this build does not know (show a default). */
export function railHeading(t: RailTranslations, label: string | null | undefined, category?: string | null): string | null {
  if (!label || !(RAIL_LABELS as readonly string[]).includes(label)) return null;
  const text = t.labels[label as RailLabelKey];
  return label === 'top' ? (category ? text.replace('{category}', category) : null) : text;
}
