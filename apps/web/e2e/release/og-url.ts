/**
 * og:url as Facebook uses it: it takes a page's og:url as the page's real address and reads that one
 * instead. Every page without its own used to name the site's bare origin, which redirects to /en,
 * whose og:url was the bare origin again: no preview at all (2026-12-29). So og:url, fetched with
 * Facebook's reader, must answer 200 with no redirect and name itself.
 */
import { expect } from '@playwright/test';
import { fetchRetry } from './net';
import { target } from './targets';

const FACEBOOK = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

/** The pages of the site itself that anyone can open and share, after /en or /ar ('' is home). */
export const SITE_PAGES = [
  '', '/explore', '/search', '/search?q=quran', '/?category=quran', '/live', '/videos', '/channels', '/sections', '/prayer-times',
  '/help', '/help/privacy', '/contact', '/credits', '/community-guidelines', '/report',
] as const;

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

interface Read {
  status: number;
  location: string | null;
  ogUrl: string | null;
  ogLocale: string | null;
  canonical: string | null;
}

async function read(url: string): Promise<Read> {
  const res = await fetchRetry(url, { redirect: 'manual', cache: 'no-store', headers: { 'User-Agent': FACEBOOK, Accept: '*/*' } });
  const html = await res.text();
  const attr = (tag: RegExp, name: string) => {
    const found = [...html.matchAll(/<(?:meta|link)\s[^>]*>/gi)].map((m) => m[0]).find((t) => tag.test(t));
    const value = found && new RegExp(`\\s${name}="([^"]*)"`).exec(found)?.[1];
    return value === undefined || value === null ? null : decode(value);
  };
  return {
    status: res.status,
    location: res.headers.get('location'),
    ogUrl: attr(/property="og:url"/, 'content'),
    ogLocale: attr(/property="og:locale"/, 'content'),
    canonical: attr(/rel="canonical"/, 'href'),
  };
}

/**
 * `path` in both languages: 200, og:locale of the language, og:url the page itself without its query
 * (or `at`, for a page whose real address is elsewhere on purpose), the same as its canonical link
 * when it has one; and that address answers 200 at once and names itself.
 */
export async function expectOwnOgUrl(path: string, opts: { at?: (locale: 'en' | 'ar') => RegExp } = {}): Promise<void> {
  for (const locale of ['en', 'ar'] as const) {
    const url = `${target().web}/${locale}${path.startsWith('/?') ? path.slice(1) : path}`;
    const page = await read(url);
    expect(page.status, `${url}: status (${page.location ?? 'no redirect'})`).toBe(200);
    expect(page.ogLocale, `${url}: og:locale`).toBe(locale === 'ar' ? 'ar_AR' : 'en_US');
    if (opts.at) expect(page.ogUrl ?? '', `${url}: og:url`).toMatch(opts.at(locale));
    else expect(page.ogUrl, `${url}: og:url is the page itself`).toBe(url.split('?')[0]);
    if (page.canonical) expect(page.ogUrl, `${url}: og:url is the canonical link`).toBe(page.canonical);
    const own = await read(page.ogUrl!);
    expect(own.status, `${url}: its og:url ${page.ogUrl} answers at once (${own.location ?? 'no redirect'})`).toBe(200);
    expect(own.ogUrl, `${url}: its og:url names itself`).toBe(page.ogUrl);
  }
}

/** The bare address: one redirect to a language's home, whose og:url is itself. */
export async function expectRootResolves(): Promise<void> {
  const { web } = target();
  const root = await read(`${web}/`);
  expect(root.status, '/ redirects').toBe(307);
  const home = new URL(root.location ?? '', `${web}/`).toString();
  expect(home, '/ goes to a language\'s home').toMatch(/\/(en|ar)$/);
  const page = await read(home);
  expect(page.status, `${home} answers at once`).toBe(200);
  expect(page.ogUrl, `${home} names itself`).toBe(home);
}
