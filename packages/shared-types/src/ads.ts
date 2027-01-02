/**
 * Our own ads (wiki AUN-ADS, docs/features/ads.md): quiet cards on Home and the video page, placed by our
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

/** An ad shows in a language only when its texts exist in that language. */
export const AD_LANGUAGES = ['en', 'ar'] as const;
export type AdLanguage = (typeof AD_LANGUAGES)[number];
export const isAdLanguage = (v: unknown): v is AdLanguage => (AD_LANGUAGES as readonly unknown[]).includes(v);

/** How often a campaign is picked beside the others: normal, more often, most often. */
export const AD_WEIGHTS = [1, 2, 3] as const;
export type AdWeight = (typeof AD_WEIGHTS)[number];

/** `own`: our own apps and pages. They carry the same "Ad" label. */
export const AD_SPONSOR_KINDS = ['sponsor', 'own'] as const;
export type AdSponsorKind = (typeof AD_SPONSOR_KINDS)[number];

export const AD_SURFACE_LABELS: Readonly<Record<AdSurface, AdText>> = Object.freeze({
  home: { en: 'Home', ar: 'الرئيسية' },
  watch: { en: 'Video page', ar: 'صفحة المرئي' },
});

export const AD_PLATFORM_LABELS: Readonly<Record<AdPlatform, AdText>> = Object.freeze({
  web: { en: 'Website', ar: 'الموقع' },
  android: { en: 'Android', ar: 'أندرويد' },
  ios: { en: 'iPhone and iPad', ar: 'آيفون وآيباد' },
  macos: { en: 'Mac', ar: 'ماك' },
  desktop: { en: 'Windows and Linux', ar: 'ويندوز ولينكس' },
  tv: { en: 'TV', ar: 'التلفاز' },
});

export const AD_LANGUAGE_LABELS: Readonly<Record<AdLanguage, AdText>> = Object.freeze({
  en: { en: 'English', ar: 'الإنجليزية' },
  ar: { en: 'Arabic', ar: 'العربية' },
});

export const AD_WEIGHT_LABELS: Readonly<Record<AdWeight, AdText>> = Object.freeze({
  1: { en: 'Normal', ar: 'عادي' },
  2: { en: 'More often', ar: 'أكثر' },
  3: { en: 'Most often', ar: 'الأكثر' },
});

// ---------------------------------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------------------------------

/** What is stored. `approved` keeps showing its approved revision while a newer one waits. */
export const AD_CAMPAIGN_STATUSES = ['draft', 'approved', 'stopped'] as const;
export type AdCampaignStatus = (typeof AD_CAMPAIGN_STATUSES)[number];

/** What a campaign is doing now: the stored status read with its dates, and for a draft whether it waits for approval. */
export const AD_CAMPAIGN_STATES = ['draft', 'pending', 'scheduled', 'showing', 'stopped', 'ended'] as const;
export type AdCampaignState = (typeof AD_CAMPAIGN_STATES)[number];

export const AD_CAMPAIGN_STATE_LABELS: Readonly<Record<AdCampaignState, AdText>> = Object.freeze({
  draft: { en: 'Draft', ar: 'مسودة' },
  pending: { en: 'Waiting for approval', ar: 'في انتظار الموافقة' },
  scheduled: { en: 'Approved, not started', ar: 'معتمدة ولم تبدأ' },
  showing: { en: 'Showing', ar: 'معروضة' },
  stopped: { en: 'Stopped', ar: 'موقوفة' },
  ended: { en: 'Ended', ar: 'منتهية' },
});

/** `startsAt`/`endsAt` (ISO, UTC) are those of the approved revision. The end is the first moment it no longer shows. */
export function adCampaignState(c: { status: AdCampaignStatus; startsAt: string | null; endsAt: string | null; waiting?: boolean }, now: number): AdCampaignState {
  if (c.status === 'draft') return c.waiting ? 'pending' : 'draft';
  if (c.status === 'stopped') return 'stopped';
  const start = Date.parse(c.startsAt ?? '');
  const end = Date.parse(c.endsAt ?? '');
  // Dates that can't be read never show
  if (Number.isNaN(start) || Number.isNaN(end) || now >= end) return 'ended';
  return now < start ? 'scheduled' : 'showing';
}

/** The approver ticks each of these; the server refuses an approval without all of them (wiki AUN-ADS §6). */
export const AD_APPROVAL_CHECKS = ['sponsor_real', 'nothing_refused', 'true_and_suitable', 'link_opens'] as const;
export type AdApprovalCheck = (typeof AD_APPROVAL_CHECKS)[number];

export const AD_APPROVAL_CHECK_LABELS: Readonly<Record<AdApprovalCheck, AdText>> = Object.freeze({
  sponsor_real: { en: 'The sponsor is who it says it is', ar: 'الراعي هو من يقول إنه هو' },
  nothing_refused: { en: 'Nothing from the list of what we refuse', ar: 'لا شيء من قائمة ما نرفضه' },
  true_and_suitable: { en: 'The words are plain and true, and suit a 13-year-old', ar: 'الكلام واضح وصادق ويناسب من عمره ثلاث عشرة سنة' },
  link_opens: { en: 'The link opens the page it promises', ar: 'الرابط يفتح الصفحة التي يعد بها' },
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

/** The moments of a campaign that runs from `firstDay` to the end of `lastDay`. Null when a day is wrong or they are the wrong way round. */
export function adWindow(firstDay: string, lastDay: string): { startsAt: string; endsAt: string } | null {
  const start = adDayStart(firstDay);
  if (!start || !adDayStart(lastDay) || lastDay < firstDay) return null;
  const end = adDayStart(nextDay(lastDay));
  return end ? { startsAt: start.toISOString(), endsAt: end.toISOString() } : null;
}

/** The first and last day (US Eastern) of a stored window, for the form. */
export function adWindowDays(startsAt: string, endsAt: string): { firstDay: string; lastDay: string } {
  return { firstDay: easternParts(Date.parse(startsAt)).day, lastDay: easternParts(Date.parse(endsAt) - 1).day };
}

// ---------------------------------------------------------------------------------------------------
// GET /api/ads
// ---------------------------------------------------------------------------------------------------

export const ADS_VERSION = 1;
/** Creatives in one answer, at most. */
export const ADS_MAX = 10;
/** How long browsers, apps and the edge may keep the answer. */
export const ADS_CACHE_SECONDS = 30;
/** An app never shows an ad from an answer older than this (wiki AUN-ADS §11). */
export const ADS_FRESH_MS = 5 * 60_000;

/** One ad as the public answer carries it. */
export interface AdItem {
  /** The creative: one language of one approved revision. Hide, count and report use it */
  id: string;
  sponsor: { name: string; kind: AdSponsorKind };
  /** Who paid, only when that is someone other than the sponsor */
  paidBy: string | null;
  headline: string;
  body: string | null;
  /** 16:9, from our own domain */
  image: { url: string; alt: string };
  /** `domain` is what the card shows: "Open dalw.example" */
  link: { url: string; domain: string };
  weight: AdWeight;
  /** ISO, UTC. About this ad names these days */
  startsAt: string;
  /** ISO, UTC: the first moment it no longer shows */
  endsAt: string;
}

export interface AdsResponse {
  success: true;
  version: typeof ADS_VERSION;
  ads: AdItem[];
}

/** No ads: also the answer while the switch or the platform is off. */
export const NO_ADS: AdsResponse = Object.freeze({ success: true, version: ADS_VERSION, ads: [] }) as AdsResponse;

const ITEM_KEYS: readonly string[] = ['id', 'sponsor', 'paidBy', 'headline', 'body', 'image', 'link', 'weight', 'startsAt', 'endsAt'];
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

/** The domain a card shows for an address: without "www.". */
export const adLinkDomain = (url: URL): string => url.hostname.replace(/^www\./, '');

/**
 * One ad, or null when it isn't one this build understands. A field it does not know means null too: the server
 * adds a field only when clients without it must not show that ad.
 */
function readAd(v: unknown): AdItem | null {
  if (!isObject(v) || !onlyKeys(v, ITEM_KEYS)) return null;
  const { sponsor, image, link } = v;
  if (!isObject(sponsor) || !onlyKeys(sponsor, SPONSOR_KEYS) || !filled(sponsor.name) || !(AD_SPONSOR_KINDS as readonly unknown[]).includes(sponsor.kind)) return null;
  if (!isObject(image) || !onlyKeys(image, IMAGE_KEYS) || !filled(image.url) || !filled(image.alt)) return null;
  if (!isObject(link) || !onlyKeys(link, LINK_KEYS)) return null;
  const target = httpsUrl(link.url);
  // The card says where it goes, so an address and a domain that differ are refused
  if (!target || link.domain !== adLinkDomain(target)) return null;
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
 * The ad for this page opening: one at random by weight, without those hidden on this device and those outside
 * their dates. The choice is made on the device, so the server never learns who got which ad.
 */
export function pickAd(ads: readonly AdItem[], opts: { hidden: ReadonlySet<string>; now: number; random?: () => number }): AdItem | null {
  const open = ads.filter((ad) => !opts.hidden.has(ad.id) && Date.parse(ad.startsAt) <= opts.now && opts.now < Date.parse(ad.endsAt));
  const total = open.reduce((sum, ad) => sum + ad.weight, 0);
  if (!total) return null;
  let at = (opts.random ?? Math.random)() * total;
  for (const ad of open) {
    at -= ad.weight;
    if (at < 0) return ad;
  }
  return open[open.length - 1] ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Counting: POST /api/ads/count
// ---------------------------------------------------------------------------------------------------

/** `shown`: half the card visible for one second. `opened`: the sponsor's link was pressed. Each once per page opening. */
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

/** A creative's id: `adc_` and 32 hex digits. */
export const AD_CREATIVE_ID = /^adc_[0-9a-f]{32}$/;

/** The message in a body, or null. One with any other field is refused whole. */
export function readAdCount(raw: unknown): AdCountMessage | null {
  if (!isObject(raw) || !onlyKeys(raw, AD_COUNT_FIELDS)) return null;
  const { creative, surface, platform, language, event } = raw;
  if (typeof creative !== 'string' || !AD_CREATIVE_ID.test(creative)) return null;
  if (!isAdSurface(surface) || !isAdPlatform(platform) || !isAdLanguage(language) || !(AD_COUNT_EVENTS as readonly unknown[]).includes(event)) return null;
  return { creative, surface, platform, language, event: event as AdCountEvent };
}

// ---------------------------------------------------------------------------------------------------
// Report this ad
// ---------------------------------------------------------------------------------------------------

/** The reasons of "Report this ad", in the order the sheet shows them. */
export const AD_REPORT_REASONS = ['unsuitable', 'against_teachings', 'misleading', 'bad_link', 'other'] as const;
export type AdReportReason = (typeof AD_REPORT_REASONS)[number];

export const AD_REPORT_REASON_LABELS: Readonly<Record<AdReportReason, AdText>> = Object.freeze({
  unsuitable: { en: 'Not modest, or not suitable for teenagers', ar: 'غير محتشم أو لا يناسب المراهقين' },
  against_teachings: { en: 'Against Islamic teachings', ar: 'مخالف لتعاليم الإسلام' },
  misleading: { en: 'Misleading or a scam', ar: 'مضلِّل أو احتيالي' },
  bad_link: { en: 'The link is broken or unsafe', ar: 'الرابط معطّل أو غير آمن' },
  other: { en: 'Something else', ar: 'سبب آخر' },
});

/** The note of a report, at most. */
export const AD_REPORT_NOTE_MAX = 1000;

const AD_REPORT_TAG = /^\[ad ([a-z_]+)(?: ([a-z]+))?\](?:\n|$)/;

/**
 * The text of an ad's report as the reports table keeps it: what was chosen and where the ad was, in a first line of
 * its own, then the note. `readAdReport` takes it apart again.
 */
export const adReportText = (r: { reason: AdReportReason; surface: AdSurface | null; note: string }): string =>
  [`[ad ${r.reason}${r.surface ? ` ${r.surface}` : ''}]`, r.note].filter(Boolean).join('\n');

export function readAdReport(text: string | null | undefined): { reason: AdReportReason; surface: AdSurface | null; note: string } | null {
  const m = AD_REPORT_TAG.exec(text ?? '');
  if (!m || !(AD_REPORT_REASONS as readonly string[]).includes(m[1]!)) return null;
  return { reason: m[1] as AdReportReason, surface: isAdSurface(m[2]) ? m[2] : null, note: text!.slice(m[0].length) };
}

/** What is kept as the reason of a stop or a refusal when nobody wrote one; shown as its label. */
export const AD_REASON_CODES = ['after_report'] as const;
export type AdReasonCode = (typeof AD_REASON_CODES)[number];

export const AD_REASON_CODE_LABELS: Readonly<Record<AdReasonCode, AdText>> = Object.freeze({
  after_report: { en: 'After a report', ar: 'بعد بلاغ' },
});

/** The reason of a stop or a refusal in words: what the admin wrote, or the label of a code. */
export const adReasonText = (reason: string, lang: AdLanguage): string =>
  (AD_REASON_CODES as readonly string[]).includes(reason) ? AD_REASON_CODE_LABELS[reason as AdReasonCode][lang] : reason;
