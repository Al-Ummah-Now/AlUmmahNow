/**
 * /api/discovery (wiki E07 "Discovery ranking"): admins pin videos and channels into the ranked
 * lists, keep them off, order the home page rails and rank now; moderators only read. Every change
 * is audited (and the audit row dropped when the change fails), and a pin or exclusion queues a
 * ranking run on api-videos.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { FEATURED_KEEP_DAYS } from '@al-ummah/shared-types';
import router, { homeRailsView, parseTarget } from '../src/routers/discovery.router';
import { sqliteD1 } from './d1-sqlite';

function searchD1() {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, f), 'utf8'));
  const exec = (sql: string, args: unknown[]) => {
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql) || /\bRETURNING\b/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true };
    stmt.run(...params);
    return { results: [], success: true };
  };
  const statement = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => (exec(sql, args).results[0] as unknown) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  });
  return { raw, prepare: (sql: string) => statement(sql), batch: async (list: any[]) => list.map((s) => s._exec()) };
}

function setup(roles: string[], statusAvailable = true) {
  const search = searchD1();
  search.raw.exec(`INSERT INTO search_videos (id, channel_id, payload) VALUES ('vid-1', 'ch-1', '{"title":"Tafsir of Al-Fatiha","titleLocalized":{"ar":"تفسير الفاتحة"},"thumbnailUrl":"https://img/1.jpg"}')`);
  search.raw.exec(`INSERT INTO search_channels (id, payload) VALUES ('ch-1', '{"name":"Sheikh Channel","avatarUrl":"https://img/c.jpg"}')`);
  search.raw.exec(`INSERT INTO content_ownership (kind, id, owner_id, handle) VALUES ('channel', 'ch-1', 'u1', 'SheikhChannel')`);
  const reports = sqliteD1();
  const calls: string[] = [];
  search.raw.exec(`INSERT INTO search_videos (id, channel_id, payload) VALUES ('vid-2', 'ch-1', '{"title":"A private draft","thumbnailUrl":"https://img/2.jpg"}')`);
  search.raw.exec(`INSERT INTO search_videos (id, channel_id, payload) VALUES ('vid-3', 'ch-1', '{"title":"Flagged upload","thumbnailUrl":"https://img/3.jpg"}')`);
  const stored: Record<string, unknown> = {
    'vid-1': { id: 'vid-1', title: 'Tafsir of Al-Fatiha', isPublic: true, uploadStatus: 'ready' },
    'vid-2': { id: 'vid-2', title: 'A private draft', isPublic: false, uploadStatus: 'ready' },
    'vid-3': { id: 'vid-3', title: 'Flagged upload', isPublic: true, uploadStatus: 'ready' },
  };
  const videos = { async get(id: string) { const v = stored[id]; return v ? { json: async () => v } : null; } };
  const env = {
    videos,
    SEARCH_DB: search,
    REPORTS_DB: reports,
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const path = new URL(input).pathname;
        calls.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/internal/discovery/status') return Response.json({ success: true, result: { lastRun: null, jobs: [], rails: [] } });
        if (path === '/internal/discovery/featured/preview') return Response.json({ success: true, result: { surface: 'home', cells: [] } });
        if (path === '/internal/discovery/pins/status' && !statusAvailable) return new Response(null, { status: 503 });
        if (path === '/internal/discovery/pins/status') return Response.json({ success: true, result: { at: new Date().toISOString(), pins: [], ranking: false } });
        if (path === '/internal/discovery/rank') return Response.json({ success: true, result: { job: { id: 'j1' }, existing: false } }, { status: 202 });
        return Response.json({ success: true, result: { rail: 'top', scope: '', meta: null, items: [] } });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/discovery', router);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const send = (method: string, json?: unknown): RequestInit => ({ method, ...(json === undefined ? {} : { body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } }) });
  const audit = async () =>
    ((await reports.prepare("SELECT key, new_value FROM site_settings_log WHERE key LIKE 'content:discovery:%' ORDER BY created_at, rowid").all<any>()).results ?? []).map((r: any) => ({ key: r.key, action: JSON.parse(r.new_value).action }));
  const state = async () => ((await (await req('/api/discovery')).json()) as any).result;
  return { req, send, audit, state, search, calls, reports, stored };
}

describe('/api/discovery', () => {
  it('moderators read everything and change nothing', async () => {
    const { req, send, state, audit } = setup(['moderator']);
    const s = await state();
    assert.equal(s.canManage, false);
    assert.deepEqual(s.homeRails.map((r: any) => r.rail), ['featured', 'trending', 'new', 'popular', 'categories']);
    for (const [path, init] of [
      ['/api/discovery/pins', send('POST', { rail: 'featured', kind: 'video', target: 'vid-1', position: 1 })],
      ['/api/discovery/exclusions', send('POST', { kind: 'video', target: 'vid-1' })],
      ['/api/discovery/home-rails', send('PUT', { rails: [] })],
      ['/api/discovery/run', send('POST', {})],
      ['/api/discovery/pins/p/win', send('POST', {})],
      ['/api/discovery/featured/pins/p/win', send('POST', {})],
    ] as const) {
      assert.equal((await req(path, init)).status, 403, path);
    }
    assert.deepEqual(await audit(), []);
  });

  it('an admin pins a video: stored, named, audited, and a ranking run is queued', async () => {
    const { req, send, state, audit, calls } = setup(['admin']);
    const res = await req('/api/discovery/pins', send('POST', { rail: 'featured', kind: 'video', target: 'vid-1', position: 2, note: 'Ramadan' }));
    assert.equal(res.status, 201, await res.clone().text());
    const { pin, ranking } = ((await res.json()) as any).result;
    assert.equal(ranking, true);
    assert.equal(pin.title, 'Tafsir of Al-Fatiha');
    assert.equal(pin.titleLocalized.ar, 'تفسير الفاتحة');
    assert.equal(pin.state, 'active');
    assert.deepEqual(await audit(), [{ key: 'content:discovery:video:vid-1', action: 'discovery.pin' }]);
    assert.ok(calls.includes('POST /internal/discovery/rank'));
    assert.equal((await state()).pins.length, 1);
    // The same place twice is refused
    assert.equal((await req('/api/discovery/pins', send('POST', { rail: 'featured', kind: 'video', target: 'vid-1', position: 1 }))).status, 409);
  });

  it('lists a rail pin as ended through the last millisecond of its retention window', async (t) => {
    const { req, send, state } = setup(['admin']);
    const end = Date.parse('2026-12-01T00:00:00Z');
    let now = end - 1;
    t.mock.method(Date, 'now', () => now);
    const res = await req('/api/discovery/pins', send('POST', { rail: 'new', kind: 'video', target: 'vid-1', position: 1, endsAt: new Date(end).toISOString() }));
    assert.equal(res.status, 201, await res.clone().text());
    now = end + FEATURED_KEEP_DAYS * 86_400_000;
    const [pin] = (await state()).pins;
    assert.equal(pin.targetId, 'vid-1');
    assert.equal(pin.state, 'ended');
  });

  it('a channel is found by its picker id or @handle; unknown targets and bad input are refused without an audit row', async () => {
    const { req, send, audit } = setup(['admin']);
    assert.equal((await req('/api/discovery/pins', send('POST', { rail: 'category:fiqh', kind: 'channel', target: '@sheikhchannel', position: 1 }))).status, 201);
    assert.equal((await req('/api/discovery/pins', send('POST', { rail: 'trending', kind: 'video', target: 'nope', position: 1 }))).status, 404);
    assert.equal((await req('/api/discovery/pins', send('POST', { rail: 'sideways', kind: 'video', target: 'vid-1', position: 1 }))).status, 400);
    assert.equal((await req('/api/discovery/pins', send('POST', { rail: 'trending', kind: 'video', target: 'vid-1', position: 99 }))).status, 400);
    const window = await req('/api/discovery/pins', send('POST', { rail: 'trending', kind: 'video', target: 'vid-1', position: 1, startsAt: '2026-12-02T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' }));
    assert.equal(window.status, 400);
    assert.equal(((await window.json()) as any).code, 'invalid_window');
    assert.deepEqual((await audit()).map((a) => a.key), ['content:discovery:channel:ch-1']);
  });

  it('edits and removes a pin; the removed pin comes back for Undo', async () => {
    const { req, send, audit } = setup(['admin']);
    const created = ((await (await req('/api/discovery/pins', send('POST', { rail: 'new', kind: 'video', target: 'vid-1', position: 1 }))).json()) as any).result.pin;
    const edited = ((await (await req(`/api/discovery/pins/${created.id}`, send('PATCH', { position: 3, startsAt: '2030-01-01T00:00:00Z' }))).json()) as any).result;
    assert.equal(edited.changed, true);
    assert.equal(edited.pin.position, 3);
    assert.equal(edited.pin.state, 'scheduled');
    const removed = ((await (await req(`/api/discovery/pins/${created.id}`, send('DELETE'))).json()) as any).result.pin;
    assert.equal(removed.rail, 'new');
    assert.equal((await req(`/api/discovery/pins/${created.id}`, send('DELETE'))).status, 404);
    assert.deepEqual((await audit()).map((a) => a.action), ['discovery.pin', 'discovery.pin-edit', 'discovery.unpin']);
  });

  it('every pin and exclusion write gives the curation a new revision (a running ranking run ranks again)', async () => {
    const { req, send, search } = setup(['admin']);
    const revision = () => (search.raw.prepare("SELECT value FROM search_meta WHERE key = 'discovery:curation-rev'").get() as { value?: string } | undefined)?.value ?? null;
    const seen = new Set<string | null>([revision()]);
    const step = async (label: string, path: string, init: RequestInit) => {
      const res = await req(path, init);
      assert.ok(res.status < 300, `${label}: ${res.status} ${await res.clone().text()}`);
      const now = revision();
      assert.ok(now && !seen.has(now), `${label} bumps the revision`);
      seen.add(now);
      return res;
    };
    const pin = ((await (await step('pin', '/api/discovery/pins', send('POST', { rail: 'new', kind: 'video', target: 'vid-1', position: 1 }))).json()) as any).result.pin;
    await step('edit', `/api/discovery/pins/${pin.id}`, send('PATCH', { position: 2 }));
    await step('unpin', `/api/discovery/pins/${pin.id}`, send('DELETE'));
    await step('exclude', '/api/discovery/exclusions', send('POST', { kind: 'channel', target: 'ch-1' }));
    await step('include', '/api/discovery/exclusions/channel/ch-1', send('DELETE'));
  });

  it('keeps a channel off the lists and allows it again', async () => {
    const { req, send, state, audit, search } = setup(['admin']);
    const res = await req('/api/discovery/exclusions', send('POST', { kind: 'channel', target: 'ch-1', reason: 'Demo content' }));
    assert.equal(res.status, 201);
    assert.equal(search.raw.prepare('SELECT COUNT(*) AS n FROM discovery_exclusions').get()!.n, 1);
    assert.equal((await state()).exclusions[0].title, 'Sheikh Channel');
    assert.equal((await req('/api/discovery/exclusions', send('POST', { kind: 'channel', target: 'ch-1' }))).status, 409);
    assert.equal((await req('/api/discovery/exclusions/channel/ch-1', send('DELETE'))).status, 200);
    assert.deepEqual((await audit()).map((a) => a.action), ['discovery.exclude', 'discovery.include']);
  });

  it('orders and switches the home rails, keeps at least one, audits only real changes', async () => {
    const { req, send, state, audit } = setup(['super_admin']);
    const order = [
      { rail: 'new', enabled: true },
      { rail: 'featured', enabled: true },
      { rail: 'trending', enabled: false },
      { rail: 'popular', enabled: true },
      { rail: 'categories', enabled: true },
    ];
    const first = ((await (await req('/api/discovery/home-rails', send('PUT', { rails: order }))).json()) as any).result;
    assert.equal(first.changed, true);
    assert.deepEqual((await state()).homeRails, order);
    const again = ((await (await req('/api/discovery/home-rails', send('PUT', { rails: order }))).json()) as any).result;
    assert.equal(again.changed, false);
    assert.equal((await req('/api/discovery/home-rails', send('PUT', { rails: order.map((r) => ({ ...r, enabled: false })) }))).status, 400);
    assert.equal((await req('/api/discovery/home-rails', send('PUT', { rails: order.slice(1) }))).status, 400);
    assert.deepEqual((await audit()).map((a) => a.key), ['content:discovery:home']);
  });

  it('rank now and preview go to api-videos; history lists the changes newest first', async () => {
    const { req, send, calls } = setup(['admin']);
    assert.equal((await req('/api/discovery/run', send('POST', {}))).status, 202);
    assert.equal((await req('/api/discovery/preview?rail=top&scope=lang:ar')).status, 200);
    assert.ok(calls.includes('GET /internal/discovery/preview'));
    assert.equal((await req('/api/discovery/preview?rail=nope')).status, 400);
    await req('/api/discovery/pins', send('POST', { rail: 'featured', kind: 'video', target: 'vid-1', position: 1 }));
    await req('/api/discovery/exclusions', send('POST', { kind: 'channel', target: 'ch-1' }));
    const { entries } = ((await (await req('/api/discovery/history')).json()) as any).result;
    assert.deepEqual(entries.map((e: any) => e.action), ['discovery.exclude', 'discovery.pin']);
    assert.equal(entries[1].title, 'Tafsir of Al-Fatiha');
  });
});

describe('discovery helpers', () => {
  it('parseTarget reads ids, links and handles', () => {
    assert.deepEqual(parseTarget('video', 'abc_123'), { id: 'abc_123' });
    assert.deepEqual(parseTarget('video', 'https://alummahnow.net/en/video/abc?t=3'), { id: 'abc' });
    assert.deepEqual(parseTarget('channel', 'https://alummahnow.net/ar/channel/ch-9'), { id: 'ch-9' });
    assert.deepEqual(parseTarget('channel', '@Someone'), { handle: 'someone' });
    assert.equal(parseTarget('video', '@someone'), null);
    assert.equal(parseTarget('video', 'not an id!'), null);
  });

  it('homeRailsView keeps the stored order and adds rails it does not know yet', () => {
    assert.deepEqual(homeRailsView([{ rail: 'popular', enabled: 0 }, { rail: 'gone', enabled: 1 }]).map((r) => `${r.rail}:${r.enabled}`), [
      'popular:false',
      'featured:true',
      'trending:true',
      'new:true',
      'categories:true',
    ]);
  });
});

describe('/api/discovery/featured (AUN-FEED-RANKING phase 1)', () => {
  it('moderators see the featured state and cannot change it', async () => {
    const { req, send, state } = setup(['moderator']);
    const s = await state();
    assert.deepEqual(s.featured.modes, { home: 'automatic', explore: 'automatic' });
    // F8: the old hard-coded hero exclusion is on the never list
    assert.deepEqual(s.featured.never.map((n: any) => n.videoId), ['e42e5deb-c86a-40b0-b8ec-6072fc550dba']);
    for (const [path, init] of [
      ['/api/discovery/featured/pins', send('POST', { surface: 'home', video: 'vid-1' })],
      ['/api/discovery/featured/mode', send('PUT', { surface: 'home', mode: 'manual' })],
      ['/api/discovery/featured/never', send('POST', { video: 'vid-1' })],
    ] as const) {
      assert.equal((await req(path, init)).status, 403, path);
    }
  });

  it('"Make this one win": a featured pin outranks the surface\'s other pins; a slot pin becomes the newest on its slot', async () => {
    const { req, send, search, audit, calls, stored } = setup(['admin']);
    stored['vid-4'] = { id: 'vid-4', title: 'Another', isPublic: true, uploadStatus: 'ready' };
    const add = async (video: string, priority?: number) =>
      ((await (await req('/api/discovery/featured/pins', send('POST', { surface: 'explore', video, ...(priority ? { priority } : {}) }))).json()) as any).result.pin;
    search.raw.exec(`INSERT INTO search_videos (id, channel_id, payload) VALUES ('vid-4', 'ch-1', '{"title":"Another"}')`);
    const older = await add('vid-1');
    const newer = await add('vid-4');
    const win = ((await (await req(`/api/discovery/featured/pins/${older.id}/win`, send('POST', {}))).json()) as any).result.pin;
    assert.equal(win.priority, 51, 'one above the other pins');
    // At the top of the range: it takes the top and the others step down
    await req(`/api/discovery/featured/pins/${newer.id}`, send('PATCH', { priority: 100 }));
    const top = ((await (await req(`/api/discovery/featured/pins/${older.id}/win`, send('POST', {}))).json()) as any).result.pin;
    assert.equal(top.priority, 100);
    const other = search.raw.prepare('SELECT priority FROM featured_pins WHERE id = ?').get(newer.id) as any;
    assert.equal(other.priority, 99);
    assert.equal((await req('/api/discovery/featured/pins/nope/win', send('POST', {}))).status, 404);

    const slot = ((await (await req('/api/discovery/pins', send('POST', { rail: 'new', kind: 'video', target: 'vid-1', position: 1 }))).json()) as any).result.pin;
    search.raw.prepare('UPDATE discovery_pins SET updated_at = 1 WHERE id = ?').run(slot.id);
    calls.length = 0;
    const res = ((await (await req(`/api/discovery/pins/${slot.id}/win`, send('POST', {}))).json()) as any).result;
    assert.ok(Date.parse(res.pin.updatedAt) > 1000, 'saved again: the newest on its slot');
    assert.ok(calls.includes('POST /internal/discovery/rank'), 'ranks soon');
    assert.ok((await audit()).some((a: any) => a.action === 'discovery.pin-win'));
    assert.ok((await audit()).some((a: any) => a.action === 'discovery.featured-pin-win'));
  });

  it('the state carries each pin\'s status from api-videos, or null when it cannot be read', async () => {
    const { state, calls } = setup(['moderator']);
    const s = await state();
    assert.ok(calls.includes('GET /internal/discovery/pins/status'));
    assert.deepEqual(s.pinStatus.pins, []);
    const unavailable = setup(['moderator'], false);
    assert.equal((await unavailable.state()).pinStatus, null);
    assert.equal((await unavailable.req('/api/discovery/pins/status')).status, 502);
  });

  it('the first pin switches the surface to Manual (F1); edit, unpin with restore; all audited', async () => {
    const { req, send, state, audit } = setup(['admin']);
    const add = await req('/api/discovery/featured/pins', send('POST', { surface: 'home', video: 'vid-1', audience: 'guests', language: 'ar', priority: 70, note: 'Ramadan' }));
    assert.equal(add.status, 201, await add.clone().text());
    const { pin, mode } = ((await add.json()) as any).result;
    assert.equal(mode, 'manual');
    assert.equal(pin.state, 'live');
    assert.equal(pin.title, 'Tafsir of Al-Fatiha');
    assert.equal((await state()).featured.modes.home, 'manual');

    const edit = await req(`/api/discovery/featured/pins/${pin.id}`, send('PATCH', { priority: 90, endsAt: '2099-01-01T00:00:00.000Z' }));
    assert.equal(((await edit.json()) as any).result.pin.priority, 90);

    const removed = await req(`/api/discovery/featured/pins/${pin.id}`, send('DELETE'));
    assert.equal(((await removed.json()) as any).result.pin.id, pin.id);
    assert.equal((await state()).featured.pins.length, 0);
    const back = await req(`/api/discovery/featured/pins/${pin.id}/restore`, send('POST', {}));
    assert.equal(((await back.json()) as any).result.pin.id, pin.id);
    assert.equal((await state()).featured.pins.length, 1);

    assert.deepEqual(
      (await audit()).map((a: any) => [a.key, a.action]),
      [
        ['content:discovery:featured:home', 'discovery.featured-pin'],
        ['content:discovery:featured:home', 'discovery.featured-pin-edit'],
        ['content:discovery:featured:home', 'discovery.featured-unpin'],
        ['content:discovery:featured:home', 'discovery.featured-restore'],
      ],
    );
  });

  it('only a published, unflagged video can be pinned; bad fields are refused with no audit row', async () => {
    const { req, send, audit, reports } = setup(['admin']);
    await reports
      .prepare("INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, nsfw, created_at, updated_at) VALUES ('r1', 'video', 'vid-3', 'decided', 'pre', 1, '2026-12-01', '2026-12-01')")
      .run();
    const codes = async (body: unknown) => ((await (await req('/api/discovery/featured/pins', send('POST', body))).json()) as any).code;
    assert.equal(await codes({ surface: 'home', video: 'vid-2' }), 'not_published');
    assert.equal(await codes({ surface: 'home', video: 'vid-3' }), 'not_published');
    assert.equal(await codes({ surface: 'home', video: 'nope' }), 'target_not_found');
    assert.equal(await codes({ surface: 'channel', video: 'vid-1' }), 'invalid_surface');
    assert.equal(await codes({ surface: 'home', video: 'vid-1', audience: 'friends' }), 'invalid_audience');
    assert.equal(await codes({ surface: 'home', video: 'vid-1', priority: 101 }), 'invalid_priority');
    assert.equal(await codes({ surface: 'home', video: 'vid-1', startsAt: '2026-12-05T00:00:00Z', endsAt: '2026-12-04T00:00:00Z' }), 'invalid_window');
    assert.deepEqual(await audit(), []);
  });

  it('a pin whose video stopped being public shows as Unavailable', async () => {
    const { req, send, state, stored } = setup(['admin']);
    await req('/api/discovery/featured/pins', send('POST', { surface: 'explore', video: 'vid-1' }));
    (stored['vid-1'] as any).isPublic = false;
    assert.equal((await state()).featured.pins[0].state, 'unavailable');
  });

  it('an Unavailable pin keeps its video title after the index drops the video', async () => {
    const { req, send, state, stored, search } = setup(['admin']);
    await req('/api/discovery/featured/pins', send('POST', { surface: 'home', video: 'vid-1' }));
    (stored['vid-1'] as any).isPublic = false;
    (stored['vid-1'] as any).titleLocalized = { en: 'Tafsir of Al-Fatiha', ar: 'تفسير الفاتحة' };
    search.raw.exec(`DELETE FROM search_videos WHERE id = 'vid-1'`);
    const pin = (await state()).featured.pins[0];
    assert.equal(pin.state, 'unavailable');
    assert.equal(pin.title, 'Tafsir of Al-Fatiha');
    assert.equal(pin.titleLocalized.ar, 'تفسير الفاتحة');
  });

  it('mode switch, never list add/remove and preview', async () => {
    const { req, send, state, audit, calls } = setup(['admin']);
    assert.equal(((await (await req('/api/discovery/featured/mode', send('PUT', { surface: 'explore', mode: 'manual' }))).json()) as any).result.changed, true);
    assert.equal(((await (await req('/api/discovery/featured/mode', send('PUT', { surface: 'explore', mode: 'manual' }))).json()) as any).result.changed, false);
    assert.equal((await req('/api/discovery/featured/never', send('POST', { video: 'vid-1', reason: 'Seed video' }))).status, 201);
    assert.equal((await req('/api/discovery/featured/never', send('POST', { video: 'vid-1' }))).status, 409);
    assert.equal((await state()).featured.never.length, 2);
    assert.equal((await req('/api/discovery/featured/never/vid-1', send('DELETE'))).status, 200);
    assert.equal((await req('/api/discovery/featured/preview?surface=explore')).status, 200);
    assert.ok(calls.includes('GET /internal/discovery/featured/preview'));
    assert.deepEqual(
      (await audit()).map((a: any) => a.action),
      ['discovery.featured-mode', 'discovery.featured-never', 'discovery.featured-allow'],
    );
  });
});

it('undo restores the deleted slot row and ordering, and rejects a conflicting replacement', async () => {
  const { req, send, search } = setup(['admin']);
  const path = '/api/discovery/pins';
  const add = async (target: string) => ((await (await req(path, send('POST', { rail: 'new', position: 1, kind: 'video', target }))).json()) as any).result.pin;
  const older = await add('vid-1');
  const newer = await add('vid-2');
  search.raw.prepare('UPDATE discovery_pins SET updated_at = ?, note = ? WHERE id = ?').run(1, 'latest edit before removal', older.id);
  const remove = async () => ((await (await req(path + '/' + older.id, send('DELETE'))).json()) as any).result;
  const undo = (receipt: string) => req(path + '/' + older.id + '/restore', send('POST', { receipt }));
  const deletion = await remove();
  const restored = await undo(deletion.receipt);
  assert.equal(restored.status, 200);
  assert.deepEqual(((await restored.json()) as any).result.pin, deletion.pin);
  assert.equal(search.raw.prepare('SELECT id FROM discovery_pins ORDER BY updated_at DESC LIMIT 1').get()?.id, newer.id);
  const second = await remove();
  assert.equal((await undo(deletion.receipt)).status, 409);
  const replacement = await add('vid-1');
  assert.equal((await undo(second.receipt)).status, 409);
  assert.equal(search.raw.prepare('SELECT id FROM discovery_pins WHERE target_id = ?').get('vid-1')?.id, replacement.id);
  assert.equal((await req(path + '/' + replacement.id, send('DELETE'))).status, 200);
  assert.equal((await undo(second.receipt)).status, 409);
});
