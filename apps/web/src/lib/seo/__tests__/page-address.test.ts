/** @jest-environment node */
/**
 * og:url of a page that sets none: the page's own address, from the path the middleware saw. It was the
 * bare origin, which redirects to /en, whose og:url was the bare origin again: Facebook showed nothing.
 */
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { PAGE_PATH_HEADER, pageAddress, pagePathOf } from '../page-address';
import { siteMetadata } from '../site-metadata';
import { listPageMetadata } from '../structured-data';

jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/channel-loaders', () => ({ loadChannelByHandle: jest.fn(), loadChannelById: jest.fn() }));
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: jest.fn() }));

const O = 'https://videos.example';

/** The path the root layout gets for a request (Next passes overridden request headers this way). */
async function pathSeenByLayout(path: string, headers: Record<string, string> = {}): Promise<string | null> {
  const res = await middleware(new NextRequest(`${O}${path}`, { headers }));
  return res.headers.get(`x-middleware-request-${PAGE_PATH_HEADER}`);
}

describe('the page path the middleware hands to the root layout', () => {
  it.each([
    ['/en', '/en'],
    ['/ar', '/ar'],
    ['/ar/explore', '/ar/explore'],
    ['/en/search?q=quran&type=channels', '/en/search'],
    ['/en/help/privacy', '/en/help/privacy'],
    // The address people share, not the route behind it (/en/c/…, /ar/u/…)
    ['/en/@Noor.TV', '/en/@Noor.TV'],
    ['/en/%40Noor.TV', '/en/@Noor.TV'],
    ['/ar/u/@sara', '/ar/u/@sara'],
    ['/ar/u/%40sara', '/ar/u/@sara'],
  ])('%s → %s', async (path, expected) => {
    expect(await pathSeenByLayout(path)).toBe(expected);
  });

  it('is never the client\'s own header', async () => {
    expect(await pathSeenByLayout('/en/explore', { [PAGE_PATH_HEADER]: '/en/elsewhere' })).toBe('/en/explore');
    expect(await pathSeenByLayout('/en/@noor', { [PAGE_PATH_HEADER]: '//evil.example' })).toBe('/en/@noor');
  });
});

describe('the page address', () => {
  it('is the origin and the path', () => {
    expect(pageAddress(O, '/ar/explore', 'ar')).toBe(`${O}/ar/explore`);
    expect(pagePathOf('/en/explore/')).toBe('/en/explore');
  });

  it('is never the bare origin: without a path, the language\'s home', () => {
    for (const path of [null, undefined, '', '/', 'https://evil.example']) expect(pageAddress(O, path, 'ar')).toBe(`${O}/ar`);
  });
});

describe('og:locale on pages that use the defaults, and on the list pages', () => {
  it.each([
    ['en', 'en_US', 'ar_AR'],
    ['ar', 'ar_AR', 'en_US'],
  ])('%s', (lang, locale, other) => {
    expect(siteMetadata(lang).openGraph).toMatchObject({ locale, alternateLocale: [other] });
    expect(listPageMetadata(lang, '/videos', 'x').openGraph).toMatchObject({ locale, alternateLocale: [other] });
  });
});
