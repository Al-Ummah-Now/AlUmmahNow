/**
 * What an admin may enter for an ad (docs/features/ads.md): the same rules for the form and the server. The link rules
 * here are those the address alone can answer; the server also opens the link and follows it.
 */
import './zod-setup.ts';
import * as z from 'zod';
import { AD_ID, AD_PRIORITIES, AD_SURFACES, adLinkDomain, adWindow, type AdLinkProblem } from './ads.ts';

export const AD_LIMITS = Object.freeze({ name: 80, url: 500 });

// ---------------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------------

/** Addresses that hide where they go. */
const SHORTENERS: ReadonlySet<string> = new Set([
  'bit.ly', 'buff.ly', 'cutt.ly', 'goo.gl', 'is.gd', 'lnkd.in', 'ow.ly', 'rb.gy', 'rebrand.ly', 'shorturl.at', 't.co', 't.ly', 'tiny.cc', 'tinyurl.com', 'v.gd', 'linktr.ee',
]);
/** Files that install or unpack something. */
const DOWNLOAD = /\.(apk|aab|apks|xapk|ipa|exe|msi|msix|appx|dmg|pkg|deb|rpm|flatpak|appimage|jar|bat|cmd|ps1|sh|scr|iso|zip|rar|7z|tar|gz|tgz)$/i;
const STORES = ['play.google.com', 'apps.apple.com', 'itunes.apple.com', 'apps.microsoft.com'] as const;
/** A store, or a name made to look like one: "play.google.com.evil.example", "apps-apple.com". */
const looksLikeStore = (host: string): boolean => STORES.some((store) => host.replace(/[.-]/g, '').includes(store.replaceAll('.', '')));
/** Names that only mean something inside a network. */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|onion|arpa)$/;

/** `host` is `site` or below it ("give.dalw.example" for "dalw.example"). */
export function adHostWithin(host: string, site: string): boolean {
  const own = site.replace(/^www\./, '');
  return host === own || host.endsWith(`.${own}`);
}

/** The page of one app in each store, and what its address may carry besides: a language and a country. */
const STORE_PAGES: Readonly<Record<string, { app: (url: URL) => string | undefined; params: readonly string[] }>> = {
  'play.google.com': { app: (url) => (url.pathname === '/store/apps/details' ? /^[a-z]\w*(\.[a-z]\w*)+$/i.exec(url.searchParams.get('id') ?? '')?.[0] : undefined), params: ['id', 'hl', 'gl'] },
  'apps.apple.com': { app: (url) => /^(?:\/[a-z]{2})?\/app(?:\/[^/]+)?\/id(\d{1,15})$/.exec(url.pathname)?.[1], params: ['l'] },
  // The store writes its ids in capitals and redirects to small letters
  'apps.microsoft.com': { app: (url) => /^\/detail\/([a-z\d]{12,14})$/i.exec(url.pathname)?.[1]?.toLowerCase(), params: ['hl', 'gl'] },
};

/** The app whose page in a store this is ("play.google.com com.example.app"), or null: a search, a developer and a list are none. */
export function adStoreApp(url: URL): string | null {
  const page = Object.hasOwn(STORE_PAGES, url.hostname) ? STORE_PAGES[url.hostname] : undefined;
  const app = page?.app(url);
  if (!page || !app || url.protocol !== 'https:' || url.hash) return null;
  const names = [...url.searchParams.keys()];
  return names.every((name, i) => page.params.includes(name) && names.indexOf(name) === i) ? `${url.hostname} ${app}` : null;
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

/** Why an ad may not open `raw`, or null: a page of any public site, or the page of one app in a store. */
export function adLinkProblem(raw: string): AdLinkProblem | null {
  const { url, problem } = addressProblem(raw);
  if (!url) return problem;
  if (SHORTENERS.has(adLinkDomain(url))) return 'shortener';
  if (looksLikeStore(url.hostname)) return adStoreApp(url) ? null : 'store';
  return DOWNLOAD.test(url.pathname) ? 'download' : null;
}

/**
 * What following a link can find, beside what its address says. `other_domain`: it ends on another site. `not_public`: no
 * such domain, or a private one. `dns_failed`: the name could not be looked up, which says nothing about the page, so it
 * is never counted as a failure.
 */
export type AdLinkCheckProblem = AdLinkProblem | 'other_domain' | 'not_public' | 'dns_failed' | 'too_many_redirects' | 'unreachable';
/** `name`: what the card says, the app's name for a page in a store and the domain of any other. */
export type AdLinkCheck = { ok: true; name: string } | { ok: false; problem: AdLinkCheckProblem };

// ---------------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------------

/** The picture, or the still of a video, as the form writes it and the server takes it: a JPEG of this size, 16:9. */
export const AD_IMAGE = Object.freeze({ type: 'image/jpeg', width: 1280, height: 720, maxBytes: 1024 * 1024 });
/** A smaller picture would look blurred on the card. */
export const AD_IMAGE_MIN = Object.freeze({ width: 640, height: 360 });
export const AD_VIDEO = Object.freeze({ type: 'video/mp4', maxSeconds: 15, maxBytes: 5 * 1024 * 1024 });
/** The paths of stored media on our image host; outside production under the environment's own folder. */
export const AD_IMAGE_KEY = /^(?:\/env\/[a-z0-9-]{1,32})?\/ads\/[0-9a-f]{32}\.jpg$/;
export const AD_VIDEO_KEY = /^(?:\/env\/[a-z0-9-]{1,32})?\/ads\/[0-9a-f]{32}\.mp4$/;

// ---------------------------------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------------------------------

/** Made by the form, so a save whose answer was lost and is pressed again is recognised as the same ad. */
export const newAdId = (): string => `adc_${crypto.randomUUID().replace(/-/g, '')}`;

const day = z.string().nullable();

/** What is sent beside the media. Empty days: from now, and until it is turned off. */
export const AdInputSchema = z
  .strictObject({
    id: z.string().regex(AD_ID),
    link: z.string().trim().superRefine((v, ctx) => {
      const problem = adLinkProblem(v);
      if (problem) ctx.addIssue({ code: 'custom', message: v ? problem : 'required' });
    }),
    /** Each once, in the order of the list */
    surfaces: z.array(z.enum(AD_SURFACES)).min(1, 'required').transform((picked) => AD_SURFACES.filter((s) => picked.includes(s))),
    firstDay: day,
    lastDay: day,
    priority: z.enum(AD_PRIORITIES),
  })
  .superRefine((v, ctx) => {
    if (!adWindow(v.firstDay, v.lastDay)) ctx.addIssue({ code: 'custom', path: ['lastDay'], message: 'dates_invalid' });
  });
export type AdInput = z.infer<typeof AdInputSchema>;
