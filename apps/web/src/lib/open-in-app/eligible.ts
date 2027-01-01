/**
 * Who gets the "Open in app" bar (wiki AUN-APP-UPDATES §14.2): an Android phone, on a brand whose viewer app is on Google
 * Play, whose visitor has not closed it. Decided on the server from the request. Pages are made per request and never kept
 * in a shared cache, so one device's answer never reaches another.
 */
import { isCrawlerUserAgent } from '@al-ummah/shared-types';
import { pageStoreListings } from '@/lib/apps/stores';
import { pageBrand } from '@/lib/brand';
import { OPEN_IN_APP_CLOSED } from './cookie';

export interface OpenInApp {
  packageName: string;
  /** The app opens the addresses of this host only */
  webHost: string;
  icon: string;
  storeUrl: { en: string; ar: string };
}

/** Android without "Mobile" is a tablet or a TV; some TVs, headsets and old Windows phones say both */
const NOT_A_PHONE = /\bTV\b|GoogleTV|SmartTV|BRAVIA|\bAFT[A-Z0-9]|CrKey|OculusBrowser|\bQuest\b|\bTablet\b|Windows Phone/i;
/** Telegram's own browser names itself; the shared crawler list means Telegram's link previews */
const TELEGRAM_BROWSER = /Telegram-Android\/\S*/gi;

export function isAndroidPhone(userAgent: string | null | undefined): boolean {
  const ua = userAgent ?? '';
  return /\bAndroid\b/.test(ua) && /\bMobile\b/.test(ua) && !NOT_A_PHONE.test(ua) && !isCrawlerUserAgent(ua.replace(TELEGRAM_BROWSER, ''));
}

export function openInAppFor(userAgent: string | null | undefined, cookie: string | undefined, listings = pageStoreListings()): OpenInApp | null {
  if (cookie === OPEN_IN_APP_CLOSED || !isAndroidPhone(userAgent)) return null;
  const listing = listings.find(({ app, store }) => app === 'viewer' && store === 'googlePlay');
  const brand = pageBrand();
  const packageName = brand.apps.android?.viewer;
  const webHost = brand.domains.production.web;
  if (!listing || !packageName || !webHost) return null;
  return { packageName, webHost, icon: brand.icons.icon192, storeUrl: { en: listing.url.en, ar: listing.url.ar ?? listing.url.en } };
}
