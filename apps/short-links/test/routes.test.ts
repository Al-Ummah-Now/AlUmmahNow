/**
 * Short links (wiki AUN-SHORT-LINKS): path parsing, the URL builder and host per environment, the
 * redirect for every link type with ?lang= and the kept parameters, 404 for unknown / private /
 * deleted ids with nothing leaked, the edge cache, click counting (no id, crawlers and HEAD not
 * counted), robots.txt and noindex, and the fallback when the API is down.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isShortLinkClickEvent,
  keptShortLinkParams,
  parseShortLinkPath,
  shortLinkUrl,
} from '@al-ummah/shared-types';
import { brandOf, shortLinkOriginFor } from '@al-ummah/tenancy';
import { handle, type Env } from '../src/index';
import { robotsTxt } from '../src/pages';
import { resetShortLinksWellKnownCache, shortLinksWellKnownResponse } from '../src/well-known';

const ENV: Env = {
  SITE_ORIGIN: 'https://videos.alummahnow.net',
  WWW_ORIGIN: 'https://www.alummahnow.net',
  API_ORIGIN: 'https://videos.api.alummahnow.net',
  SHORTS_PATH: 'video',
  ENVIRONMENT: 'production',
};

const VID = '3f1c2b9e-1a2b-4c3d-8e9f-0123456789ab';
const SHORT = '9a8b7c6d-1a2b-4c3d-8e9f-0123456789ab';
const PRIVATE = '00000000-dead-4c3d-8e9f-0123456789ab';

interface Call {
  url: string;
  init?: RequestInit;
}

/** A fake public API: what an anonymous visitor would get. */
function fakeApi(overrides: Record<string, { status: number; body?: unknown }> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, { status: number; body?: unknown }> = {
    [`/api/videos/${VID}`]: { status: 200, body: { id: VID, title: 'A video', isShort: false } },
    [`/api/videos/${SHORT}`]: { status: 200, body: { id: SHORT, title: 'A short', isShort: true } },
    [`/api/videos/${PRIVATE}`]: { status: 404, body: { success: false, error: 'Object not found' } },
    '/api/channels/ch_1': { status: 200, body: { success: true, result: { id: 'ch_1', name: 'Chan' } } },
    '/api/channels/ch_h': { status: 200, body: { success: true, result: { id: 'ch_h', name: 'Handled', handle: 'Scholar.One' } } },
    '/api/channels/by-handle/scholar.one': { status: 200, body: { success: true, result: { id: 'ch_1', handle: 'Scholar.One' } } },
    '/api/playlists/pl_1': { status: 200, body: { success: true, result: { id: 'pl_1' } } },
    '/api/playlists/pl_private': { status: 404, body: { success: false, error: 'Playlist not found' } },
    '/api/playlists/pl_purged': { status: 410, body: { success: false, error: 'Gone' } },
    '/api/live-streams/ls_1': { status: 200, body: { success: true, result: { id: 'ls_1', status: 'scheduled' } } },
    '/api/live-streams/ls_private': { status: 200, body: { success: true, result: { id: 'ls_private', isPrivate: true } } },
    '/api/community/posts/post_1': { status: 200, body: { id: 'post_1', channelId: 'ch_1' } },
    ...overrides,
  };
  const fetch = async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    const path = new URL(input).pathname;
    if (path === '/api/analytics/events') return new Response('{}', { status: 202 });
    const r = routes[path] ?? { status: 404, body: { error: 'not found' } };
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetch, calls };
}

function memoryCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (key: RequestInfo | URL) => store.get(String(key))?.clone() as Response | undefined,
    put: async (key: RequestInfo | URL, res: Response) => {
      store.set(String(key), res.clone());
    },
  };
}

async function run(path: string, init: { headers?: Record<string, string>; method?: string } = {}, api = fakeApi(), cache: ReturnType<typeof memoryCache> | null = null) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const req = new Request(`https://alummahnow.link${path}`, { method: init.method ?? 'GET', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605', ...init.headers } });
  const res = await handle(req, ENV, ctx, { fetch: api.fetch, cache });
  await Promise.all(pending);
  const clicks = api.calls.filter((c) => c.url.endsWith('/api/analytics/events')).map((c) => JSON.parse(String(c.init?.body)));
  return { res, calls: api.calls, clicks };
}

describe('duplicate video redirects', () => {
  it('checks a new alias ahead of a cached original video target', async () => {
    const cache = memoryCache();
    await run('/v/' + VID, {}, fakeApi(), cache);
    for (const permanent of [false, true]) {
      const api = fakeApi({
        ['/api/v1/duplicates/resolve/' + VID]: { status: 200, body: { success: true, data: { targetId: SHORT, format: 'short', permanent } } },
      });
      const { res } = await run('/v/' + VID + '?lang=ar&t=12&ignored=1', {}, api, cache);
      assert.equal(res.status, permanent ? 301 : 307);
      assert.equal(res.headers.get('location'), ENV.SITE_ORIGIN + '/ar/video/' + SHORT + '?t=12');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.ok(api.calls[0].url.endsWith('/api/v1/duplicates/resolve/' + VID));
    }
  });
});

describe('shared-types: short link paths and URLs', () => {
  it('parses every link type and refuses anything else', () => {
    assert.deepEqual(parseShortLinkPath('/v/abc-1'), { kind: 'video', id: 'abc-1' });
    assert.deepEqual(parseShortLinkPath('/s/abc'), { kind: 'short', id: 'abc' });
    assert.deepEqual(parseShortLinkPath('/c/ch_1'), { kind: 'channel', id: 'ch_1' });
    assert.deepEqual(parseShortLinkPath('/p/post_1/'), { kind: 'post', id: 'post_1' });
    assert.deepEqual(parseShortLinkPath('/l/pl_1'), { kind: 'playlist', id: 'pl_1' });
    assert.deepEqual(parseShortLinkPath('/e/ls_1'), { kind: 'live', id: 'ls_1' });
    assert.deepEqual(parseShortLinkPath('/@scholar.one'), { kind: 'handle', handle: 'scholar.one' });
    assert.deepEqual(parseShortLinkPath('/'), { kind: 'home' });
    for (const bad of ['/x/abc', '/v/', '/v/a/b', '/v/..', '/v/%2e%2e', '/@ab', '/@-bad', '/v/<script>', '/v/' + 'a'.repeat(65), '/%E0%A4%A']) {
      assert.equal(parseShortLinkPath(bad), null, bad);
    }
  });

  it('builds short links with t, list and lang, and none for a bad id', () => {
    assert.equal(shortLinkUrl('https://alummahnow.link', { kind: 'video', id: VID }), `https://alummahnow.link/v/${VID}`);
    assert.equal(
      shortLinkUrl('https://alummahnow.link', { kind: 'video', id: VID }, { t: 75.6, list: { id: 'pl_1', index: 2 }, lang: 'ar' }),
      `https://alummahnow.link/v/${VID}?list=pl_1&index=2&t=75&lang=ar`,
    );
    assert.equal(shortLinkUrl('https://alummahnow.link', { kind: 'handle', handle: '@scholar.one' }), 'https://alummahnow.link/@scholar.one');
    assert.equal(shortLinkUrl('https://alummahnow.link', { kind: 'video', id: 'a/b' }), null);
    assert.equal(shortLinkUrl(null, { kind: 'video', id: VID }), null);
  });

  it('maps every environment to its short link host', () => {
    assert.equal(shortLinkOriginFor('https://videos.alummahnow.net'), 'https://alummahnow.link');
    assert.equal(shortLinkOriginFor('www.alummahnow.net'), 'https://alummahnow.link');
    assert.equal(shortLinkOriginFor('https://videos.qa.alummahnow.net'), 'https://qa.alummahnow.link');
    assert.equal(shortLinkOriginFor('videos.api.stage.alummahnow.net'), 'https://stage.alummahnow.link');
    assert.equal(shortLinkOriginFor('http://localhost:3001'), null);
    assert.equal(shortLinkOriginFor('https://example.com'), null);
  });

  it('keeps t, list, index and utm_* only', () => {
    const kept = keptShortLinkParams(new URLSearchParams('t=90s&list=pl_1&index=3&utm_source=wa&utm_campaign=x&foo=bar&lang=ar&redirect=https://evil'));
    assert.equal(kept.toString(), 't=90&list=pl_1&index=3&utm_source=wa&utm_campaign=x');
  });

  it('keeps card=player (the X player-card variant) and nothing else under card', () => {
    assert.equal(keptShortLinkParams(new URLSearchParams('card=player&t=5')).toString(), 't=5&card=player');
    assert.equal(keptShortLinkParams(new URLSearchParams('card=summary')).toString(), '');
    assert.equal(keptShortLinkParams(new URLSearchParams('t=abc&list=a/b')).toString(), '');
  });
});

describe('redirects', () => {
  it('video → watch page, 301, noindex, the site default language', async () => {
    const { res } = await run(`/v/${VID}`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), `https://videos.alummahnow.net/video/${VID}`);
    assert.match(res.headers.get('x-robots-tag') ?? '', /noindex/);
  });

  it('?lang=ar and ?lang=en pick the locale; t and utm are kept', async () => {
    const ar = await run(`/v/${VID}?lang=ar&t=42&utm_source=whatsapp`);
    assert.equal(ar.res.headers.get('location'), `https://videos.alummahnow.net/ar/video/${VID}?t=42&utm_source=whatsapp`);
    const en = await run(`/v/${VID}?lang=EN&list=pl_1&index=0`);
    assert.equal(en.res.headers.get('location'), `https://videos.alummahnow.net/en/video/${VID}?list=pl_1&index=0`);
  });

  it('never reads Accept-Language', async () => {
    const { res } = await run(`/v/${VID}`, { headers: { 'accept-language': 'ar-SA,ar;q=0.9' } });
    assert.equal(res.headers.get('location'), `https://videos.alummahnow.net/video/${VID}`);
  });

  it('a Short opens on /video until SHORTS_PATH is shorts, then on /shorts', async () => {
    const before = await run(`/s/${SHORT}`);
    assert.equal(before.res.headers.get('location'), `https://videos.alummahnow.net/video/${SHORT}`);
    const pending: Promise<unknown>[] = [];
    const res = await handle(new Request(`https://alummahnow.link/v/${SHORT}?lang=ar`), { ...ENV, SHORTS_PATH: 'shorts' }, { waitUntil: (p) => void pending.push(p) }, { fetch: fakeApi().fetch });
    assert.equal(res.headers.get('location'), `https://videos.alummahnow.net/ar/shorts/${SHORT}`);
  });

  it('channel by id and by handle, playlist, live event, post, home', async () => {
    assert.equal((await run('/c/ch_1')).res.headers.get('location'), 'https://videos.alummahnow.net/channels/ch_1');
    // a channel with a handle: straight to its @handle page (no 308 from /channels/<id> on the way)
    assert.equal((await run('/c/ch_h?lang=ar')).res.headers.get('location'), 'https://videos.alummahnow.net/ar/@Scholar.One');
    assert.equal((await run('/@scholar.one?lang=ar')).res.headers.get('location'), 'https://videos.alummahnow.net/ar/@Scholar.One');
    assert.equal((await run('/l/pl_1')).res.headers.get('location'), 'https://videos.alummahnow.net/playlist/pl_1');
    const liveRun = await run('/e/ls_1?lang=ar');
    assert.equal(liveRun.res.headers.get('location'), 'https://videos.alummahnow.net/ar/live/ls_1');
    assert.deepEqual(liveRun.clicks[0].events, [{ type: 'live', source: 'direct' }]);
    assert.equal(
      (await run('/p/post_1?lang=en')).res.headers.get('location'),
      'https://videos.alummahnow.net/en/post/post_1',
    );
    assert.equal((await run('/')).res.headers.get('location'), 'https://www.alummahnow.net/');
    assert.equal((await run('/?lang=ar')).res.headers.get('location'), 'https://www.alummahnow.net/ar/');
  });
});

describe('not found', () => {
  for (const path of [`/v/${PRIVATE}`, '/l/pl_private', '/l/pl_purged', '/e/ls_private', '/e/missing', '/p/missing', '/c/nope', '/x/whatever', '/v/a.b']) {
    it(`${path} → 404 page, noindex, nothing about the item`, async () => {
      const { res } = await run(path);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('x-robots-tag') ?? '', /noindex/);
      const html = await res.text();
      assert.match(html, /Link not found/);
      assert.match(html, /الرابط غير موجود/);
      assert.doesNotMatch(html, /Object not found|Playlist not found|A video/);
    });
  }

  it('the Arabic page leads with Arabic for ?lang=ar', async () => {
    const html = await (await run(`/v/${PRIVATE}?lang=ar`)).res.text();
    assert.match(html, /<html lang="ar" dir="rtl">/);
  });
});

describe('edge cache', () => {
  it('a second click does not call the API again', async () => {
    const api = fakeApi();
    const cache = memoryCache();
    await run(`/v/${VID}`, {}, api, cache);
    await run(`/v/${VID}?lang=ar`, {}, api, cache);
    const lookups = api.calls.filter((c) => c.url.includes('/api/videos/'));
    assert.equal(lookups.length, 1);
  });
});

describe('click counting', () => {
  it('counts one aggregate click with type and source, no id', async () => {
    const { clicks } = await run(`/v/${VID}`, { headers: { referer: 'https://web.whatsapp.com/' } });
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].kind, 'short_link');
    assert.deepEqual(clicks[0].events, [{ type: 'video', source: 'social:whatsapp' }]);
    assert.ok(isShortLinkClickEvent(clicks[0].events[0]));
    assert.doesNotMatch(JSON.stringify(clicks), new RegExp(VID));
  });

  it('a link previewer without ?lang= goes straight to the English page (one redirect, not two); people keep the site default', async () => {
    for (const ua of ['Twitterbot/1.0', 'WhatsApp/2.23.20.0 A', 'TelegramBot (like TwitterBot)', 'facebookexternalhit/1.1']) {
      const { res } = await run(`/v/${VID}?card=player`, { headers: { 'user-agent': ua } });
      assert.equal(res.headers.get('location'), `https://videos.alummahnow.net/en/video/${VID}?card=player`, ua);
    }
    // ?lang=ar wins for crawlers too
    assert.equal((await run(`/v/${VID}?lang=ar`, { headers: { 'user-agent': 'Twitterbot/1.0' } })).res.headers.get('location'), `https://videos.alummahnow.net/ar/video/${VID}`);
    // a browser: no locale, the site picks it from the visitor's cookie
    assert.equal((await run(`/v/${VID}`)).res.headers.get('location'), `https://videos.alummahnow.net/video/${VID}`);
  });

  it('every deployed config sends Shorts straight to /shorts/<id> (SHORTS_PATH, D-SEO-10)', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['wrangler.jsonc', 'wrangler.qa.jsonc']) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      const values = [...text.matchAll(/"SHORTS_PATH":\s*"([^"]+)"/g)].map((m) => m[1]);
      assert.ok(values.length > 0, file);
      assert.deepEqual([...new Set(values)], ['shorts'], file);
    }
  });

  it('a Short counts as short, an unknown link as unknown', async () => {
    assert.deepEqual((await run(`/v/${SHORT}`)).clicks[0].events, [{ type: 'short', source: 'direct' }]);
    assert.deepEqual((await run(`/v/${PRIVATE}`)).clicks[0].events, [{ type: 'unknown', source: 'direct' }]);
  });

  it('crawlers, previewers, prefetches and HEAD are not counted (but still redirected)', async () => {
    for (const ua of ['Twitterbot/1.0', 'WhatsApp/2.23', 'facebookexternalhit/1.1', 'Googlebot/2.1']) {
      const { res, clicks } = await run(`/v/${VID}`, { headers: { 'user-agent': ua } });
      assert.equal(res.status, 301);
      assert.equal(clicks.length, 0, ua);
    }
    assert.equal((await run(`/v/${VID}`, { headers: { 'sec-purpose': 'prefetch' } })).clicks.length, 0);
    const head = await run(`/v/${VID}`, { method: 'HEAD' });
    assert.equal(head.res.status, 301);
    assert.equal(head.clicks.length, 0);
  });
});

describe('robots and other requests', () => {
  it('robots.txt refuses search crawlers and lets card previewers read', async () => {
    const { res } = await run('/robots.txt');
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /User-agent: \*\nDisallow: \//);
    assert.match(text, /User-agent: Twitterbot\nAllow: \//);
    assert.equal(text, robotsTxt(brandOf()));
  });

  it('POST is refused', async () => {
    assert.equal((await run(`/v/${VID}`, { method: 'POST' })).res.status, 405);
  });
});

describe('API down', () => {
  it('a video or live event still redirects (302, not cached); a post answers 503', async () => {
    const down = fakeApi({ [`/api/videos/${VID}`]: { status: 502 }, '/api/live-streams/ls_1': { status: 502 }, '/api/community/posts/post_1': { status: 500 } });
    const v = await run(`/v/${VID}?lang=ar`, {}, down);
    assert.equal(v.res.status, 302);
    assert.equal(v.res.headers.get('location'), `https://videos.alummahnow.net/ar/video/${VID}`);
    assert.equal(v.res.headers.get('cache-control'), 'no-store');
    const live = await run('/e/ls_1?lang=ar', {}, down);
    assert.equal(live.res.status, 302);
    assert.equal(live.res.headers.get('location'), 'https://videos.alummahnow.net/ar/live/ls_1');
    assert.equal((await run('/p/post_1', {}, down)).res.status, 503);
  });
});

describe('short-links domain association files (/.well-known/*, E22-D8)', () => {
  it('answers 404 while unconfigured, serves 200 application/json when configured, and keeps last good across outages', async () => {
    resetShortLinksWellKnownCache();
    // Unconfigured (no ADMIN_API_ORIGIN or ERRORS_INGEST_URL) -> 404
    const none = await run('/.well-known/apple-app-site-association');
    assert.equal(none.res.status, 404);

    resetShortLinksWellKnownCache();
    const aasaBody = JSON.stringify({
      applinks: { details: [{ appIDs: ['ABCDE12345.net.alummahnow.viewer'], components: [{ '/': '/v/*' }] }] },
      appclips: { apps: ['ABCDE12345.net.alummahnow.viewer.clip'] },
    });
    const assetBody = JSON.stringify([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: 'net.alummahnow.app', sha256_cert_fingerprints: ['AA'] },
      },
    ]);

    let shouldFail = false;
    const fetchMock = async (input: string, init?: RequestInit) => {
      assert.ok(init?.signal instanceof AbortSignal);
      if (shouldFail) return new Response('bad gateway', { status: 502 });
      if (input.endsWith('/public/mobile-apps/short-links/apple-app-site-association')) {
        return new Response(aasaBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (input.endsWith('/public/mobile-apps/short-links/assetlinks.json')) {
        return new Response(assetBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const envWithAdmin = { ADMIN_API_ORIGIN: 'https://admin.api.alummahnow.net' };
    const t0 = 1_000_000;
    const r1 = (await shortLinksWellKnownResponse(
      new Request('https://alummahnow.link/.well-known/apple-app-site-association'),
      envWithAdmin,
      fetchMock,
      t0,
    ))!;
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('content-type'), 'application/json');
    assert.equal(await r1.text(), aasaBody);

    // Legacy Apple CDN path shares the same answer
    const legacy = (await shortLinksWellKnownResponse(
      new Request('https://alummahnow.link/apple-app-site-association'),
      envWithAdmin,
      fetchMock,
      t0 + 1000,
    ))!;
    assert.equal(legacy.status, 200);

    // Android Asset Links
    const asset = (await shortLinksWellKnownResponse(
      new Request('https://alummahnow.link/.well-known/assetlinks.json'),
      envWithAdmin,
      fetchMock,
      t0,
    ))!;
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), assetBody);

    // Admin API outage after 2 minutes still serves last-good
    shouldFail = true;
    const stale = (await shortLinksWellKnownResponse(
      new Request('https://alummahnow.link/.well-known/apple-app-site-association'),
      envWithAdmin,
      fetchMock,
      t0 + 120_000,
    ))!;
    assert.equal(stale.status, 200);
    assert.equal(await stale.text(), aasaBody);

    // Past a week of outage -> 503
    const expired = (await shortLinksWellKnownResponse(
      new Request('https://alummahnow.link/.well-known/apple-app-site-association'),
      envWithAdmin,
      fetchMock,
      t0 + 7 * 86_400_000 + 1,
    ))!;
    assert.equal(expired.status, 503);
  });

  const ADMIN = { ADMIN_API_ORIGIN: 'https://admin.api.alummahnow.net' };
  const T0 = 1_000_000;
  const FILES = [
    { path: '/.well-known/assetlinks.json', body: JSON.stringify([{ relation: ['x'], target: { namespace: 'android_app' } }]) },
    { path: '/.well-known/apple-app-site-association', body: JSON.stringify({ applinks: { details: [] } }) },
  ];
  const edge = () => {
    const stored = new Map<string, Response>();
    return {
      stored,
      cache: { match: async (key: RequestInfo | URL) => stored.get(String(key))?.clone(), put: async (key: RequestInfo | URL, res: Response) => void stored.set(String(key), res.clone()) },
    };
  };
  const answers = (status: number, body: string) => async () => new Response(body, { status });
  const down = async () => { throw new Error('network'); };
  /** What a new isolate answers: its memory is empty, the edge cache is not. */
  const newIsolate = async (path: string, upstream: () => Promise<Response>, cache: ReturnType<typeof edge>['cache'], at: number, method = 'GET') => {
    resetShortLinksWellKnownCache();
    return (await shortLinksWellKnownResponse(new Request(`https://alummahnow.link${path}`, { method }), ADMIN, upstream, at, { cache }))!;
  };

  for (const { path, body } of FILES) {
    it(`a new isolate serves the last good ${path} while admin-api fails`, async () => {
      const { cache, stored } = edge();
      assert.equal((await newIsolate(path, down, cache, T0)).status, 503, 'nothing kept yet');
      assert.equal((await newIsolate(path, answers(200, body), cache, T0)).status, 200);
      for (const upstream of [down, answers(503, 'x'), answers(200, '<html>')]) {
        const res = await newIsolate(path, upstream, cache, T0 + 3_600_000);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), body);
      }
      const head = await newIsolate(path, down, cache, T0 + 3_600_000, 'HEAD');
      assert.deepEqual([head.status, await head.text()], [200, '']);
      assert.equal((await newIsolate(path, down, cache, T0 + 7 * 86_400_000)).status, 503, 'a week later it is not served');
      assert.equal(stored.size, 1);
    });
  }

  it('an invalid body is never kept, and a kept copy that is not valid is not served', async () => {
    const { cache, stored } = edge();
    const path = FILES[0]!.path;
    for (const bad of ['<html>', '[]', '{}', '']) assert.equal((await newIsolate(path, answers(200, bad), cache, T0)).status, 503);
    assert.equal(stored.size, 0);
    await newIsolate(path, answers(200, FILES[0]!.body), cache, T0);
    const key = [...stored.keys()][0]!;
    for (const bad of ['not json', JSON.stringify({ status: 200, body: '{}', at: T0 }), JSON.stringify({ status: 200, body: FILES[0]!.body })]) {
      stored.set(key, new Response(bad));
      assert.equal((await newIsolate(path, down, cache, T0 + 1)).status, 503, bad);
    }
  });

  it('files removed in admin stay not_configured through an outage: the newest answer wins over an older kept one', async () => {
    const { cache, stored } = edge();
    const { path, body } = FILES[0]!;
    await newIsolate(path, answers(200, body), cache, T0);
    const removed = await newIsolate(path, answers(404, '{}'), cache, T0 + 120_000);
    assert.deepEqual([removed.status, await removed.json()], [404, { error: 'not_configured' }]);
    assert.equal((await newIsolate(path, down, cache, T0 + 240_000)).status, 404);
    // This isolate still holds the 404; another one has since kept the file again
    const inMemory = (at: number, upstream: () => Promise<Response>) => shortLinksWellKnownResponse(new Request(`https://alummahnow.link${path}`), ADMIN, upstream, at, { cache });
    resetShortLinksWellKnownCache();
    await inMemory(T0 + 300_000, answers(404, '{}'));
    await cache.put([...stored.keys()][0]!, Response.json({ status: 200, body, at: T0 + 400_000 }));
    assert.equal((await inMemory(T0 + 500_000, down))!.status, 200);
  });

  it('a cache that throws changes nothing', async () => {
    const broken = { match: async () => { throw new Error('cache'); }, put: async () => { throw new Error('cache'); } };
    const { path, body } = FILES[0]!;
    assert.equal((await newIsolate(path, answers(200, body), broken as never, T0)).status, 200);
    assert.equal((await newIsolate(path, down, broken as never, T0)).status, 503);
  });
});
