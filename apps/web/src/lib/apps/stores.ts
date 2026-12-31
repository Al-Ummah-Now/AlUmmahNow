/**
 * The store pages this site offers its apps from: the brand's registry (packages/tenancy `brand.stores`), on
 * production only. Works on the server and in the browser.
 */
import { storeListings, type AppStoreId, type StoreListing } from '@al-ummah/tenancy';
import type { PublicDownloadPlatform } from '@al-ummah/shared-types';
import { pageBrand } from '@/lib/brand';
import { getEnvironment } from '@/lib/runtime-config';
import { APPS_COPY, type AppLocale } from './copy';

export type { StoreListing };

export const pageStoreListings = (): StoreListing[] => storeListings(pageBrand(), getEnvironment());

const STORE_PLATFORMS: Record<AppStoreId, readonly PublicDownloadPlatform[]> = {
  googlePlay: ['android'],
  appStore: ['ios', 'ipados'],
};

/** The store has the app for a visitor on this system. */
export const isStoreFor = (listing: StoreListing, platform: PublicDownloadPlatform | null): boolean =>
  platform !== null && STORE_PLATFORMS[listing.store].includes(platform);

const OPERATING_SYSTEMS: Record<AppStoreId, string> = { googlePlay: 'Android', appStore: 'iOS' };

/** schema.org data of the apps in a store. Only what the store page says too: no rating. */
export function storeAppsLd(locale: AppLocale, stores: readonly StoreListing[]): Record<string, unknown>[] {
  return stores.map(({ app, store, url }) => ({
    '@context': 'https://schema.org',
    '@type': 'MobileApplication',
    name: APPS_COPY[locale].appNames[app].name,
    description: APPS_COPY[locale].appNames[app].description,
    operatingSystem: OPERATING_SYSTEMS[store],
    applicationCategory: 'MultimediaApplication',
    inLanguage: ['en', 'ar'],
    url: url[locale],
    installUrl: url[locale],
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  }));
}
