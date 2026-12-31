/**
 * Where people get a brand's apps: the public store pages of the apps its registry entry says are published
 * (`brand.stores`). One source for every page that offers an app. To add a listing, add the app there.
 */
import type { Brand, LocalizedText, StoreApp } from './types.ts';

export type AppStoreId = 'googlePlay' | 'appStore';

export interface StoreListing {
  app: StoreApp;
  store: AppStoreId;
  /** The store's page of the app, in each language of the site. */
  url: LocalizedText;
}

const STORE_APPS: readonly StoreApp[] = ['viewer', 'studio'];

/**
 * The listings to offer in this environment, by its own name (`ENVIRONMENT`, `NEXTJS_ENV`). Production only: the
 * apps of QA and stage are test builds, in no store. An unknown or missing name offers nothing.
 */
export function storeListings(brand: Brand, environment: string | undefined): StoreListing[] {
  if (environment !== 'production') return [];
  return STORE_APPS.flatMap((app): StoreListing[] => {
    const listings: StoreListing[] = [];
    const packageName = brand.stores?.googlePlay?.includes(app) ? brand.apps.android?.[app] : undefined;
    if (packageName) {
      const page = `https://play.google.com/store/apps/details?id=${encodeURIComponent(packageName)}`;
      listings.push({ app, store: 'googlePlay', url: { en: `${page}&hl=en`, ar: `${page}&hl=ar` } });
    }
    const appleId = brand.stores?.appStore?.[app];
    if (appleId) {
      const page = `https://apps.apple.com/app/id${encodeURIComponent(appleId)}`;
      listings.push({ app, store: 'appStore', url: { en: `${page}?l=en`, ar: `${page}?l=ar` } });
    }
    return listings;
  });
}
