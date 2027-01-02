/**
 * What an admin may enter for an ad (wiki AUN-ADS §3, §4, §9): the same rules for the form and the server. The link
 * rules here are those the address alone can answer; admin-api also opens the link and follows it.
 */
import './zod-setup.ts';
import * as z from 'zod';
import { AD_LANGUAGES, AD_PLATFORMS_OPEN, AD_SPONSOR_KINDS, AD_SURFACES, AD_WEIGHTS, adLinkDomain, adWindow, type AdPlatform, type AdSponsorKind } from './ads.ts';

export const AD_LIMITS = Object.freeze({ headline: 60, body: 120, alt: 200, sponsorName: 80, campaignName: 80, note: 1000, url: 500, reason: 500 });

// ---------------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------------

export const AD_LINK_PROBLEMS = ['invalid', 'not_https', 'has_login', 'has_port', 'not_a_domain', 'shortener', 'download', 'store', 'other_domain'] as const;
export type AdLinkProblem = (typeof AD_LINK_PROBLEMS)[number];

/** Addresses that hide where they go. */
const SHORTENERS: ReadonlySet<string> = new Set([
  'bit.ly', 'buff.ly', 'cutt.ly', 'goo.gl', 'is.gd', 'lnkd.in', 'ow.ly', 'rb.gy', 'rebrand.ly', 'shorturl.at', 't.co', 't.ly', 'tiny.cc', 'tinyurl.com', 'v.gd', 'linktr.ee',
]);
/** Files that install or unpack something. */
const DOWNLOAD = /\.(apk|aab|apks|xapk|ipa|exe|msi|msix|appx|dmg|pkg|deb|rpm|flatpak|appimage|jar|bat|cmd|ps1|sh|scr|iso|zip|rar|7z|tar|gz|tgz)$/i;
const STORES: ReadonlySet<string> = new Set(['play.google.com', 'apps.apple.com', 'itunes.apple.com', 'apps.microsoft.com']);
/** Names that only mean something inside a network. */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|onion|arpa)$/;

/** The brand's own apps in the stores: the only store pages an ad may open. */
export interface AdOwnApps {
  androidPackages: readonly string[];
  appleIds: readonly string[];
}

/** `host` is `site` or below it ("give.dalw.example" for "dalw.example"). */
export function adHostWithin(host: string, site: string): boolean {
  const own = site.replace(/^www\./, '');
  return host === own || host.endsWith(`.${own}`);
}

function isOwnStorePage(url: URL, apps: AdOwnApps | undefined): boolean {
  if (!apps) return false;
  if (url.hostname === 'play.google.com') return url.pathname === '/store/apps/details' && apps.androidPackages.includes(url.searchParams.get('id') ?? '');
  const apple = url.hostname === 'apps.apple.com' ? /\/id(\d+)\/?$/.exec(url.pathname) : null;
  return !!apple && apps.appleIds.includes(apple[1]!);
}

/** What is wrong with an address by itself, whoever it belongs to. */
function addressProblem(raw: string): { url: URL; problem: null } | { url: null; problem: AdLinkProblem } {
  const no = (problem: AdLinkProblem) => ({ url: null, problem });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return no('invalid');
  }
  if (raw.length > AD_LIMITS.url || raw !== raw.trim()) return no('invalid');
  if (url.protocol !== 'https:') return no('not_https');
  if (url.username || url.password) return no('has_login');
  if (url.port) return no('has_port');
  const host = url.hostname;
  // URL writes every form of an IPv4 address as four numbers, and IPv6 in brackets
  if (host.startsWith('[') || /^[\d.]+$/.test(host) || !host.includes('.') || host.endsWith('.') || LOCAL_NAME.test(host)) return no('not_a_domain');
  return { url, problem: null };
}

/** Why an ad may not open `raw`, or null. `website` is the sponsor's own. */
export function adLinkProblem(raw: string, sponsor: { website: string; kind: AdSponsorKind }, ownApps?: AdOwnApps): AdLinkProblem | null {
  const { url, problem } = addressProblem(raw);
  if (!url) return problem;
  const bare = adLinkDomain(url);
  if (SHORTENERS.has(bare)) return 'shortener';
  if (STORES.has(url.hostname)) return sponsor.kind === 'own' && isOwnStorePage(url, ownApps) ? null : 'store';
  if (DOWNLOAD.test(url.pathname)) return 'download';
  const site = addressProblem(sponsor.website).url;
  return site && adHostWithin(url.hostname, site.hostname) ? null : 'other_domain';
}

/** Why an address can't be a sponsor's website, or null. */
export function adWebsiteProblem(raw: string): AdLinkProblem | null {
  const { url, problem } = addressProblem(raw);
  if (!url) return problem;
  if (SHORTENERS.has(adLinkDomain(url))) return 'shortener';
  return STORES.has(url.hostname) ? 'store' : null;
}

/**
 * What following a link can find, beside what its address says. `not_public`: no such domain, or a private one.
 * `dns_failed`: the name could not be looked up, which says nothing about the page, so it is never counted as a failure.
 */
export type AdLinkCheckProblem = AdLinkProblem | 'not_public' | 'dns_failed' | 'too_many_redirects' | 'unreachable';
/** `seen: false`: the site turned our checker away, so only where the link leads is known. */
export type AdLinkCheck = { ok: true; seen: boolean; finalUrl: string } | { ok: false; problem: AdLinkCheckProblem; status: number | null };

// ---------------------------------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------------------------------

/** What the form writes and the server takes: a JPEG of this size, 16:9. */
export const AD_IMAGE = Object.freeze({ type: 'image/jpeg', width: 1280, height: 720, maxBytes: 1024 * 1024 });
/** The path of a stored picture on our image host; outside production under the environment's own folder. */
export const AD_IMAGE_KEY = /^(?:\/env\/[a-z0-9-]{1,32})?\/ads\/[0-9a-f]{32}\.jpg$/;

// ---------------------------------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------------------------------

/** One line of plain text: no line breaks, and no invisible characters that turn the text around. */
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const line = (max: number) => z.string().trim().min(1).max(max).refine((v) => !CONTROL.test(v), 'control_characters');
const optionalLine = (max: number) => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? null : v ?? null), line(max).nullable());
const note = z.preprocess((v) => (typeof v === 'string' && !v.trim() ? null : v ?? null), z.string().trim().max(AD_LIMITS.note).nullable());
/** Each choice once, in the order of the list. */
const choices = <T extends string>(all: readonly T[]) =>
  z.array(z.enum(all as readonly [T, ...T[]])).min(1).transform((picked) => all.filter((v) => (picked as readonly string[]).includes(v)));

export const AdSponsorInputSchema = z.strictObject({
  nameEn: line(AD_LIMITS.sponsorName),
  nameAr: line(AD_LIMITS.sponsorName),
  website: z.string().trim().superRefine((v, ctx) => {
    const problem = adWebsiteProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  }),
  kind: z.enum(AD_SPONSOR_KINDS),
  /** Only our team sees it. Never a contact person, a price or a contract */
  internalNote: note,
});
export type AdSponsorInput = z.infer<typeof AdSponsorInputSchema>;

/** One language's texts. The picture's description is needed in the same language. */
export const AdTextsSchema = z.strictObject({
  headline: line(AD_LIMITS.headline),
  body: optionalLine(AD_LIMITS.body),
  alt: line(AD_LIMITS.alt),
});
export type AdTexts = z.infer<typeof AdTextsSchema>;

/** The field of an approval request that says which version of the campaign it asks about. */
export const AD_VERSION_FIELD = 'version';

/** A campaign's id. The form makes it, so a save whose answer was lost and is pressed again is recognised as the same one. */
export const AD_CAMPAIGN_ID = /^adk_[0-9a-f]{32}$/;
export const newAdCampaignId = (): string => `adk_${crypto.randomUUID().replace(/-/g, '')}`;

/** Everything of a campaign that people see or that decides where and when: a change to any of it is a new revision. */
export const AdCampaignInputSchema = z
  .strictObject({
    sponsorId: z.string().min(1).max(80),
    /** Only our team sees it */
    name: line(AD_LIMITS.campaignName),
    paidByEn: optionalLine(AD_LIMITS.sponsorName),
    paidByAr: optionalLine(AD_LIMITS.sponsorName),
    linkUrl: z.string().trim().min(1).max(AD_LIMITS.url),
    imageKey: z.string().regex(AD_IMAGE_KEY),
    texts: z.strictObject({ en: AdTextsSchema.optional(), ar: AdTextsSchema.optional() }),
    surfaces: choices(AD_SURFACES),
    platforms: choices<AdPlatform>(AD_PLATFORMS_OPEN),
    languages: choices(AD_LANGUAGES),
    firstDay: z.string(),
    lastDay: z.string(),
    weight: z.union([z.literal(AD_WEIGHTS[0]), z.literal(AD_WEIGHTS[1]), z.literal(AD_WEIGHTS[2])]),
  })
  .superRefine((v, ctx) => {
    for (const language of v.languages) if (!v.texts[language]) ctx.addIssue({ code: 'custom', path: ['texts', language], message: 'texts_missing' });
    if (!adWindow(v.firstDay, v.lastDay)) ctx.addIssue({ code: 'custom', path: ['lastDay'], message: 'dates_invalid' });
    // Who paid is said in each language or in none
    if (!v.paidByEn !== !v.paidByAr) ctx.addIssue({ code: 'custom', path: [v.paidByEn ? 'paidByAr' : 'paidByEn'], message: 'paid_by_missing' });
  });
export type AdCampaignInput = z.infer<typeof AdCampaignInputSchema>;
