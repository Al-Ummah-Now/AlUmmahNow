/**
 * @jest-environment node
 */
import { classifyVisit, recordServerVisit, visitFromRequest } from '../site-visit';
import {
  AUTOMATED_FLUSH_BATCH,
  SECRET_CACHE_TTL_MS,
  VISIT_PACE_LIMIT_PER_MINUTE,
  clientAddressFromRequest,
  dailySourceHash,
  evaluateVisitGuard,
  resetVisitGuardForTests,
  secondsUntilUtcMidnight,
  type VisitGuardCache,
} from '../visit-guard';
import { landingKindOf, visitSourceOf } from '@al-ummah/shared-types';
import { brandOf, isBrandSiteHost } from '@al-ummah/tenancy';

describe('landingKindOf', () => {
  it.each([
    ['/en', 'home'], ['/ar/', 'home'], ['/en/video/abc', 'watch'], ['/ar/shorts/abc', 'shorts'], ['/en/@chan', 'channel'],
    ['/en/channels/c1', 'channel'], ['/en/channels', 'channels'], ['/en/playlist/p1', 'playlist'], ['/en/search?q=x', 'search'],
    ['/en/explore', 'explore'], ['/en/videos', 'videos'], ['/en/live', 'live'], ['/en/history', 'library'], ['/en/upload', 'other'],
  ])('%s → %s', (path, kind) => expect(landingKindOf(path)).toBe(kind));
});

describe('visitSourceOf', () => {
  it.each([
    [null, 'direct'], ['www.google.com', 'search:google'], ['www.google.co.uk', 'search:google'], ['www.bing.com', 'search:bing'],
    ['duckduckgo.com', 'search:duckduckgo'], ['gemini.google.com', 'search:ai'], ['chatgpt.com', 'search:ai'],
    ['t.co', 'social:x'], ['l.facebook.com', 'social:facebook'], ['wa.me', 'social:whatsapp'], ['t.me', 'social:telegram'],
    ['www.alummahnow.net', 'platform'], ['mustafa.alummahnow.net', 'platform'], ['example.org', 'site'],
  ])('%s → %s', (host, source) => expect(visitSourceOf(host, (h) => isBrandSiteHost(brandOf(), h))).toBe(source));
});

describe('classifyVisit', () => {
  it('classifies the landing path and referrer, keeping only the referrer host', () => {
    expect(classifyVisit('/ar/video/abc', 'https://www.google.com/search?q=secret')).toEqual({ landing: 'watch', source: 'search:google', referrerHost: 'www.google.com' });
  });
  it('no referrer, or an unreadable one, is a direct visit', () => {
    expect(classifyVisit('/en', '')).toEqual({ landing: 'home', source: 'direct' });
    expect(classifyVisit('/en', 'not a url')).toEqual({ landing: 'home', source: 'direct' });
  });
});

const nav = (path: string, headers: Record<string, string> = {}, method = 'GET') => ({
  method,
  url: `https://videos.alummahnow.net${path}`,
  headers: new Headers({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15', ...headers }),
});

describe('visitFromRequest (server-side, cookieless)', () => {
  it('counts a page load from a search engine or another site, and a direct one', () => {
    expect(visitFromRequest(nav('/en/video/abc', { referer: 'https://www.google.com/' }))).toMatchObject({ landing: 'watch', source: 'search:google', referrerHost: 'www.google.com' });
    expect(visitFromRequest(nav('/ar/@chan', { referer: 'https://www.alummahnow.net/ar/' }))).toMatchObject({ landing: 'channel', source: 'platform', referrerHost: 'www.alummahnow.net' });
    expect(visitFromRequest(nav('/en'))).toMatchObject({ landing: 'home', source: 'direct' });
  });
  it('carries the request origin: surface, device, country, utm_source and the finer sources; no UA kept', () => {
    const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
    const v = visitFromRequest(nav('/en/video/abc?utm_source=Newsletter&utm_medium=email', { 'user-agent': phone, 'cf-ipcountry': 'EG' }));
    expect(v).toEqual({ landing: 'watch', source: 'email', surface: 'web', device: 'phone', country: 'EG', campaign: 'newsletter' });
    expect(visitFromRequest(nav('/en', { referer: 'https://alummahnow.link/v/abc', 'user-agent': phone }))).toMatchObject({ source: 'short_link', surface: 'web' });
    expect(JSON.stringify(v)).not.toContain('Mozilla');
  });

  it('a page load coming from this site (a link, a reload) is the same visit', () => {
    expect(visitFromRequest(nav('/en/video/x', { referer: 'https://videos.alummahnow.net/en' }))).toBeNull();
  });
  it('never counts data requests, prefetches, subresources, non-GET, other paths or crawlers', () => {
    expect(visitFromRequest(nav('/en/video/x', { rsc: '1' }))).toBeNull();
    expect(visitFromRequest(nav('/en/video/x?_rsc=abc'))).toBeNull();
    expect(visitFromRequest(nav('/en/video/x', { 'sec-purpose': 'prefetch' }))).toBeNull();
    expect(visitFromRequest(nav('/en/video/x', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }))).toBeNull();
    expect(visitFromRequest(nav('/en/video/x', {}, 'POST'))).toBeNull();
    expect(visitFromRequest(nav('/embed/v/x'))).toBeNull();
    expect(visitFromRequest(nav('/en', { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }))).toBeNull();
    expect(visitFromRequest(nav('/en', { 'user-agent': 'facebookexternalhit/1.1' }))).toBeNull();
  });
  it('without Fetch Metadata headers, only an HTML request counts', () => {
    const plain = (accept: string) => ({ method: 'GET', url: 'https://videos.alummahnow.net/en', headers: new Headers({ accept, 'user-agent': 'Mozilla/5.0' }) });
    expect(visitFromRequest(plain('text/html,application/xhtml+xml'))).toMatchObject({ landing: 'home', source: 'direct', surface: 'web' });
    expect(visitFromRequest(plain('*/*'))).toBeNull();
  });
});

describe('recordServerVisit', () => {
  const realFetch = global.fetch;
  beforeEach(() => resetVisitGuardForTests());
  afterEach(() => { global.fetch = realFetch; delete process.env.API_URL; });
  it('sends the visit to api-videos in the background, and nothing for non-visits', async () => {
    process.env.API_URL = 'https://videos.api.example/';
    const fetchMock = jest.fn(async () => new Response(null, { status: 202 }));
    global.fetch = fetchMock as never;
    const pending: Promise<unknown>[] = [];
    recordServerVisit(nav('/en', { referer: 'https://t.co/x' }), (p) => pending.push(p));
    recordServerVisit(nav('/en', { referer: 'https://videos.alummahnow.net/en' }), (p) => pending.push(p));
    await Promise.all(pending);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://videos.api.example/api/analytics/events');
    const body = JSON.parse(String(init.body));
    expect(body.kind).toBe('visit');
    expect(body.events).toHaveLength(1);
    // The visit plus its request origin (surface and device class; no User-Agent kept)
    expect(body.events[0]).toEqual({ landing: 'home', source: 'social:x', referrerHost: 't.co', surface: 'web', device: 'desktop' });
  });

  it('counts at most one visit per source per UTC day and never sends raw IP or hash', async () => {
    process.env.API_URL = 'https://videos.api.example';
    const fetchMock = jest.fn(async () => new Response(null, { status: 202 }));
    global.fetch = fetchMock as never;
    const now = Date.parse('2026-12-09T10:00:00.000Z');
    const opts = { now, cache: null, getSecret: async () => 'test-secret' };

    const pending: Promise<unknown>[] = [];
    // Same IP + UA loading 5 different pages with no Referer -> only 1 visit sent
    for (const path of ['/en', '/en/video/a', '/ar/video/a', '/en/video/b', '/ar/channels/c1']) {
      recordServerVisit(nav(path, { 'cf-connecting-ip': '203.0.113.42' }), (p) => pending.push(p), opts);
    }
    await Promise.all(pending);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    expect(sent).not.toContain('203.0.113.42');
    expect(sent).not.toContain('Safari');

    // Different IP on the same day counts as a separate visit
    const p2: Promise<unknown>[] = [];
    recordServerVisit(nav('/en', { 'cf-connecting-ip': '198.51.100.7' }), (p) => p2.push(p), opts);
    await Promise.all(p2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Next UTC day rotates the salt and allows the original source to count once again
    const p3: Promise<unknown>[] = [];
    recordServerVisit(
      nav('/en', { 'cf-connecting-ip': '203.0.113.42' }),
      (p) => p3.push(p),
      { ...opts, now: Date.parse('2026-12-10T00:05:00.000Z') },
    );
    await Promise.all(p3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('flags a high-pace source as automated, excludes it from visits, and coalesces reports', async () => {
    process.env.API_URL = 'https://videos.api.example';
    const fetchMock = jest.fn(async () => new Response(null, { status: 202 }));
    global.fetch = fetchMock as never;
    const baseTime = Date.parse('2026-12-09T12:00:00.000Z');
    const totalLoads = VISIT_PACE_LIMIT_PER_MINUTE + 1 + AUTOMATED_FLUSH_BATCH;

    for (let i = 0; i < totalLoads; i++) {
      const pending: Promise<unknown>[] = [];
      recordServerVisit(
        nav(`/en/video/v${i}`, { 'cf-connecting-ip': '192.0.2.99' }),
        (p) => pending.push(p),
        { now: baseTime + i * 1000, cache: null, getSecret: async () => 'test-secret' },
      );
      await Promise.all(pending);
    }

    const payloads = fetchMock.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)).events[0]);
    const human = payloads.filter((e) => !e.automated);
    const automated = payloads.filter((e) => e.automated);
    expect(human).toHaveLength(1);
    expect(automated).toHaveLength(2);
    expect(automated[0]).toMatchObject({ landing: 'watch', source: 'direct', automated: true });
    expect(automated[1]).toMatchObject({ landing: 'watch', source: 'direct', automated: true, count: AUTOMATED_FLUSH_BATCH });
  });
});

class MemoryEdgeCache implements VisitGuardCache {
  entries = new Map<string, { body: string; cacheControl: string }>();
  matchCalls: string[] = [];
  putCalls: string[] = [];
  async match(url: string): Promise<Response | undefined> {
    this.matchCalls.push(url);
    const entry = this.entries.get(url);
    return entry ? new Response(entry.body, { headers: { 'Cache-Control': entry.cacheControl } }) : undefined;
  }
  async put(url: string, res: Response): Promise<void> {
    this.putCalls.push(url);
    this.entries.set(url, { body: await res.text(), cacheControl: res.headers.get('Cache-Control') ?? '' });
  }
}

describe('visit-guard internals (#2434)', () => {
  beforeEach(() => resetVisitGuardForTests());

  it('rotates the salted hash across UTC days and distinguishes IP and User-Agent', async () => {
    const hDay1 = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-08', 'secret-a');
    const hDay1Same = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-08', 'secret-a');
    const hDay2 = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-09', 'secret-a');
    const hDiffUa = await dailySourceHash('203.0.113.1', 'Firefox/121', '2026-12-08', 'secret-a');
    const hDiffIp = await dailySourceHash('203.0.113.2', 'Chrome/120', '2026-12-08', 'secret-a');
    expect(hDay1).toMatch(/^[0-9a-f]{32}$/);
    expect(hDay1).toBe(hDay1Same);
    expect(hDay1).not.toBe(hDay2);
    expect(hDay1).not.toBe(hDiffUa);
    expect(hDay1).not.toBe(hDiffIp);
  });

  it('uses an ephemeral per-day random key when no secret is configured', async () => {
    const h1 = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-08', null);
    const h1Again = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-08', null);
    const hDay2 = await dailySourceHash('203.0.113.1', 'Chrome/120', '2026-12-09', null);
    expect(h1).toBe(h1Again);
    expect(h1).not.toBe(hDay2);
  });

  it('shares daily dedup and pace counts across isolates via Cache API with TTL strictly under 24h', async () => {
    const cache = new MemoryEdgeCache();
    const now = Date.parse('2026-12-09T06:00:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.88' });
    const opts = { now, cache, getSecret: async () => 'shared-secret' };

    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'visit', count: 1 });
    // Simulate a fresh cold isolate in the same colo: isolate map cleared, Cache API still warm
    resetVisitGuardForTests();
    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'skip', count: 0 });

    // Every daily cache entry uses the synthetic host and expires strictly before 24h (at UTC midnight)
    const dailyEntries = [...cache.entries.entries()].filter(([u]) => u.includes('/day/'));
    expect(dailyEntries).toHaveLength(1);
    expect(dailyEntries[0]![0]).toMatch(/^https:\/\/site-visit\.cache\.internal\/v1\/videos\.alummahnow\.net\/day\/2026-12-09\//);
    const maxAge = Number(/max-age=(\d+)/.exec(dailyEntries[0]![1].cacheControl)?.[1]);
    expect(maxAge).toBe(18 * 3600);
    expect(maxAge).toBeLessThan(86_400);
    expect(secondsUntilUtcMidnight(Date.parse('2026-12-09T00:00:00.000Z'))).toBe(86_399);
    expect(secondsUntilUtcMidnight(Date.parse('2026-12-09T23:59:59.500Z'))).toBe(1);
  });

  it('skips paceUrl reads/writes on the first visit of the day (S1) and clamps pace TTL to UTC midnight (S3)', async () => {
    const cache = new MemoryEdgeCache();
    const now = Date.parse('2026-12-09T23:59:30.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.50' });
    const opts = { now, cache, getSecret: async () => 'shared-secret' };

    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'visit', count: 1 });
    expect(cache.matchCalls.filter((u) => u.includes('/pace/'))).toHaveLength(0);
    expect(cache.putCalls.filter((u) => u.includes('/pace/'))).toHaveLength(0);

    // Second load touches paceUrl, clamped to the 30s left before 00:00 UTC
    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'skip', count: 0 });
    const paceEntries = [...cache.entries.entries()].filter(([u]) => u.includes('/pace/'));
    expect(paceEntries).toHaveLength(1);
    expect(paceEntries[0]![0]).toMatch(/^https:\/\/site-visit\.cache\.internal\/v1\/videos\.alummahnow\.net\/pace\/2026-12-09\//);
    expect(Number(/max-age=(\d+)/.exec(paceEntries[0]![1].cacheControl)?.[1])).toBe(30);
  });

  it('prevents concurrent first-visit double-counting via synchronous reservation without cross-request promises (B2)', async () => {
    let signalMatchStarted!: () => void;
    let releaseFirstMatch!: () => void;
    const firstMatchStarted = new Promise<void>((r) => { signalMatchStarted = r; });
    const firstMatchBlocked = new Promise<void>((r) => { releaseFirstMatch = r; });
    const cache = new MemoryEdgeCache();
    const origMatch = cache.match.bind(cache);
    cache.match = async (url: string) => {
      const result = await origMatch(url);
      if (url.includes('/day/')) {
        signalMatchStarted();
        await firstMatchBlocked;
      }
      return result;
    };
    const now = Date.parse('2026-12-09T09:00:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.77' });
    const opts = { now, cache, getSecret: async () => 'shared-secret' };

    const p1 = evaluateVisitGuard(req, opts);
    await firstMatchStarted;
    const p2 = evaluateVisitGuard(req, opts);
    const p3 = evaluateVisitGuard(req, opts);
    // p2 and p3 must finish without blocking on p1 and must skip while p1's dailyUrl read is in flight
    expect(await Promise.all([p2, p3])).toEqual([
      { kind: 'skip', count: 0 },
      { kind: 'skip', count: 0 },
    ]);

    releaseFirstMatch();
    expect(await p1).toEqual({ kind: 'visit', count: 1 });
  });

  it('does not let load #1 clobber dailyUrl automated:true after a concurrent cold-isolate burst (S1)', async () => {
    let signalMatchStarted!: () => void;
    let releaseFirstMatch!: () => void;
    const firstMatchStarted = new Promise<void>((r) => { signalMatchStarted = r; });
    const firstMatchBlocked = new Promise<void>((r) => { releaseFirstMatch = r; });
    const cache = new MemoryEdgeCache();
    const origMatch = cache.match.bind(cache);
    cache.match = async (url: string) => {
      const result = await origMatch(url);
      if (url.includes('/day/')) {
        signalMatchStarted();
        await firstMatchBlocked;
      }
      return result;
    };
    const now = Date.parse('2026-12-09T09:30:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.78' });
    const opts = { now, cache, getSecret: async () => 'shared-secret' };

    const p1 = evaluateVisitGuard(req, opts);
    await firstMatchStarted;

    // Loads #2..#16 push rollingCount to 16 (> 15) and write { v: 1, automated: true } to dailyUrl
    for (let i = 0; i < VISIT_PACE_LIMIT_PER_MINUTE; i++) {
      await evaluateVisitGuard(req, { ...opts, now: now + i * 100 });
    }
    const [dailyKey] = [...cache.entries.keys()].filter((u) => u.includes('/day/'));
    expect(JSON.parse(cache.entries.get(dailyKey!)!.body)).toEqual({ v: 1, automated: true });

    // Resuming load #1 must return the initial visit without overwriting dailyUrl back to automated: false
    releaseFirstMatch();
    expect(await p1).toEqual({ kind: 'visit', count: 1 });
    expect(JSON.parse(cache.entries.get(dailyKey!)!.body)).toEqual({ v: 1, automated: true });
  });

  it('repairs dailyUrl to automated:true if a burst trips while load #1 writeCacheJson(automated:false) is in flight (S1)', async () => {
    let signalFalsePut!: () => void;
    let releaseFalsePut!: () => void;
    const falsePutStarted = new Promise<void>((r) => { signalFalsePut = r; });
    const falsePutBlocked = new Promise<void>((r) => { releaseFalsePut = r; });
    const cache = new MemoryEdgeCache();
    const origPut = cache.put.bind(cache);
    cache.put = async (url: string, res: Response) => {
      const body = await res.text();
      if (url.includes('/day/') && body.includes('"automated":false')) {
        signalFalsePut();
        await falsePutBlocked;
      }
      return origPut(url, new Response(body, { headers: res.headers }));
    };
    const now = Date.parse('2026-12-09T09:40:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.79' });
    const opts = { now, cache, getSecret: async () => 'shared-secret' };

    const p1 = evaluateVisitGuard(req, opts);
    await falsePutStarted;
    for (let i = 0; i < VISIT_PACE_LIMIT_PER_MINUTE; i++) {
      await evaluateVisitGuard(req, { ...opts, now: now + i * 100 });
    }
    releaseFalsePut();
    expect(await p1).toEqual({ kind: 'visit', count: 1 });
    const [dailyKey] = [...cache.entries.keys()].filter((u) => u.includes('/day/'));
    expect(JSON.parse(cache.entries.get(dailyKey!)!.body)).toEqual({ v: 1, automated: true });
  });

  it('reuses one ephemeral key across concurrent cold-start requests when secret is null (S2)', async () => {
    const cache = new MemoryEdgeCache();
    const now = Date.parse('2026-12-09T10:15:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.80' });
    const opts = { now, cache, getSecret: async () => null };

    const [h1, h2] = await Promise.all([
      dailySourceHash('203.0.113.80', 'Chrome/120', '2026-12-09', null),
      dailySourceHash('203.0.113.80', 'Chrome/120', '2026-12-09', null),
    ]);
    expect(h1).toBe(h2);

    resetVisitGuardForTests();
    const verdicts = await Promise.all([evaluateVisitGuard(req, opts), evaluateVisitGuard(req, opts)]);
    expect(verdicts.filter((v) => v.kind === 'visit')).toHaveLength(1);
    expect(verdicts.filter((v) => v.kind === 'skip')).toHaveLength(1);
    expect([...cache.entries.keys()].filter((u) => u.includes('/day/'))).toHaveLength(1);
  });

  it('fails open to counting the first visit when cache.match or cache.put throws', async () => {
    const throwingCache: VisitGuardCache = {
      match: async () => { throw new Error('Cache API unavailable'); },
      put: async () => { throw new Error('Cache API unavailable'); },
    };
    const now = Date.parse('2026-12-09T10:20:00.000Z');
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.81' });
    const opts = { now, cache: throwingCache, getSecret: async () => 'shared-secret' };

    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'visit', count: 1 });
    expect(await evaluateVisitGuard(req, opts)).toEqual({ kind: 'skip', count: 0 });
  });

  it('keeps the pace window at 60s across minute boundaries without stretching to ~119s (S2)', async () => {
    const cache = new MemoryEdgeCache();
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.60' });
    const secret = async () => 'shared-secret';

    // 8 loads at 12:00:50..12:00:57 (minute M)
    const m0 = Date.parse('2026-12-09T12:00:50.000Z');
    for (let i = 0; i < 8; i++) {
      const v = await evaluateVisitGuard(req, { now: m0 + i * 1000, cache, getSecret: secret });
      expect(v.kind).toBe(i === 0 ? 'visit' : 'skip');
    }
    // 1 load at 12:01:01 (minute M+1: rolling is 9, but minute M+1 count must store 1, not 9)
    expect(await evaluateVisitGuard(req, { now: Date.parse('2026-12-09T12:01:01.000Z'), cache, getSecret: secret })).toEqual({ kind: 'skip', count: 0 });
    // 7 loads at 12:01:52..12:01:58 (minute M loads have expired from rolling 60s; max in any 60s is 8 <= 15)
    const m1Late = Date.parse('2026-12-09T12:01:52.000Z');
    for (let i = 0; i < 7; i++) {
      expect(await evaluateVisitGuard(req, { now: m1Late + i * 1000, cache, getSecret: secret })).toEqual({ kind: 'skip', count: 0 });
    }
  });

  it('caches the resolved secret for 5 minutes and keeps the secret-derived key on transient errors (S4)', async () => {
    const cache = new MemoryEdgeCache();
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.61' });
    let shouldFail = false;
    const getSecret = jest.fn(async () => {
      if (shouldFail) throw new Error('Secrets Store unavailable');
      return 'root-secret';
    });
    const t0 = Date.parse('2026-12-09T10:00:00.000Z');

    expect(await evaluateVisitGuard(req, { now: t0, cache, getSecret })).toEqual({ kind: 'visit', count: 1 });
    expect(await evaluateVisitGuard(req, { now: t0 + 60_000, cache, getSecret })).toEqual({ kind: 'skip', count: 0 });
    expect(getSecret).toHaveBeenCalledTimes(1);

    // After 5-minute TTL, a transient Secrets Store failure must NOT switch to an ephemeral key or double-count
    shouldFail = true;
    expect(await evaluateVisitGuard(req, { now: t0 + SECRET_CACHE_TTL_MS + 1000, cache, getSecret })).toEqual({ kind: 'skip', count: 0 });
    expect(getSecret).toHaveBeenCalledTimes(2);
  });

  it('promotes a warm isolate to automated when a sibling isolate sets dailyUrl automated:true (S5)', async () => {
    const cache = new MemoryEdgeCache();
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.62' });
    const secret = async () => 'shared-secret';
    const t0 = Date.parse('2026-12-09T11:00:00.000Z');

    // Isolate A handles load #1 (warm entry: automated = false)
    expect(await evaluateVisitGuard(req, { now: t0, cache, getSecret: secret })).toEqual({ kind: 'visit', count: 1 });

    // Simulate sibling Isolate B flagging automated: true in Cache API's dailyUrl
    const [dailyKey] = [...cache.entries.keys()].filter((u) => u.includes('/day/'));
    await cache.put(dailyKey!, new Response(JSON.stringify({ v: 1, automated: true }), { headers: { 'Cache-Control': 'public, max-age=3600' } }));

    // Next minute bucket: warm Isolate A re-checks dailyUrl, promotes automated = true, and skips paceUrl
    cache.putCalls = [];
    for (let i = 0; i < AUTOMATED_FLUSH_BATCH; i++) {
      const verdict = await evaluateVisitGuard(req, { now: t0 + 65_000 + i * 100, cache, getSecret: secret });
      if (i < AUTOMATED_FLUSH_BATCH - 1) expect(verdict).toEqual({ kind: 'skip', count: 0 });
      else expect(verdict).toEqual({ kind: 'automated', count: AUTOMATED_FLUSH_BATCH });
    }
    expect(cache.putCalls.filter((u) => u.includes('/pace/'))).toHaveLength(0);
  });

  it('keeps trackedDay and day keys monotonic across midnight UTC stragglers (S6)', async () => {
    const cache = new MemoryEdgeCache();
    const req = nav('/en', { 'cf-connecting-ip': '203.0.113.63' });
    const secret = async () => null; // ephemeral keys

    // Day D+1 request arrives first
    const d1 = Date.parse('2026-12-10T00:00:01.000Z');
    expect(await evaluateVisitGuard(req, { now: d1, cache, getSecret: secret })).toEqual({ kind: 'visit', count: 1 });

    // Late straggler from day D arrives after day D+1 already populated sources
    const d0 = Date.parse('2026-12-09T23:59:59.000Z');
    await evaluateVisitGuard(req, { now: d0, cache, getSecret: secret });

    // Next request on day D+1 must STILL hit the warm day D+1 entry and NOT double-count
    expect(await evaluateVisitGuard(req, { now: d1 + 1000, cache, getSecret: secret })).toEqual({ kind: 'skip', count: 0 });
  });

  it('extracts client IP from cf-connecting-ip, x-forwarded-for, or x-real-ip', () => {
    expect(clientAddressFromRequest(nav('/en', { 'cf-connecting-ip': ' 203.0.113.5 ', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.5');
    expect(clientAddressFromRequest(nav('/en', { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' }))).toBe('198.51.100.1');
    expect(clientAddressFromRequest(nav('/en', { 'x-real-ip': '192.0.2.1' }))).toBe('192.0.2.1');
    expect(clientAddressFromRequest(nav('/en'))).toBeNull();
  });
});
