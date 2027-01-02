/**
 * Direct ads (wiki AUN-ADS, docs/features/ads.md): quiet cards on Home and the video page, placed by our
 * team in the videos admin. No ad network, no SDK, no advertising ID.
 *
 * This module is pure and is what every side shares: the places, platforms and languages, the public answer of
 * `GET /api/ads` and how a client reads and picks from it, the counting message, and the dates. What an admin
 * may enter is in ads-input.ts; which videos may have an ad beside them in ads-allowed.ts.
 */

export interface AdText {
  en: string;
  ar: string;
}

// ---------------------------------------------------------------------------------------------------
// Where
// ---------------------------------------------------------------------------------------------------

/** The places an ad can be: its own row on Home, and the video page. One ad per page. */
export const AD_SURFACES = ['home', 'watch'] as const;
export type AdSurface = (typeof AD_SURFACES)[number];
export const isAdSurface = (v: unknown): v is AdSurface => (AD_SURFACES as readonly unknown[]).includes(v);

export const AD_PLATFORMS = ['web', 'android', 'ios', 'macos', 'desktop', 'tv'] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];
export const isAdPlatform = (v: unknown): v is AdPlatform => (AD_PLATFORMS as readonly unknown[]).includes(v);

/** The platforms that may be given ads now (wiki AUN-ADS §2). The others wait for their store's answer. */
export const AD_PLATFORMS_OPEN: readonly AdPlatform[] = Object.freeze(['web', 'android', 'ios', 'macos'] as const);

export const AD_LANGUAGES = ['en', 'ar'] as const;
export type AdLanguage = (typeof AD_LANGUAGES)[number];
export const isAdLanguage = (v: unknown): v is AdLanguage => (AD_LANGUAGES as readonly unknown[]).includes(v);

/** How an ad stands beside the others in its place: only the highest there shows, and equal ones take turns. */
export const AD_WEIGHTS = [1, 2, 3] as const;
export type AdWeight = (typeof AD_WEIGHTS)[number];

/** The only kind there is. The answer names it because apps that are out read it. */
export const AD_SPONSOR_KIND = 'sponsor';
export type AdSponsorKind = typeof AD_SPONSOR_KIND;

export const AD_PRIORITIES = ['high', 'normal', 'low'] as const;
export type AdPriority = (typeof AD_PRIORITIES)[number];
export const AD_PRIORITY_WEIGHTS: Readonly<Record<AdPriority, AdWeight>> = Object.freeze({ high: 3, normal: 2, low: 1 });

export const AD_PRIORITY_LABELS: Readonly<Record<AdPriority, AdText>> = Object.freeze({
  high: { en: 'High', ar: 'عالية' },
  normal: { en: 'Normal', ar: 'عادية' },
  low: { en: 'Low', ar: 'منخفضة' },
});

export const AD_SURFACE_LABELS: Readonly<Record<AdSurface, AdText>> = Object.freeze({
  home: { en: 'Home', ar: 'الرئيسية' },
  watch: { en: 'Video page', ar: 'صفحة المرئي' },
});

// ---------------------------------------------------------------------------------------------------
// Dates: set as whole days in US Eastern, stored in UTC
// ---------------------------------------------------------------------------------------------------

export const AD_TIME_ZONE = 'America/New_York';
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The next calendar day of a `YYYY-MM-DD` (no time zone involved). */
function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** The day and hour in US Eastern of a moment. */
function easternParts(ms: number): { day: string; hour: number } {
  // locale-format: machine (read as numbers, never shown)
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: AD_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/** The US Eastern day of a moment. */
export const adDayOf = (ms: number): string => easternParts(ms).day;
/** `day` and the days before it, newest first. */
export function adDaysBack(day: string, count: number): string[] {
  const at = Date.parse(`${day}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => new Date(at - i * 86_400_000).toISOString().slice(0, 10));
}

/** Midnight US Eastern at the start of `day`, or null for a day that does not exist. The clocks change at 2, so midnight is never doubled or missing. */
export function adDayStart(day: string): Date | null {
  const m = DAY.exec(day);
  if (!m) return null;
  const utc = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== day) return null;
  for (const offset of [4, 5]) {
    const at = utc + offset * 3_600_000;
    const there = easternParts(at);
    if (there.day === day && there.hour === 0) return new Date(at);
  }
  return null;
}

/** From the start of `firstDay` to the end of `lastDay`; a day that is null leaves that side open. Null when a day is wrong or they are the wrong way round. */
export function adWindow(firstDay: string | null, lastDay: string | null): { startsAt: string | null; endsAt: string | null } | null {
  const start = firstDay === null ? null : adDayStart(firstDay);
  const end = lastDay !== null && adDayStart(lastDay) ? adDayStart(nextDay(lastDay)) : null;
  if ((firstDay !== null && !start) || (lastDay !== null && !end) || (firstDay !== null && lastDay !== null && lastDay < firstDay)) return null;
  return { startsAt: start?.toISOString() ?? null, endsAt: end?.toISOString() ?? null };
}

/** The first and last day (US Eastern) of a stored window, for the form. */
export function adWindowDays(startsAt: string | null, endsAt: string | null): { firstDay: string | null; lastDay: string | null } {
  return { firstDay: startsAt && adDayOf(Date.parse(startsAt)), lastDay: endsAt && adDayOf(Date.parse(endsAt) - 1) };
}

// ---------------------------------------------------------------------------------------------------
// GET /api/ads
// ---------------------------------------------------------------------------------------------------

export const ADS_VERSION = 1;
/** Ads in one answer, at most. */
export const ADS_MAX = 10;
/** How long browsers, apps and the edge may keep the answer. */
export const ADS_CACHE_SECONDS = 30;
/** An app never shows an ad from an answer older than this (wiki AUN-ADS §11). */
export const ADS_FRESH_MS = 5 * 60_000;

/** One ad as the public answer carries it. */
export interface AdItem {
  /** Hide, count and report use it */
  id: string;
  /** `name`: the site the link opens, or the app */
  sponsor: { name: string; kind: AdSponsorKind };
  /** Always null, like `body`; `headline` and the picture's `alt` are the name. Apps that are out read them */
  paidBy: string | null;
  headline: string;
  body: string | null;
  /** 16:9, from our own domain; the still of an ad that is a video */
  image: { url: string; alt: string };
  /** The video, 16:9 or cropped to it, on our own domain. Only the website is sent one: apps that are out leave out an ad with a field they don't know */
  video?: string;
  link: { url: string; domain: string };
  weight: AdWeight;
  /** ISO, UTC */
  startsAt: string;
  /** ISO, UTC: the first moment it no longer shows. Far away when it has no last day */
  endsAt: string;
}

export interface AdsResponse {
  success: true;
  version: typeof ADS_VERSION;
  ads: AdItem[];
}

/** No ads: also the answer while the switch or the platform is off. */
export const NO_ADS: AdsResponse = Object.freeze({ success: true, version: ADS_VERSION, ads: [] }) as AdsResponse;

const ITEM_KEYS: readonly string[] = ['id', 'sponsor', 'paidBy', 'headline', 'body', 'image', 'video', 'link', 'weight', 'startsAt', 'endsAt'];
const SPONSOR_KEYS: readonly string[] = ['name', 'kind'];
const IMAGE_KEYS: readonly string[] = ['url', 'alt'];
const LINK_KEYS: readonly string[] = ['url', 'domain'];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));
const filled = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const filledOrNull = (v: unknown) => v === null || filled(v);

function httpsUrl(v: unknown): URL | null {
  if (typeof v !== 'string') return null;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The domain of an address as people know it: without "www.". */
export const adLinkDomain = (url: URL): string => url.hostname.replace(/^www\./, '');

/**
 * One ad, or null when it isn't one this build understands. A field it does not know means null too: the server
 * adds a field only when clients without it must not show that ad.
 */
function readAd(v: unknown): AdItem | null {
  if (!isObject(v) || !onlyKeys(v, ITEM_KEYS)) return null;
  const { sponsor, image, link } = v;
  if (!isObject(sponsor) || !onlyKeys(sponsor, SPONSOR_KEYS) || !filled(sponsor.name) || sponsor.kind !== AD_SPONSOR_KIND) return null;
  if (!isObject(image) || !onlyKeys(image, IMAGE_KEYS) || !filled(image.url) || !filled(image.alt)) return null;
  if (!isObject(link) || !onlyKeys(link, LINK_KEYS)) return null;
  const target = httpsUrl(link.url);
  // The domain says where it goes, so one that differs from the address is refused
  if (!target || link.domain !== adLinkDomain(target)) return null;
  if (v.video !== undefined && !httpsUrl(v.video)) return null;
  if (!filled(v.id) || !filled(v.headline) || !filledOrNull(v.paidBy) || !filledOrNull(v.body)) return null;
  if (!(AD_WEIGHTS as readonly unknown[]).includes(v.weight)) return null;
  if (typeof v.startsAt !== 'string' || typeof v.endsAt !== 'string' || Number.isNaN(Date.parse(v.startsAt)) || Number.isNaN(Date.parse(v.endsAt))) return null;
  return v as unknown as AdItem;
}

/** Reads an answer of `GET /api/ads`. Anything unexpected means fewer ads, never a broken card. */
export function readAds(raw: unknown): AdItem[] {
  if (!isObject(raw) || raw.success !== true || raw.version !== ADS_VERSION || !Array.isArray(raw.ads)) return [];
  return raw.ads.slice(0, ADS_MAX).map(readAd).filter((ad): ad is AdItem => ad !== null);
}

/**
 * The ad for this page opening: one at random among those of the highest weight, without those hidden on this device and
 * those outside their dates. The choice is made on the device, so the server never learns who got which ad.
 */
export function pickAd(ads: readonly AdItem[], opts: { hidden: ReadonlySet<string>; now: number; random?: () => number }): AdItem | null {
  const open = ads.filter((ad) => !opts.hidden.has(ad.id) && Date.parse(ad.startsAt) <= opts.now && opts.now < Date.parse(ad.endsAt));
  const top = Math.max(...open.map((ad) => ad.weight));
  const equal = open.filter((ad) => ad.weight === top);
  return equal[Math.floor((opts.random ?? Math.random)() * equal.length)] ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Counting: POST /api/ads/count
// ---------------------------------------------------------------------------------------------------

/** `shown`: half the card visible for one second. `opened`: its link was pressed. Each once per page opening. */
export const AD_COUNT_EVENTS = ['shown', 'opened'] as const;
export type AdCountEvent = (typeof AD_COUNT_EVENTS)[number];

export const AD_SHOWN_RATIO = 0.5;
export const AD_SHOWN_MS = 1000;
export const AD_COUNT_MAX_BYTES = 256;

/** All a message may hold. Nothing about the person, the page's video, or the device. */
export interface AdCountMessage {
  creative: string;
  surface: AdSurface;
  platform: AdPlatform;
  language: AdLanguage;
  event: AdCountEvent;
}

export const AD_COUNT_FIELDS: readonly (keyof AdCountMessage)[] = Object.freeze(['creative', 'surface', 'platform', 'language', 'event'] as const);

/** An ad's id: `adc_` and 32 hex digits. */
export const AD_ID = /^adc_[0-9a-f]{32}$/;

/** The message in a body, or null. One with any other field is refused whole. */
export function readAdCount(raw: unknown): AdCountMessage | null {
  if (!isObject(raw) || !onlyKeys(raw, AD_COUNT_FIELDS)) return null;
  const { creative, surface, platform, language, event } = raw;
  if (typeof creative !== 'string' || !AD_ID.test(creative)) return null;
  if (!isAdSurface(surface) || !isAdPlatform(platform) || !isAdLanguage(language) || !(AD_COUNT_EVENTS as readonly unknown[]).includes(event)) return null;
  return { creative, surface, platform, language, event: event as AdCountEvent };
}

/** What can be wrong with a link by its address alone (`ads-input.ts` has the rules). */
export const AD_LINK_PROBLEMS = ['invalid', 'not_https', 'has_login', 'has_port', 'not_a_domain', 'shortener', 'download', 'store'] as const;
export type AdLinkProblem = (typeof AD_LINK_PROBLEMS)[number];
