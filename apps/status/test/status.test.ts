/**
 * Status page: debounce state machine, uptime math, probes and classification,
 * a full check run on SQLite (state, daily counters, alerts open → resolve,
 * maintenance silence), the public model, HTML (en/ar) and feeds.
 * No network: every fetch is a fake.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_STATUS_COMPONENT_IDS, STATUS_COMPONENT_IDS } from '@al-ummah/shared-types';
import { classify, componentChecks, host, httpProbe, playbackProbes, runChecks, statuspageProbe, wsProbe, type ProbeResult } from '../src/checks';
import { advance, dayLevel, effectiveState, formatUptime, lastDays, overallState, uptime, type StoredState } from '../src/state';
import { runOnce, type StatusEnv } from '../src/run';
import { buildSummary, toJson } from '../src/model';
import { modeToggle, renderIncidentPage, renderStatusPage, siteLinks } from '../src/render';
import { brandHtml, envBadgeHtml, langButtonHtml, modeButtonHtml } from '../../../packages/fanous-tokens/nav/header.js';
import { readFileSync } from 'node:fs';
import { brandOf } from '@al-ummah/tenancy';
import { MOON_ICON_BODY, SUN_ICON_BODY } from '../../../packages/fanous-tokens/nav/mode-toggle.js';
import { atomFeed, rssFeed } from '../src/feed';
import { loadFeedIncidents, loadIncident, prune, publicIncident, publicIncidents, restoreWindowNow } from '../src/store';
import { sqliteD1 } from './d1-sqlite';

const AT = (m: number) => new Date(Date.UTC(2026, 10, 13, 12, m)).toISOString();

describe('debounce (advance)', () => {
  const ok: StoredState = { state: 'operational', raw: 'operational', streak: 5, since: AT(0) };

  it('first run takes the raw state; unknown starts operational', () => {
    assert.equal(advance(null, 'major', AT(1)).next.state, 'major');
    assert.equal(advance(null, 'unknown', AT(1)).next.state, 'operational');
  });

  it('one failure does not change the state; two in a row do', () => {
    const a = advance(ok, 'major', AT(2));
    assert.equal(a.next.state, 'operational');
    assert.equal(a.changed, false);
    const b = advance(a.next, 'major', AT(4));
    assert.equal(b.next.state, 'major');
    assert.equal(b.changed, true);
    assert.equal(b.next.since, AT(4));
  });

  it('flapping (fail, ok, fail, ok) never changes the state', () => {
    let s = ok;
    for (const [i, raw] of (['major', 'operational', 'major', 'operational'] as const).entries()) {
      const r = advance(s, raw, AT(i));
      assert.equal(r.next.state, 'operational');
      s = r.next;
    }
  });

  it('two different bad results take the milder one', () => {
    const a = advance(ok, 'partial', AT(1));
    assert.equal(advance(a.next, 'major', AT(2)).next.state, 'partial');
  });

  it('recovery also needs two good runs', () => {
    const down: StoredState = { state: 'major', raw: 'major', streak: 3, since: AT(0) };
    const a = advance(down, 'operational', AT(1));
    assert.equal(a.next.state, 'major');
    const b = advance(a.next, 'operational', AT(2));
    assert.equal(b.next.state, 'operational');
    assert.equal(b.changed, true);
  });

  it('unknown runs change nothing and break a streak', () => {
    const a = advance(ok, 'major', AT(1));
    const b = advance(a.next, 'unknown', AT(2));
    assert.equal(b.next.state, 'operational');
    assert.equal(advance(b.next, 'major', AT(3)).next.state, 'operational');
  });

  it('counts the streak of identical raw results', () => {
    assert.equal(advance(ok, 'operational', AT(1)).next.streak, 6);
    assert.equal(advance(ok, 'degraded', AT(1)).next.streak, 1);
  });
});

describe('effective and overall state', () => {
  it('an incident makes a component worse, never better', () => {
    assert.equal(effectiveState('operational', ['partial'], false), 'partial');
    assert.equal(effectiveState('major', ['degraded'], false), 'major');
    assert.equal(effectiveState('operational', ['none'], false), 'operational');
  });
  it('maintenance shows unless the checks see an outage', () => {
    assert.equal(effectiveState('degraded', [], true), 'maintenance');
    assert.equal(effectiveState('major', [], true), 'major');
  });
  it('overall is the worst component', () => {
    assert.equal(overallState(['operational', 'maintenance', 'degraded']), 'degraded');
    assert.equal(overallState(['operational', 'operational']), 'operational');
    assert.equal(overallState(['partial', 'major', 'operational']), 'major');
  });
});

describe('uptime math', () => {
  const z = { operational: 0, degraded: 0, partial: 0, major: 0, maintenance: 0, unknown: 0 };
  it('major counts fully, partial 30%, degraded is up, maintenance and unknown are left out', () => {
    assert.equal(uptime([{ ...z, operational: 90, major: 10 }]), 0.9);
    assert.equal(uptime([{ ...z, operational: 90, partial: 10 }]), 0.97);
    assert.equal(uptime([{ ...z, degraded: 50, operational: 50, maintenance: 100, unknown: 7 }]), 1);
    assert.equal(uptime([{ ...z, maintenance: 3 }]), null);
    assert.equal(uptime([]), null);
  });
  it('sums across days', () => {
    assert.equal(uptime([{ ...z, operational: 100 }, { ...z, operational: 50, major: 50 }]), 0.75);
  });
  it('rounds down so a short outage never shows 100%', () => {
    assert.equal(formatUptime(0.99996), '99.99');
    assert.equal(formatUptime(1), '100.00');
    assert.equal(formatUptime(null), null);
  });
  it('a day bar is the worst state of the day', () => {
    assert.equal(dayLevel({ ...z, operational: 700, major: 1 }), 'major');
    assert.equal(dayLevel({ ...z, operational: 700, degraded: 3 }), 'degraded');
    assert.equal(dayLevel({ ...z, maintenance: 3 }), 'maintenance');
    assert.equal(dayLevel(undefined), 'none');
  });
  it('lists the last 90 UTC days ending today', () => {
    const d = lastDays(new Date('2026-11-13T23:59:00Z'), 90);
    assert.equal(d.length, 90);
    assert.equal(d[89], '2026-11-13');
    assert.equal(d[0], '2026-08-16');
  });
});

/** A fake fetch: routes by URL prefix; unmatched URLs fail like a network error. */
function fakeFetch(routes: Record<string, (req: Request) => Response | Promise<Response>>, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as string, init as RequestInit);
    calls.push(`${req.method} ${req.url}`);
    const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => req.url.startsWith(k));
    if (!key) throw new TypeError('fetch failed');
    return routes[key](req);
  }) as typeof fetch;
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

describe('probes', () => {
  it('builds per-env hosts', () => {
    assert.equal(host('production', 'videos.api'), 'https://videos.api.alummahnow.net');
    assert.equal(host('qa', 'videos.api'), 'https://videos.api.qa.alummahnow.net');
    assert.equal(host('stage', 'www'), 'https://www.stage.alummahnow.net');
  });

  it('http probe checks status, body and redirect target', async () => {
    const f = fakeFetch({
      'https://a/ok': () => json({ status: 'healthy' }),
      'https://a/bad': () => json({ status: 'sick' }),
      'https://a/500': () => new Response('x', { status: 500 }),
      'https://a/redir': () => new Response(null, { status: 302, headers: { location: 'https://auth/authorize?x' } }),
    });
    const healthy = (b: unknown) => (b as { status: string }).status === 'healthy';
    assert.equal((await httpProbe({ fetch: f }, 'n', 'https://a/ok', { status: [200], body: healthy })).ok, true);
    assert.match((await httpProbe({ fetch: f }, 'n', 'https://a/bad', { status: [200], body: healthy })).detail, /unexpected body/);
    assert.equal((await httpProbe({ fetch: f }, 'n', 'https://a/500', { status: [200] })).detail, 'HTTP 500');
    assert.equal((await httpProbe({ fetch: f }, 'n', 'https://a/redir', { status: [302], location: /\/authorize\?/ })).ok, true);
    assert.equal((await httpProbe({ fetch: f }, 'n', 'https://a/redir', { status: [302], location: /nowhere/ })).ok, false);
    assert.equal((await httpProbe({ fetch: f }, 'n', 'https://down/', { status: [200] })).ok, false);
  });

  it('reads a page to the end instead of cancelling it, and times only the answer', async () => {
    // Cancelling a still-streaming page made the site log each probe as "Network connection lost."
    let pulled = 0;
    let cancelled = false;
    let t = 0;
    const now = () => t;
    const page = () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        t += 3000; // each chunk arrives later: the body must not count towards the latency
        if (pulled > 3) controller.close();
        else controller.enqueue(new Uint8Array(8));
      },
      cancel() { cancelled = true; },
    }));
    const r = await httpProbe({ fetch: fakeFetch({ 'https://a/en': page }), now }, 'videos home', 'https://a/en', { status: [200] });
    assert.deepEqual([r.ok, r.degraded, cancelled, pulled >= 4], [true, false, false, true]);
  });

  it('marks a slow answer degraded', async () => {
    let t = 0;
    const now = () => (t += 5000);
    const r = await httpProbe({ fetch: fakeFetch({ 'https://a/': () => new Response('ok') }), now }, 'n', 'https://a/', { status: [200] });
    assert.equal(r.ok, true);
    assert.equal(r.degraded, true);
  });

  it('statuspage probe: none ok, minor degraded, major down, unreachable skipped', async () => {
    const page = (indicator: string) => fakeFetch({ 'https://s/': () => json({ status: { indicator } }) });
    assert.equal((await statuspageProbe({ fetch: page('none') }, 'R', 'https://s/')).degraded, false);
    assert.equal((await statuspageProbe({ fetch: page('minor') }, 'R', 'https://s/')).degraded, true);
    assert.equal((await statuspageProbe({ fetch: page('critical') }, 'R', 'https://s/')).ok, false);
    assert.equal((await statuspageProbe({ fetch: fakeFetch({}) }, 'R', 'https://s/')).skipped, true);
  });

  it('statuspage probe with components: only those count, the page indicator when none is listed', async () => {
    const summary = (indicator: string, components: Record<string, string>) =>
      fakeFetch({ 'https://s/': () => json({ status: { indicator }, components: Object.entries(components).map(([name, status]) => ({ name, status })) }) });
    const sending = ['Single Email', 'General API'];
    // Inbound mail down (the 2026-12-16 incidents): sending is fine, so email is up
    const inbound = await statuspageProbe({ fetch: summary('critical', { 'Single Email': 'operational', 'General API': 'operational', Inboxes: 'major_outage' }) }, 'Resend', 'https://s/', sending);
    assert.equal(inbound.ok, true);
    assert.equal(inbound.degraded, false);
    const down = await statuspageProbe({ fetch: summary('major', { 'Single Email': 'major_outage', 'General API': 'operational' }) }, 'Resend', 'https://s/', sending);
    assert.equal(down.ok, false);
    assert.match(down.detail, /Single Email/);
    assert.equal((await statuspageProbe({ fetch: summary('minor', { 'Single Email': 'partial_outage' }) }, 'Resend', 'https://s/', sending)).degraded, true);
    // Renamed components: the page's indicator decides
    assert.equal((await statuspageProbe({ fetch: summary('major', { Sending: 'major_outage' }) }, 'Resend', 'https://s/', sending)).ok, false);
  });

  it('websocket probe needs a 101', async () => {
    assert.equal((await wsProbe({ fetch: fakeFetch({ 'https://r/ws': () => new Response('upgrade', { status: 426 }) }) }, 'ws', 'https://r/ws')).ok, false);
  });

  it('playback reads the newest videos from the API and fetches both manifests; API down → skipped', async () => {
    const calls: string[] = [];
    const f = fakeFetch(
      {
        'https://videos.api.qa.alummahnow.net/api/videos': () => json({ data: [{ id: 'video-01', playUrl: 'https://vz-cb79844a-c5d.b-cdn.net/tok/v1/playlist.m3u8', r2: { status: 'ready', rev: 'revision01', access: 'pub' } }] }),
        'https://media.qa.alummahnow.net/pub/video-01/revision01/master.m3u8': () => new Response('#EXTM3U\n'),
        'https://vz-cb79844a-c5d.b-cdn.net/': () => new Response('#EXTM3U\n'),
      },
      calls,
    );
    const probes = await playbackProbes({ fetch: f }, 'qa');
    assert.deepEqual(probes.map((p) => [p.name, p.ok]), [['R2 media manifest', true], ['Bunny CDN manifest', true]]);
    const down = await playbackProbes({ fetch: fakeFetch({}) }, 'qa');
    assert.equal(classify('playback', down).raw, 'unknown');
  });

  it('shares one video list request across API and playback checks in a run', async () => {
    const calls: string[] = [];
    const fetch = fakeFetch({
      'https://videos.api.qa.alummahnow.net/health': () => json({ status: 'healthy' }),
      'https://videos.api.qa.alummahnow.net/api/videos': () => json({ data: [
        { playUrl: 'https://vz-cb79844a-c5d.b-cdn.net/tok/v1/playlist.m3u8' },
      ] }),
      'https://vz-cb79844a-c5d.b-cdn.net/': () => new Response('#EXTM3U\n'),
    }, calls);
    const results = await runChecks('qa', { fetch });
    assert.equal(results.find((item) => item.component === 'api')?.raw, 'operational');
    assert.equal(results.find((item) => item.component === 'playback')?.raw, 'operational');
    assert.equal(calls.filter((call) => call.includes('/api/videos?')).length, 1);
  });

  it('does not probe URLs outside the media delivery hosts', async () => {
    const calls: string[] = [];
    const f = fakeFetch({
      'https://videos.api.qa.alummahnow.net/api/videos': () => json({ data: [
        { id: 'video-01', playUrl: 'https://other.example.test/playlist.m3u8', r2: { status: 'ready', rev: 'unknown format', access: 'pub' } },
      ] }),
    }, calls);
    const results = await playbackProbes({ fetch: f }, 'qa');
    assert.equal(results[0]?.skipped, true);
    assert.equal(calls.length, 1);
  });

  it('uploads never create anything: only an unauthenticated POST that must get 401', async () => {
    const calls: string[] = [];
    const f = fakeFetch({ 'https://videos.api.alummahnow.net/api/videos/tus': () => new Response('', { status: 401 }), 'https://status.bunny.net/': () => json({ status: { indicator: 'none' } }) }, calls);
    const probes = await componentChecks('production').uploads({ fetch: f });
    assert.equal(classify('uploads', probes).raw, 'operational');
    assert.ok(calls.every((c) => !/upload\/initiate/.test(c)));
  });

  it('defines checks for every component', () => {
    assert.deepEqual(Object.keys(componentChecks('qa')).sort(), [...STATUS_COMPONENT_IDS].sort());
  });
});

describe('classify', () => {
  const p = (ok: boolean, extra: Partial<ProbeResult> = {}): ProbeResult => ({ name: 'p', ok, latencyMs: 100, detail: ok ? 'ok' : 'HTTP 500', ...extra });
  it('all ok → operational; slow → degraded; some fail → partial; all fail → major; none ran → unknown', () => {
    assert.equal(classify('api', [p(true), p(true)]).raw, 'operational');
    assert.equal(classify('api', [p(true), p(true, { degraded: true })]).raw, 'degraded');
    assert.equal(classify('api', [p(true), p(false)]).raw, 'partial');
    assert.equal(classify('api', [p(false), p(false)]).raw, 'major');
    assert.equal(classify('api', [p(true, { skipped: true })]).raw, 'unknown');
    assert.equal(classify('api', [p(false), p(true, { skipped: true })]).raw, 'major');
  });
});

/** Every host answers healthy, except the components listed in `down`. */
function platform(down: string[] = []): typeof fetch {
  const isDown = (url: string) => down.some((h) => url.startsWith(h));
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (isDown(url)) return new Response('down', { status: 503 });
    if (url.includes('/ws')) return new Response('need upgrade', { status: 426 });
    if (url.endsWith('/api/videos/tus')) return new Response('', { status: 401 });
    if (url.includes('admin.auth')) return new Response(null, { status: 302, headers: { location: '/login?redirect=%2F' } });
    if (url.includes('profile.auth')) return new Response(null, { status: 302, headers: { location: 'https://auth.qa.alummahnow.net/authorize?x' } });
    if (url.includes('admin.qa') && url.endsWith('/login')) return new Response(null, { status: 307, headers: { location: '/api/auth/start' } });
    if (url.includes('status.json')) return json({ status: { indicator: 'none' } });
    if (url.includes('/api/videos?') || url.includes('/api/search')) return json({ data: [] });
    if (url.includes('healthz')) return json({ ok: true, status: 'ok' });
    if (url.endsWith('/health')) return json({ status: url.includes('auth.') ? 'ok' : 'healthy' });
    if (url.includes('oauth-authorization-server')) return json({ issuer: 'x' });
    if (url.includes('live-streams')) return json({ success: true });
    void init;
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
}

function statusEnv(db: D1Database): StatusEnv & { posts: unknown[] } {
  const env = { STATUS_DB: db, ENVIRONMENT: 'qa', ERRORS_INGEST_URL: 'https://admin.api.qa.alummahnow.net/internal/errors', INTERNAL_API_KEY: 'k', posts: [] as unknown[] };
  return env;
}

describe('a check run on SQLite', () => {
  it('debounces, counts the day, opens one alert and resolves it', async () => {
    const db = sqliteD1();
    const env = statusEnv(db);
    const posts: { body: { events?: { action?: { key: string } }[]; resolved?: { key: string }[] } }[] = [];
    const withIngest = (f: typeof fetch): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/internal/errors')) {
          posts.push({ body: JSON.parse(String(init?.body)) });
          return new Response('{}', { status: 202 });
        }
        return f(input, init);
      }) as typeof fetch;
    const ctx = { waitUntil: () => undefined };
    const searchDown = withIngest(platform(['https://videos.api.qa.alummahnow.net/api/search']));

    await runOnce(env, ctx, new Date(AT(0)), { fetch: withIngest(platform()) });
    let row = await db.prepare("SELECT * FROM component_state WHERE component = 'search'").first<{ state: string }>();
    assert.equal(row!.state, 'operational');
    // The realtime WebSocket gets 426 in this fake: one of its two probes fails
    assert.equal((await db.prepare("SELECT state FROM component_state WHERE component = 'realtime'").first<{ state: string }>())!.state, 'partial');

    await runOnce(env, ctx, new Date(AT(2)), { fetch: searchDown });
    row = await db.prepare("SELECT * FROM component_state WHERE component = 'search'").first<{ state: string }>();
    assert.equal(row!.state, 'operational', 'one failed run is not an outage');

    await runOnce(env, ctx, new Date(AT(4)), { fetch: searchDown });
    row = await db.prepare("SELECT * FROM component_state WHERE component = 'search'").first<{ state: string; alert_open: number }>();
    assert.equal(row!.state, 'major');
    assert.equal(row!.alert_open, 1);
    await new Promise((r) => setTimeout(r, 10));
    const opened = posts.flatMap((p) => p.body.events ?? []).map((e) => e.action?.key);
    assert.ok(opened.includes('status:search'));

    await runOnce(env, ctx, new Date(AT(6)), { fetch: searchDown });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(posts.flatMap((p) => p.body.events ?? []).filter((e) => e.action?.key === 'status:search').length, 1, 'alert opened once');

    await runOnce(env, ctx, new Date(AT(8)), { fetch: withIngest(platform()) });
    await runOnce(env, ctx, new Date(AT(10)), { fetch: withIngest(platform()) });
    await new Promise((r) => setTimeout(r, 10));
    row = await db.prepare("SELECT * FROM component_state WHERE component = 'search'").first<{ state: string; alert_open: number }>();
    assert.equal(row!.state, 'operational');
    assert.equal(row!.alert_open, 0);
    assert.ok(posts.some((p) => p.body.resolved?.some((r) => r.key === 'status:search')));

    const day = await db.prepare("SELECT * FROM daily WHERE component = 'search'").first<{ operational: number; major: number }>();
    assert.equal(day!.operational + day!.major, 6);
    assert.equal(day!.major, 3, "runs at :04, :06 and :08 (recovery also needs two good runs)");
  });

  it('a maintenance window silences alerts and counts as maintenance', async () => {
    const db = sqliteD1();
    const env = statusEnv(db);
    await db.prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, ends_at, created_at, created_by, updated_at, updated_by)
      VALUES ('m', 'maintenance', 'Upgrade', 'ترقية', 'in_progress', 'maintenance', '["cms"]', ?, ?, ?, 'u', ?, 'u')`).bind(AT(0), AT(59), AT(0), AT(0)).run();
    const f = platform(['https://cms.qa.alummahnow.net']);
    const ctx = { waitUntil: () => undefined };
    for (const m of [1, 3, 5]) await runOnce(env, ctx, new Date(AT(m)), { fetch: f });
    const row = await db.prepare("SELECT state, alert_open FROM component_state WHERE component = 'cms'").first<{ state: string; alert_open: number }>();
    assert.equal(row!.state, 'major');
    assert.equal(row!.alert_open, 0);
    const day = await db.prepare("SELECT maintenance FROM daily WHERE component = 'cms'").first<{ maintenance: number }>();
    assert.equal(day!.maintenance, 3);
  });
});

async function seeded() {
  const db = sqliteD1();
  const now = new Date('2026-11-13T13:00:00Z');
  await db.prepare(`INSERT INTO component_state VALUES ('playback', 'operational', 'operational', 3, ?, ?, 300, 'ok', 0)`).bind(AT(0), AT(58)).run();
  await db.prepare(`INSERT INTO daily (component, day, operational, major) VALUES ('playback', '2026-11-13', 90, 10)`).run();
  await db.prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, created_at, created_by, updated_at, updated_by)
    VALUES ('i1', 'incident', 'Slow <videos>', 'مرئيات بطيئة', 'identified', 'partial', '["playback"]', ?, ?, 'u', ?, 'u')`).bind(AT(0), AT(0), AT(10)).run();
  await db.prepare(`INSERT INTO incident_updates VALUES ('u1', 'i1', 'identified', 'A slow CDN region.', 'منطقة بطيئة.', ?, 'u')`).bind(AT(10)).run();
  await db.prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
    VALUES ('gone', 'incident', 'Deleted', 'محذوفة', 'investigating', 'major', '["api"]', ?, ?, 'u', ?, 'u', '2026-10-01T00:00:00Z', 'u')`).bind(AT(0), AT(0), AT(0)).run();
  // Internal only (staff tools): never public. Mixed: public with its internal component dropped.
  await db.prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, created_at, created_by, updated_at, updated_by)
    VALUES ('int', 'incident', 'CMS down', 'تعطل نظام المحتوى', 'investigating', 'major', '["cms","admin"]', ?, ?, 'u', ?, 'u')`).bind(AT(1), AT(1), AT(11)).run();
  await db.prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, created_at, created_by, updated_at, updated_by)
    VALUES ('mix', 'incident', 'Search and API slow', 'بطء البحث', 'investigating', 'degraded', '["search","api"]', ?, ?, 'u', ?, 'u')`).bind(AT(2), AT(2), AT(12)).run();
  await db.prepare(`INSERT INTO component_state VALUES ('cms', 'major', 'major', 3, ?, ?, 300, 'https://cms.qa.alummahnow.net/healthz HTTP 500', 1)`).bind(AT(0), AT(58)).run();
  return { db, now };
}

describe('internal components stay off the public page', () => {
  it('splits the catalog: user-facing public, staff tools and back ends internal', () => {
    assert.deepEqual([...PUBLIC_STATUS_COMPONENT_IDS].sort(), ['live', 'playback', 'profile', 'realtime', 'search', 'signin', 'uploads', 'videos', 'www']);
    for (const id of ['api', 'cms', 'admin', 'admin-api', 'auth-admin', 'email']) assert.ok(STATUS_COMPONENT_IDS.includes(id as never), id);
  });

  it('JSON, page, feeds and incident pages show no internal component, incident or host', async () => {
    const { db, now } = await seeded();
    const s = await buildSummary(db, now, 'production');
    assert.deepEqual(s.components.map((c) => c.id), [...PUBLIC_STATUS_COMPONENT_IDS]);
    assert.equal(s.overall, 'partial', 'the CMS major outage does not reach the headline');
    const mix = s.active.find((i) => i.id === 'mix')!;
    assert.deepEqual(mix.components, ['search']);
    const json = JSON.stringify(toJson(s));
    const html = renderStatusPage(s, { brand: brandOf(), locale: 'en', path: '', assetVersion: 'v', environment: 'production' });
    for (const text of [json, html, atomFeed('en', brandOf(), 'https://status.alummahnow.net', publicIncidents(await loadFeedIncidents(db)), now)]) {
      assert.doesNotMatch(text, /CMS down|"cms"|"admin"|"api"|data-component="(cms|admin|api|email)|Videos admin|Admin API|cms\.qa|admin\.api|admin\.auth/);
    }
    assert.equal(publicIncident(await loadIncident(db, 'int')), null);
    assert.deepEqual(publicIncident(await loadIncident(db, 'mix'))!.components, ['search']);
  });
});

describe('public model, page and feeds', () => {
  it('applies open incidents to components; deleted incidents are hidden', async () => {
    const { db, now } = await seeded();
    const s = await buildSummary(db, now, 'production');
    const playback = s.components.find((c) => c.id === 'playback')!;
    assert.equal(playback.state, 'partial');
    assert.equal(playback.checked, 'operational');
    assert.equal(playback.uptime90, '90.00');
    assert.equal(playback.days.length, 90);
    assert.equal(s.overall, 'partial');
    assert.deepEqual(s.active.map((i) => i.id).sort(), ['i1', 'mix']);
    assert.equal(s.components.find((c) => c.id === 'api'), undefined, 'the videos API is internal');
    assert.equal(s.components.find((c) => c.id === 'search')!.state, 'degraded', 'the mixed incident still marks its public component');
    const j = toJson(s);
    assert.equal(j.components.length, PUBLIC_STATUS_COMPONENT_IDS.length);
    assert.equal(j.incidents.active.find((i) => i.id === 'i1')!.title.ar, 'مرئيات بطيئة');
  });

  it('renders en (ltr) and ar (rtl), escapes incident text', async () => {
    const { db, now } = await seeded();
    const s = await buildSummary(db, now, 'production');
    const en = renderStatusPage(s, { brand: brandOf(), locale: 'en', path: '', assetVersion: 'v', environment: 'production' });
    assert.match(en, /<html lang="en" dir="ltr">/);
    assert.match(en, /Slow &lt;videos&gt;/);
    assert.doesNotMatch(en, /<videos>/);
    assert.match(en, /Some systems are having problems/);
    const ar = renderStatusPage(s, { brand: brandOf(), locale: 'ar', path: '', assetVersion: 'v', environment: 'qa' });
    assert.match(ar, /<html lang="ar" dir="rtl">/);
    assert.match(ar, /مرئيات بطيئة/);
    assert.match(ar, /class="aun-env"[^>]*>QA</);
    const page = renderIncidentPage(await loadIncident(db, 'i1'), { brand: brandOf(), locale: 'en', path: '/incidents/i1', assetVersion: 'v', environment: 'production' });
    assert.match(page, /A slow CDN region/);
    assert.equal(await loadIncident(db, 'gone'), null);
  });

  it('feeds list incidents with links per language', async () => {
    const { db, now } = await seeded();
    const list = (await buildSummary(db, now, 'production')).active;
    const atom = atomFeed('ar', brandOf(), 'https://status.alummahnow.net', list, now);
    assert.match(atom, /<feed xmlns="http:\/\/www.w3.org\/2005\/Atom" xml:lang="ar">/);
    assert.match(atom, /<link rel="alternate" href="https:\/\/status\.alummahnow\.net\/ar\/incidents\/i1"\/>/);
    const rss = rssFeed('en', brandOf(), 'https://status.alummahnow.net', list, now);
    assert.match(rss, /<title>Slow &lt;videos&gt; \(Identified\)<\/title>/);
  });

  it('prune keeps 100 days and purges incidents deleted 30+ days ago', async () => {
    const { db, now } = await seeded();
    await db.prepare(`INSERT INTO daily (component, day, operational) VALUES ('api', '2026-07-01', 5)`).run();
    await prune(db, now);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM daily WHERE day = '2026-07-01'`).first<{ n: number }>())!.n, 0);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE id = 'gone'`).first<{ n: number }>())!.n, 0);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE id = 'i1'`).first<{ n: number }>())!.n, 1);
  });

  it('prune deletes webhooks deleted 30+ days ago with their deliveries; keeps newer deleted ones and email subscribers', async () => {
    const { db, now } = await seeded();
    const hook = (id: string, deletedAt: string | null) =>
      db.prepare(`INSERT INTO subscribers (id, kind, address, name, status, secret, created_at, deleted_at, deleted_by) VALUES (?, 'webhook', ?, 'Hook', 'active', 's', '2026-09-01T00:00:00Z', ?, ?)`)
        .bind(id, `https://hooks.example.com/${id}`, deletedAt, deletedAt ? 'admin-1' : null).run();
    await hook('old', '2026-10-13T12:59:00Z'); // 30 days and a minute before now
    await hook('recent', '2026-10-20T00:00:00Z');
    await hook('live', null);
    await db.prepare(`INSERT INTO subscribers (id, kind, address, status, token, created_at) VALUES ('mail', 'email', 'a@example.com', 'active', 'tok', '2026-09-01T00:00:00Z')`).run();
    await db.prepare(`INSERT INTO notifications (id, incident_id, event, created_at) VALUES ('n1', 'i1', 'created', ?)`).bind(AT(0)).run();
    for (const sub of ['old', 'recent', 'live', 'mail']) {
      await db.prepare(`INSERT INTO deliveries (notification_id, subscriber_id, status, updated_at) VALUES ('n1', ?, 'sent', ?)`).bind(sub, AT(0)).run();
    }
    await prune(db, now);
    const ids = ((await db.prepare(`SELECT id FROM subscribers ORDER BY id`).all<{ id: string }>()).results ?? []).map((r) => r.id);
    assert.deepEqual(ids, ['live', 'mail', 'recent']);
    const delivered = ((await db.prepare(`SELECT subscriber_id FROM deliveries ORDER BY subscriber_id`).all<{ subscriber_id: string }>()).results ?? []).map((r) => r.subscriber_id);
    assert.deepEqual(delivered, ['live', 'mail', 'recent']);
  });

  it('prune follows the admin restore window (Platform settings → Retention): 60 days keeps a 31-day-old deleted webhook', async () => {
    const { db, now } = await seeded();
    await db.prepare(`INSERT INTO subscribers (id, kind, address, name, status, secret, created_at, deleted_at, deleted_by) VALUES ('kept', 'webhook', 'https://hooks.example.com/kept', 'Hook', 'active', 's', '2026-09-01T00:00:00Z', '2026-10-12T00:00:00Z', 'admin-1')`).run();
    await prune(db, now, 60);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM subscribers WHERE id = 'kept'`).first<{ n: number }>())!.n, 1);
    await prune(db, now, 7);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM subscribers WHERE id = 'kept'`).first<{ n: number }>())!.n, 0);
  });

  it('the restore window comes from status_settings (admin-api copies it); a shortening keeps what was deleted before it on the old window', async () => {
    const { db, now } = await seeded();
    assert.deepEqual(await restoreWindowNow(db), { days: 30, promises: [] }, 'no row: 30 days');
    const put = (value: unknown) => db.prepare(`INSERT INTO status_settings (key, value, updated_at) VALUES ('retention-soft-delete', ?, 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(value)).run();
    await put({ days: 60, promises: [] });
    assert.deepEqual(await restoreWindowNow(db), { days: 60, promises: [] });
    // Shortened from 60 to 7 ten days ago: a webhook deleted before that keeps 60 days, one deleted after it 7
    const changedAt = new Date(now.getTime() - 10 * 86_400_000).toISOString();
    await put({ days: 7, promises: [{ before: changedAt, days: 60 }] });
    const window = await restoreWindowNow(db);
    const hook = (id: string, daysAgo: number) =>
      db.prepare(`INSERT INTO subscribers (id, kind, address, name, status, secret, created_at, deleted_at, deleted_by) VALUES (?, 'webhook', ?, 'Hook', 'active', 's', '2026-09-01T00:00:00Z', ?, 'admin-1')`)
        .bind(id, `https://hooks.example.com/${id}`, new Date(now.getTime() - daysAgo * 86_400_000).toISOString()).run();
    await hook('before-change', 20);
    await hook('after-change', 8);
    await prune(db, now, window);
    const left = async () => ((await db.prepare(`SELECT id FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL ORDER BY id`).all<{ id: string }>()).results ?? []).map((r) => r.id);
    assert.deepEqual(await left(), ['before-change'], 'deleted before the change: 60 days; after it: 7');
    // 41 days on, the one deleted 20 days before now is 61 days old: past its 60
    await prune(db, new Date(now.getTime() + 41 * 86_400_000), window);
    assert.deepEqual(await left(), []);
    await put('broken');
    assert.deepEqual(await restoreWindowNow(db), { days: 30, promises: [] });
  });
});

describe('header: the shared builders, the way back and the Light / Dark control', () => {
  const empty = { overall: 'operational', lastCheckedAt: null, components: [], active: [], upcoming: [], history: [] } as unknown as Parameters<typeof renderStatusPage>[0];
  const page = (locale: 'en' | 'ar', environment: string, path = '', search = '') => renderStatusPage(empty, { brand: brandOf(), locale, path, search, assetVersion: 'v', environment });
  const header = (html: string) => html.slice(html.indexOf('<header'), html.indexOf('</header>') + 9);
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url));

  it('is the shared header: brand, env badge, app links, language, light/dark from header.js', () => {
    for (const locale of ['en', 'ar'] as const) {
      const prefix = locale === 'ar' ? '/ar' : '';
      const h = header(page(locale, 'qa'));
      assert.match(h, /^<header class="aun-header">\s*<div class="aun-header-row">/);
      assert.ok(h.includes(brandHtml({ lang: locale, href: prefix || '/', app: locale === 'ar' ? 'الحالة' : 'Status' })), 'brand: the status home, "Status" on the second line');
      assert.ok(h.includes(envBadgeHtml('qa', locale)));
      assert.doesNotMatch(h, /aun-app|alummahnow\.net/, 'no links to other sites in the header (owner, 2026-11-15)');
      assert.ok(h.includes(langButtonHtml({ lang: locale, href: locale === 'ar' ? '/' : '/ar' })));
      // reading order: brand, env, primary, tools (language, light/dark)
      const at = (re: RegExp) => h.search(re);
      assert.ok(at(/class="aun-brand"/) < at(/class="aun-env"/) && at(/class="aun-env"/) < at(/aun-header-primary/) && at(/aun-header-primary/) < at(/class="aun-lang"/) && at(/class="aun-lang"/) < at(/id="mode-toggle"/));
      assert.doesNotMatch(h, /aun-acct-btn|aun-signin/, 'no account here: the status page has no sign-in');
    }
    assert.doesNotMatch(header(page('en', 'production')), /aun-env/, 'no badge in production');
    // the stylesheets: Fawanees tokens, then the shared header, then the page's own
    const html = page('en', 'qa');
    assert.ok(html.indexOf('/fanous/tokens.css') < html.indexOf('/aun-nav/aun-nav.css') && html.indexOf('/aun-nav/aun-nav.css') < html.indexOf('/status.css'));
  });

  it("links the apps to this environment's own www and videos hosts, in the page language", () => {
    assert.deepEqual(siteLinks('en', 'production', brandOf()), { www: 'https://www.alummahnow.net/en/', videos: 'https://videos.alummahnow.net/en' });
    assert.deepEqual(siteLinks('ar', 'stage', brandOf()), { www: 'https://www.stage.alummahnow.net/ar/', videos: 'https://videos.stage.alummahnow.net/ar' });
    assert.deepEqual(siteLinks('en', 'qa', brandOf()), { www: 'https://www.qa.alummahnow.net/en/', videos: 'https://videos.qa.alummahnow.net/en' });
    assert.deepEqual(siteLinks('en', 'development', brandOf()), siteLinks('en', 'qa', brandOf()), 'local dev links to QA, like its checks');
    for (const [env, sub] of [['production', ''], ['stage', '.stage'], ['qa', '.qa']] as const) {
      const d = sub.replace('.', '\\.');
      assert.match(page('en', env), new RegExp(`<footer[^]*<a href="https://www${d}\\.alummahnow\\.net/en/"><img src="/aun-nav/icons/www\\.webp"[^>]*>Website</a> <a href="https://videos${d}\\.alummahnow\\.net/en"><img src="/aun-nav/icons/videos\\.webp"[^>]*>Videos</a>`));
    }
    const ar = page('ar', 'production');
    // the header has none: the footer carries them
    assert.match(ar, /<footer[^]*<nav class="foot-apps" aria-label="تطبيقات الأمة الآن"><a href="https:\/\/www\.alummahnow\.net\/ar\/">[^]*الموقع<\/a> <a href="https:\/\/videos\.alummahnow\.net\/ar">[^]*المرئيات<\/a><\/nav>/);
  });

  it('the language button keeps the page and the query, and never leaves this host', () => {
    assert.match(header(page('en', 'qa', '/incidents/i1', '?a=1&b=2')), /<a class="aun-lang" href="\/ar\/incidents\/i1\?a=1&amp;b=2" hreflang="ar">/);
    assert.match(header(page('ar', 'qa', '/incidents/i1', '?a=1')), /<a class="aun-lang" href="\/incidents\/i1\?a=1" hreflang="en">/);
    assert.match(header(page('ar', 'qa', '', '')), /<a class="aun-lang" href="\/" hreflang="en">/);
    assert.match(header(page('ar', 'qa', '', '?')), /<a class="aun-lang" href="\/" hreflang="en">/);
    // a path that would otherwise start with two slashes is collapsed (samePath): never protocol-relative
    for (const bad of ['//evil.example', '/\\evil.example']) {
      const href = /<a class="aun-lang" href="([^"]*)"/.exec(header(page('ar', 'qa', bad)))![1];
      assert.equal(new URL(href.replace(/&amp;/g, '&'), 'https://status.qa.alummahnow.net').host, 'status.qa.alummahnow.net', bad);
    }
  });

  it('serves the shared header files byte-equal to packages/fanous-tokens and the videos logo', () => {
    for (const id of ['www', 'videos']) {
      assert.deepEqual(read(`../public/aun-nav/icons/${id}.webp`), read(`../../../packages/fanous-tokens/nav/icons/${id}.webp`), id);
    }
    assert.deepEqual(read('../public/aun-nav/aun-nav.css'), read('../../../packages/fanous-tokens/nav/aun-nav.css'), 'aun-nav.css');
    assert.deepEqual(read('../public/fanous/tokens.css'), read('../../../packages/fanous-tokens/generated/fawanees/web/tokens.css'), 'Fawanees tokens');
    assert.deepEqual(read('../public/brand/logo-64.webp'), read('../../web/public/brand/logo-64.webp'), 'logo');
  });

  it('the no-JS header colours are the Fawanees light nav tokens', () => {
    const css = read('../public/status.css').toString();
    const tokens = read('../../../packages/fanous-tokens/generated/fawanees/web/tokens.css').toString();
    const light = tokens.slice(tokens.indexOf("[data-fanous-theme='light']"));
    const block = css.slice(css.indexOf(':root:not([data-fanous-theme])'), css.indexOf('}', css.indexOf(':root:not([data-fanous-theme])')));
    const vars = [...block.matchAll(/(--fanous-[a-z-]+): (#[0-9a-f]+);/g)];
    assert.ok(vars.length >= 8);
    for (const [, name, value] of vars) assert.ok(light.includes(`${name}: ${value};`), `${name} ${value}`);
    assert.match(css, /\[hidden\] \{ display: none !important; \}/, 'hidden beats the shared button display');
  });

  it('is the shared icon toggle: Moon and Sun, named for the mode it switches to, hidden until mode.js runs', () => {
    const en = page('en', 'production');
    // Found by plain search, not a regex over the page
    const at = en.indexOf('id="mode-toggle"');
    assert.ok(at > 0, 'toggle rendered');
    const end = en.indexOf('</button>', at);
    const btn = [en.slice(en.lastIndexOf('<button', at), end + '</button>'.length), en.slice(en.indexOf('>', at) + 1, end)];
    assert.match(btn[0], /^<button type="button" class="aun-icon-btn aun-mode" id="mode-toggle" data-testid="theme-toggle" data-label-dark="Switch to dark mode" data-label-light="Switch to light mode" hidden aria-label="Switch to dark mode" title="Switch to dark mode">/);
    assert.equal(btn[0], modeToggle('en'));
    assert.ok(modeButtonHtml({ lang: 'en', dark: false }).includes(MOON_ICON_BODY));
    assert.doesNotMatch(btn[0], /aria-pressed|Dark mode</);
    assert.ok(btn[1].includes(MOON_ICON_BODY) && btn[1].includes(SUN_ICON_BODY), 'both Lucide icons, CSS shows one');
    assert.ok(btn[1].split('</svg>').every((part) => part === '' || part.startsWith('<svg')), 'icons only, the name is the label');
    const ar = page('ar', 'production');
    assert.match(ar, /data-label-dark="التبديل إلى الوضع الداكن" data-label-light="التبديل إلى الوضع الفاتح" hidden aria-label="التبديل إلى الوضع الداكن"/);
  });
});

describe('alert recipients (#1433)', () => {
  it('reads the admin-set list from status_settings, else the support inbox', async () => {
    const { statusAlertRecipients } = await import('../src/run');
    const db = sqliteD1();
    assert.deepEqual(await statusAlertRecipients(db, 'support@alummahnow.net'), ['support@alummahnow.net']);
    await db.prepare('INSERT INTO status_settings (key, value, updated_at) VALUES (?, ?, ?)').bind('alert-recipients', JSON.stringify(['ops@example.org', 'not an address', 'oncall@example.org']), '2026-12-08T00:00:00Z').run();
    assert.deepEqual(await statusAlertRecipients(db, 'support@alummahnow.net'), ['ops@example.org', 'oncall@example.org']);
    await db.prepare('UPDATE status_settings SET value = ? WHERE key = ?').bind('{broken', 'alert-recipients').run();
    assert.deepEqual(await statusAlertRecipients(db, 'support@alummahnow.net'), ['support@alummahnow.net']);
  });
});
