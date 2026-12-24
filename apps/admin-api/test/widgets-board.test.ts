/**
 * /api/widgets/summary?<section>=…: only what is asked, each section by the rule of the page it comes from and in full,
 * over the real schemas; what every admin shares and what no two may; and nothing personal or private in any answer.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import widgetsRouter from '../src/routers/widgets.router';
import { costsDashboard } from '../src/lib/costs';
import type { WidgetsEnv } from '../src/lib/widgets';
import { BOARD_SECTIONS, FRESH_S, accessOf, askedOf, widgetBoard, type Asked } from '../src/lib/widgets-board';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-23T15:00:00Z');
const TODAY = Date.parse('2026-12-23T00:00:00Z');
const apps = join(process.cwd(), '..');

function d1(sql: string[]) {
  const raw = new DatabaseSync(':memory:');
  for (const s of sql) raw.exec(s);
  const ran: string[] = [];
  const exec = (text: string, args: unknown[]) => {
    ran.push(text);
    const stmt = raw.prepare(text);
    const p = args.map((a) => a ?? null) as never[];
    return /^\s*(SELECT|WITH)/i.test(text) ? { results: stmt.all(...p) } : (stmt.run(...p), { results: [] });
  };
  const st = (text: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => st(text, next),
    first: async () => exec(text, args).results[0] ?? null,
    all: async () => exec(text, args),
    run: async () => exec(text, args),
    now: () => exec(text, args),
  });
  return { raw, ran, db: { prepare: (text: string) => st(text), batch: async (list: { now: () => unknown }[]) => list.map((s) => s.now()) } };
}
/** Tables and indexes of a schema snapshot (one statement a line; a trigger is not needed to read) */
const snapshot = (path: string) => readFileSync(join(apps, path), 'utf8').split('\n').filter((l) => /^CREATE (TABLE|INDEX|UNIQUE INDEX) /.test(l)).sort((a, b) => Number(!a.startsWith('CREATE TABLE')) - Number(!b.startsWith('CREATE TABLE')));
const costsSql = () => {
  const dir = join(apps, 'cost-monitor', 'migrations');
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(join(dir, f), 'utf8'));
};

const VIDEOS: Record<string, unknown> = {
  '/widgets/live': { now: [{ title: 'Friday sermon', startedAt: NOW - 3_600_000, viewers: 12, peak: 20 }], live: 1, next: [], last: [] },
  '/widgets/videos': { views: 90, compared: { count: 80, previous: 60 }, daily: [], videos: [{ id: 'v1', title: 'Public one', isShort: false, views: 50, compared: { count: 40, previous: 20 } }] },
};

function setup(videos: (path: string, query: URLSearchParams) => Response | undefined = () => undefined) {
  const search = d1(snapshot('api-videos/migrations/search.schema.snapshot.sql'));
  const reports = d1(snapshot('admin-api/migrations.schema.snapshot.sql'));
  const status = d1(snapshot('status/migrations.schema.snapshot.sql'));
  const costs = d1(costsSql());
  const asked: string[] = [];
  const env = {
    SEARCH_DB: search.db, REPORTS_DB: reports.db, STATUS_DB: status.db, COSTS_DB: costs.db, INTERNAL_API_KEY: 'k', ENVIRONMENT: 'production',
    VIDEOS: {
      fetch: async (input: Request | string) => {
        const url = new URL(String(input));
        const path = url.pathname.replace('/internal/admin', '');
        asked.push(path + url.search);
        const range = { daily: [{ day: url.searchParams.get('to'), count: 5 }], sources: [{ key: 'direct', count: 5 }], landing: [], devices: [{ key: 'phone', count: 5 }] };
        return videos(path, url.searchParams) ?? Response.json({ success: true, result: path === '/widgets/visits' ? range : VIDEOS[path] });
      },
    },
  } as unknown as WidgetsEnv;
  return { env, search, reports, status, costs, asked };
}
type Setup = ReturnType<typeof setup>;

function memoryCache() {
  const kept = new Map<string, Response>();
  return {
    kept,
    forget: (part: string) => { for (const key of kept.keys()) if (decodeURIComponent(key).includes(part)) kept.delete(key); },
    match: async (key: Request) => kept.get(key.url)?.clone(),
    put: async (key: Request, value: Response) => void kept.set(key.url, value),
  };
}
type Memory = ReturnType<typeof memoryCache>;

const board = async (s: Setup, asked: Asked, { roles = ['Super Admin'], cache, now = NOW, actorId = 'usr_admin' }: { roles?: string[]; cache?: Memory; now?: number; actorId?: string } = {}) =>
  (await widgetBoard(s.env, { actorId, roles, asked, now, cache: cache as never })) as Record<string, any>;

const own = (s: Setup, kind: string, id: string, over: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { kind, id, created_at: TODAY, ...over };
  s.search.raw.prepare(`INSERT INTO content_ownership (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
};
const insert = (db: DatabaseSync, table: string, row: Record<string, unknown>) =>
  db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
const everything = Object.fromEntries(BOARD_SECTIONS.map((s) => [s, 30])) as Asked;

describe('what is asked', () => {
  it('names the sections, with their days', () => {
    assert.equal(askedOf({}), null);
    assert.equal(askedOf({ other: '1' }), null);
    assert.deepEqual(askedOf({ users: '7', live: '1', costs: '' }), { users: 7, live: 30, costs: 30 });
    assert.equal(askedOf({ users: '31' }), 'users must be one of 7, 30, 90 days');
  });

  it('answers only those, and says when one is wrong', async () => {
    const s = setup();
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: 'usr_admin', roles: ['Admin'], payload: {} } as never); await next(); });
    app.route('/api/widgets', widgetsRouter);
    const res = await app.request('/api/widgets/summary?users=7&live=1', undefined, s.env as never);
    const { result } = (await res.json()) as { result: Record<string, any> };
    assert.deepEqual(Object.keys(result), ['users', 'live']);
    assert.equal(result.users.days, 7);
    assert.equal(result.users.daily.length, 7);
    assert.equal(result.live.days, undefined);
    assert.deepEqual(s.asked, ['/widgets/live']);
    assert.equal((await app.request('/api/widgets/summary?users=8', undefined, s.env as never)).status, 400);
  });
});

describe('who sees what', () => {
  const states = async (roles: string[]) => Object.fromEntries(Object.entries(await board(setup(), everything, { roles })).map(([k, v]) => [k, v.state]));

  it('admins every section; moderators the ones of their pages; anyone else none', async () => {
    assert.ok(Object.values(await states(['Admin'])).every((s) => s === 'ok'), JSON.stringify(await states(['Admin'])));
    const moderator = await states(['Moderator']);
    assert.deepEqual(Object.keys(moderator).filter((k) => moderator[k] === 'ok').sort(), ['attention', 'content', 'live', 'users', 'videos', 'visits']);
    assert.ok(Object.values(await states(['content_reviewer'])).every((s) => s === 'forbidden'));
  });

  it('each row of Needs attention has its own rule', async () => {
    const kinds = async (roles: string[]) => (await board(setup(), { attention: 30 }, { roles })).attention.rows.map((r: { kind: string }) => r.kind);
    assert.deepEqual(await kinds(['Admin']), ['errors', 'jobs', 'reports', 'reviews', 'kids', 'signals', 'appeals', 'contact', 'tiers', 'categories', 'approvals']);
    assert.deepEqual(await kinds(['Moderator']), ['reports', 'reviews', 'kids', 'signals', 'appeals'], 'only admins decide on tiers and categories');
  });

  it('one admin’s kept answer is never one another may not see', async () => {
    const s = setup();
    const cache = memoryCache();
    await board(s, everything, { cache });
    insert(s.costs.raw, 'ops_daily', { day: '2026-12-22', resource_id: 'r2:a', kind: 'r2', env: 'production', name: 'a', stored_bytes: 5, objects: 1, updated_at: 'x' });
    const moderator = await board(s, everything, { cache, roles: ['Moderator'] });
    assert.deepEqual(moderator.costs, { state: 'forbidden' });
    assert.deepEqual(moderator.jobs, { state: 'forbidden' });
    assert.equal(moderator.content.storage, null);
    assert.equal(moderator.attention.rows.length, 5);
    assert.notEqual((await board(s, { content: 30 }, { cache: memoryCache() })).content.storage, null);
  });

  it('approvals are the person’s own', async () => {
    const s = setup();
    const cache = memoryCache();
    for (const [i, domain] of ['people', 'money'].entries()) {
      const columns = (s.search.raw.prepare('PRAGMA table_info(workflow_requests)').all() as { name: string; notnull: number; dflt_value: unknown }[]).filter((c) => c.notnull && c.dflt_value === null || c.name === 'id');
      insert(s.search.raw, 'workflow_requests', { ...Object.fromEntries(columns.map((c) => [c.name, '0'])), id: `r${i}`, domain, status: 'pending' });
    }
    const inbox = (s.search.raw.prepare('PRAGMA table_info(workflow_inbox)').all() as { name: string }[]).map((c) => c.name);
    for (const id of ['r0', 'r1']) insert(s.search.raw, 'workflow_inbox', { ...Object.fromEntries(inbox.map((c) => [c, '0'])), request_id: id, user_id: 'usr_a', created_at: '2026-12-20T00:00:00.000Z' });
    const row = async (actorId: string) => (await board(s, { attention: 30 }, { cache, actorId, roles: ['Admin'] })).attention.rows.at(-1);
    assert.deepEqual(await row('usr_a'), { kind: 'approvals', count: 1, oldest: '2026-12-20T00:00:00.000Z' });
    assert.deepEqual(await row('usr_b'), { kind: 'approvals', count: 0, oldest: null });
  });
});

describe('needs attention', () => {
  it('counts each queue as its page does, with the oldest and the late ones', async () => {
    const s = setup();
    const r = s.reports.raw;
    const report = (id: string, status: string, day: string, entity = id) => insert(r, 'reports', { id, entity_type: 'video', entity_id: entity, reporter_id: 'usr_x', reason: 'spam', status, created_at: day });
    report('a', 'pending', '2026-12-20T10:00:00Z');
    report('b', 'reviewing', '2026-12-21T10:00:00Z');
    report('c', 'resolved', '2026-12-01T10:00:00Z');
    report('cased', 'pending', '2026-12-02T10:00:00Z', 'v-case');
    insert(r, 'csam_cases', { id: 'k', matched_url: 'x', url_key: 'x', source: 'paste', status: 'contained', detected_at: 'x', created_by: 'x', created_at: 'x', updated_at: 'x', item_type: 'video', item_id: 'v-case' });
    const review = (id: string, status: string, due: string) => insert(r, 'content_reviews', { id, subject_type: 'video', subject_id: id, status, mode: 'm', created_at: '2026-12-22T00:00:00Z', updated_at: 'x', sla_due_at: due });
    review('late', 'in_review', '2026-12-23T14:00:00.000Z');
    review('fine', 'appealed', '2026-12-24T14:00:00.000Z');
    review('done', 'approved', '2026-12-01T14:00:00.000Z');
    for (const [scope, state, n] of [['admin', 'failed', 3], ['admin', 'dlq', 1], ['admin', 'running', 9], ['super', 'failed', 5]] as const) insert(r, 'job_gauge', { scope, pipeline: 'media', state, n });
    const rows = async (roles: string[]) => Object.fromEntries((await board(s, { attention: 30 }, { roles })).attention.rows.map((x: { kind: string }) => [x.kind, x]));
    const admin = await rows(['Admin']);
    assert.deepEqual(admin.reports, { kind: 'reports', count: 2, oldest: '2026-12-20T10:00:00Z' });
    assert.deepEqual(admin.reviews, { kind: 'reviews', count: 2, oldest: '2026-12-22T00:00:00Z', overdue: 1 });
    assert.equal(admin.jobs.count, 4);
    const owner = await rows(['Super Admin']);
    assert.equal(owner.reports.count, 3);
    assert.equal(owner.jobs.count, 9);
  });

  it('kids checks, category suggestions and appeals: what their pages list, without what is under a takedown', async () => {
    const s = setup();
    const at = (day: number) => Date.parse('2026-12-01T10:00:00Z') + (day - 1) * DAY;
    const under = (id: string) => insert(s.reports.raw, 'csam_cases', { id, matched_url: id, url_key: id, source: 'paste', status: 'closed', detected_at: 'x', created_by: 'x', created_at: 'x', updated_at: 'x', item_type: 'video', item_id: 'v-case' });
    under('k');
    const kids = (video_id: string, updated: number, over: Record<string, unknown> = {}) => insert(s.search.raw, 'kids_checks', { video_id, needs_decision: 1, state: 'needs_person', created_at: 1, updated_at: updated, ...over });
    kids('v1', at(21));
    kids('v2', at(20));
    kids('v-case', at(2));
    kids('v-off', at(3), { active: 0 });
    kids('v-done', at(3), { needs_decision: 0 });
    const category = (subject_id: string, updated: number, over: Record<string, unknown> = {}) => insert(s.search.raw, 'category_suggestions', { subject_id, subject_type: 'video', reason: 'upload', status: 'done', applied: 1, outcome: 'pending', created_at: updated, updated_at: updated, ...over });
    category('v1', at(19));
    category('v-case', at(2));
    category('v-seen', at(3), { outcome: 'accepted' });
    category('v-none', at(3), { applied: 0 });
    const signal = (id: string, parent_id: string) => insert(s.reports.raw, 'moderation_signals', { id, subject_type: 'comment', subject_id: `c-${id}`, parent_id, surface: 'video_comment', decision: 'hide', created_at: 'x' });
    const appeal = (id: string, day: number, over: Record<string, unknown> = {}) => insert(s.reports.raw, 'moderation_appeals', { id, signal_id: id, subject_type: 'comment', subject_id: `c-${id}`, user_id: 'usr_x', created_at: `2026-12-${day}T10:00:00.000Z`, ...over });
    signal('a', 'v1');
    signal('b', 'v-case');
    appeal('a', 18);
    appeal('b', 11);
    appeal('c', 12, { status: 'upheld' });
    // Its check is gone, so what the comment was on is not known: only for super admins
    appeal('d', 13);
    const rows = async (roles: string[], cache?: Memory) => Object.fromEntries((await board(s, { attention: 30 }, { roles, ...(cache ? { cache } : {}) })).attention.rows.map((x: { kind: string }) => [x.kind, x]));
    const cache = memoryCache();
    const owner = await rows(['Super Admin'], cache);
    assert.deepEqual([owner.kids.count, owner.categories.count, owner.appeals.count], [3, 2, 3]);
    const admin = await rows(['Admin'], cache);
    assert.deepEqual(admin.kids, { kind: 'kids', count: 2, oldest: '2026-12-20T10:00:00.000Z' });
    assert.deepEqual(admin.categories, { kind: 'categories', count: 1, oldest: '2026-12-19T10:00:00.000Z' });
    assert.deepEqual(admin.appeals, { kind: 'appeals', count: 1, oldest: '2026-12-18T10:00:00.000Z' });
  });

  it('the new queues read an index, not a whole table', async () => {
    const s = setup();
    insert(s.reports.raw, 'csam_cases', { id: 'k', matched_url: 'x', url_key: 'x', source: 'paste', status: 'closed', detected_at: 'x', created_by: 'x', created_at: 'x', updated_at: 'x', item_type: 'video', item_id: 'v' });
    await board(s, { attention: 30 }, { roles: ['Admin'] });
    for (const [db, table] of [[s.search, 'kids_checks'], [s.search, 'category_suggestions'], [s.reports, 'moderation_appeals']] as const) {
      const sql = db.ran.find((q) => q.includes(`FROM ${table}`))!;
      const plan = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(Array((sql.match(/\?/g) ?? []).length).fill('[]') as never[])) as { detail: string }[]).map((r) => r.detail);
      assert.ok(plan.some((d) => /USING (COVERING )?INDEX idx_(kids_checks_decide|catsug_review|modappeal_status)/.test(d)), `${table}: ${plan.join(' | ')}`);
    }
  });

  it('a queue that ran away is a small read, and says there is more', async () => {
    const s = setup();
    s.reports.raw.exec("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason, status, created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500) SELECT 'r' || i, 'video', 'v' || i, 'u', 'spam', 'pending', '2026-12-20' FROM n");
    const row = (await board(s, { attention: 30 })).attention.rows.find((x: { kind: string }) => x.kind === 'reports');
    assert.equal(row.count, 1000);
    assert.equal(row.more, true);
  });
});

describe('users, visits and playback', () => {
  it('users: the days asked for, full days against full days, and the creators', async () => {
    const s = setup();
    own(s, 'profile', 'a');
    own(s, 'profile', 'b', { created_at: TODAY - 8 * DAY });
    own(s, 'profile', 'c', { created_at: TODAY - 40 * DAY });
    own(s, 'profile', 'gone', { is_deleted: 1 });
    s.search.raw.exec("INSERT OR REPLACE INTO index_counters (name, value) VALUES ('creators:all', 4), ('creators:needs_tier', 1)");
    const { users } = await board(s, { users: 7 });
    assert.equal(users.total, 3);
    assert.deepEqual([users.daily.length, users.daily.at(-1), users.compared], [7, { day: '2026-12-23', count: 1 }, { count: 0, previous: 1 }], 'today is not over, so it is in neither side');
    assert.deepEqual(users.week, { count: 0, previous: 1 });
    assert.deepEqual(users.month, { count: 1, previous: 1 });
    assert.deepEqual(users.creators, { total: 4, needsTier: 1 });
    assert.equal(users.keepS, FRESH_S);
  });

  it('a new account shows within the minute, without counting them all again', async () => {
    const s = setup();
    const cache = memoryCache();
    own(s, 'profile', 'a');
    assert.equal((await board(s, { users: 30 }, { cache })).users.total, 1);
    own(s, 'profile', 'b');
    cache.forget('board:users');
    s.search.ran.length = 0;
    const { users } = await board(s, { users: 30 }, { cache, now: NOW + 60_000 });
    assert.deepEqual([users.total, users.daily.at(-1).count], [2, 2]);
    assert.ok(s.search.ran.every((q) => q.includes('index_counters') || q.includes('created_at >= ?')), 'only what is new was read');
  });

  it('visits: the days that are over once an hour, today every time, both in the parts', async () => {
    const s = setup();
    const cache = memoryCache();
    const { visits } = await board(s, { visits: 7 }, { cache });
    assert.deepEqual(s.asked.map((a) => a.split('?')[1]).sort(), ['from=2026-12-09&to=2026-12-22&split=2026-12-17', 'from=2026-12-23&to=2026-12-23&split=2026-12-17']);
    assert.deepEqual([visits.total, visits.compared, visits.sources, visits.devices], [10, { count: 5, previous: 0 }, [{ key: 'direct', count: 10 }], [{ key: 'phone', count: 10 }]]);
    cache.forget('board:');
    await board(s, { visits: 7 }, { cache });
    assert.equal(s.asked.length, 3);
    cache.forget('board:');
    await board(s, { visits: 7 }, { cache, now: NOW + DAY });
    assert.equal(s.asked.length, 5, 'a new day reads the days that are over again');
  });

  it('playback: plays, watch time, start, buffering, errors and the failures of viewers', async () => {
    const s = setup();
    const qoe = (day: string, device: string, started: number, over: Record<string, number> = {}) => insert(s.search.raw, 'playback_qoe_daily', { day, provider: 'bunny', device, country: 'EG', sessions: started + 1, started, startup_ms_sum: started * 800, watch_ms: started * 60_000, rebuffer_ms: started * 600, errors: 1, ...over });
    qoe('2026-12-23', 'phone', 10);
    qoe('2026-12-23', 'desktop', 10, { startup_ms_sum: 24_000 });
    qoe('2026-12-16', 'phone', 7);
    qoe('2026-12-09', 'phone', 5);
    qoe('2026-12-08', 'phone', 90);
    const fail = (client: string, n: number) => insert(s.search.raw, 'playback_failure_daily', { video_id: 'v', day: '2026-12-23', client, status: 404, n, last_at: 1 });
    fail('viewer', 2);
    fail('bot', 50);
    const { playback } = await board(s, { playback: 7 });
    assert.deepEqual(playback.now, { plays: 20, watchMs: 1_200_000, startMs: 1600, buffering: 0.01, errors: 2, failures: 2 });
    assert.deepEqual([playback.full.plays, playback.previous.plays], [7, 5]);
    assert.deepEqual(playback.daily.at(-1), { day: '2026-12-23', plays: 20, watchMs: 1_200_000, startMs: 1600, errors: 2, failures: 2 });
    assert.deepEqual(playback.daily[0], { day: '2026-12-17', plays: 0, watchMs: 0, startMs: null, errors: 0, failures: 0 });
  });
});

describe('content, health, jobs and the newsletter', () => {
  it('content: what is public, uploads by day, and storage for whoever may see it', async () => {
    const s = setup();
    own(s, 'video', 'v1');
    own(s, 'video', 's1', { is_short: 1 });
    own(s, 'video', 'hidden', { is_hidden: 1, created_at: TODAY - 7 * DAY });
    own(s, 'video', 'scheduled', { schedule_status: 'scheduled' });
    own(s, 'video', 'private', { is_public: 0, created_at: TODAY - 8 * DAY });
    own(s, 'video', 'stream', { is_live: 1 });
    own(s, 'channel', 'c1');
    for (const [day, bytes] of [['2026-12-22', 100], ['2026-12-23', 0]] as const) for (const r of ['a', 'b']) insert(s.costs.raw, 'ops_daily', { day, resource_id: `r2:${r}`, kind: 'r2', env: 'production', name: r, stored_bytes: bytes, objects: 2, updated_at: 'x' });
    const { content } = await board(s, { content: 7 }, { roles: ['Admin'] });
    assert.deepEqual([content.videos, content.shorts, content.channels, content.compared], [1, 1, 1, { count: 1, previous: 1 }]);
    assert.deepEqual(content.daily.at(-1), { day: '2026-12-23', videos: 2, shorts: 1 });
    assert.deepEqual(content.storage, { bytes: 200, objects: 4, day: '2026-12-22', daily: [{ day: '2026-12-22', bytes: 200 }] });
  });

  it('health: every part, the open posts, and the share of ninety days by the Status page’s rule', async () => {
    const s = setup();
    const state = (component: string, st: string) => insert(s.status.raw, 'component_state', { component, state: st, raw: st, since: '2026-12-01T00:00:00Z', checked_at: '2026-12-23T14:59:00Z', latency_ms: 120, detail: 'internal detail' });
    state('videos', 'degraded');
    state('www', 'operational');
    insert(s.status.raw, 'daily', { component: 'videos', day: '2026-12-22', operational: 8, partial: 0, major: 2 });
    insert(s.status.raw, 'daily', { component: 'www', day: '2026-12-22', operational: 10 });
    const post = (id: string, over: Record<string, unknown>) => insert(s.status.raw, 'incidents', { id, kind: 'incident', title_en: id, title_ar: 'ع', status: 'investigating', impact: 'partial', starts_at: '2026-12-23T10:00:00.000Z', created_at: 'x', created_by: 'usr_x', updated_at: 'x', updated_by: 'usr_x', ...over });
    post('open', {});
    post('closed', { resolved_at: 'x' });
    post('later', { starts_at: '2026-12-30T10:00:00.000Z' });
    const { health } = await board(s, { health: 30 });
    assert.deepEqual(health.components.map((x: any) => [x.id, x.state, x.uptime]), [['www', 'operational', 1], ['videos', 'degraded', 0.8]]);
    assert.deepEqual(health.incidents.map((i: any) => i.en), ['open']);
    assert.equal(health.uptime, 0.9);
    assert.equal(health.daily.length, 90);
    assert.deepEqual(health.daily.slice(-2), [{ day: '2026-12-22', uptime: 0.9 }, { day: '2026-12-23', uptime: null }]);
    assert.equal(health.asOf, '2026-12-23T14:59:00.000Z');
    assert.doesNotMatch(JSON.stringify(health), /internal detail|usr_x/);
  });

  it('jobs: the pipelines with work, the day, and how far the running ones are', async () => {
    const s = setup();
    const r = s.reports.raw;
    insert(r, 'job_gauge', { scope: 'admin', pipeline: 'media', state: 'running', n: 2 });
    insert(r, 'job_gauge', { scope: 'admin', pipeline: 'imports', state: 'queued', n: 7 });
    insert(r, 'job_gauge', { scope: 'super', pipeline: 'review', state: 'dlq', n: 1 });
    insert(r, 'job_hour', { scope: 'admin', hour: Math.floor(NOW / 3_600_000), pipeline: 'media', done: 5, failed: 1 });
    insert(r, 'job_head', { id: 'j1', scope: 'admin', src: 's', pipeline: 'media', kind: 'transcode', item_id: 'private-video', state: 'running', generation: 1, attempt: 1, attempt_seq: 1, revision: 1, progress: 43, created_ms: 1, updated_ms: 1, started_ms: 5, ord_at: 1, ord_seq: 1, last_eid: 'x' });
    const { jobs } = await board(s, { jobs: 30 }, { roles: ['Admin'] });
    assert.deepEqual([jobs.running, jobs.queued, jobs.failed, jobs.succeeded, jobs.failedRuns], [2, 7, 0, 5, 1]);
    assert.deepEqual(jobs.pipelines.map((p: any) => p.id), ['imports', 'media']);
    assert.deepEqual(jobs.active, [{ pipeline: 'media', progress: 43, startedAt: 5 }]);
    assert.doesNotMatch(JSON.stringify(jobs), /private-video/);
    assert.equal((await board(s, { jobs: 30 })).jobs.failed, 1);
  });

  it('newsletter: confirmed subscribers by language and day', async () => {
    const s = setup();
    const add = (id: string, locale: string, status: string, over: Record<string, unknown> = {}) => insert(s.reports.raw, 'newsletter_subscribers', { id, email: `${id}@example.com`, locale, status, unsubscribe_token: id, created_at: 'x', updated_at: 'x', confirmed_at: '2026-01-01T00:00:00Z', ...over });
    add('a', 'en', 'confirmed');
    add('b', 'ar', 'confirmed', { confirmed_at: '2026-12-23T01:00:00Z' });
    add('c', 'ar', 'confirmed', { confirmed_at: '2026-12-12T01:00:00Z' });
    add('d', 'ar', 'pending', { confirmed_at: null });
    add('e', 'en', 'unsubscribed', { unsubscribed_at: '2026-12-20T00:00:00Z' });
    const { newsletter } = await board(s, { newsletter: 7 });
    assert.deepEqual([newsletter.total, newsletter.languages, newsletter.compared, newsletter.left], [3, { en: 1, ar: 2 }, { count: 0, previous: 1 }, 1]);
    assert.deepEqual(newsletter.daily.at(-1), { day: '2026-12-23', count: 1 });
    assert.doesNotMatch(JSON.stringify(newsletter), /@/);
  });
});

describe('costs and Cloudflare', () => {
  it('are the Costs page, from one read of it', async () => {
    const s = setup();
    const d = await costsDashboard(s.env as never, new Date(NOW));
    s.costs.ran.length = 0;
    await costsDashboard(s.env as never, new Date(NOW));
    const once = s.costs.ran.length;
    s.costs.ran.length = 0;
    const { costs, cloud } = await board(s, { costs: 30, cloud: 30 });
    assert.equal(s.costs.ran.length, once, 'both widgets, one read');
    assert.equal(costs.mtd, d.budget.mtd);
    assert.ok(costs.vendorDays.every((v: any) => v.days.length === costs.daily.length));
    assert.ok(cloud.meters.length > 0);
    assert.ok(cloud.meters.every((m: any) => m.included > 0 && m.used >= 0));
    assert.equal(costs.keepS, 600);
  });
});

describe('the cache and failures', () => {
  it('every admin shares the kept answers', async () => {
    const s = setup();
    const cache = memoryCache();
    const first = await board(s, everything, { cache, roles: ['Admin'] });
    for (const db of [s.search, s.reports, s.status, s.costs]) db.ran.length = 0;
    s.asked.length = 0;
    const second = await board(s, everything, { cache, roles: ['Admin'], actorId: 'usr_other', now: NOW + 30_000 });
    assert.deepEqual(second, first);
    assert.deepEqual([s.asked, s.reports.ran, s.status.ran, s.costs.ran], [[], [], [], []]);
    assert.equal(s.search.ran.length, 1, 'only the person’s own approvals');
    assert.ok([...cache.kept.keys()].every((k) => !k.includes('usr_')));
  });

  it('one section failing leaves the others and is not kept; an older api-videos is not ready yet', async () => {
    const answers: Record<string, Response> = { '/widgets/live': Response.json({ success: false, error: 'secret' }, { status: 500 }), '/widgets/videos': new Response('404 Not Found', { status: 404 }) };
    const s = setup((path) => answers[path]);
    const cache = memoryCache();
    const out = await board(s, { live: 30, videos: 30, users: 30 }, { cache });
    assert.deepEqual(out.live, { state: 'unavailable', code: 'failed' });
    assert.deepEqual(out.videos, { state: 'unavailable', code: 'not_ready' });
    assert.equal(out.users.state, 'ok');
    delete answers['/widgets/live'];
    assert.equal((await board(s, { live: 30 }, { cache })).live.state, 'ok');
  });

  it('says when a database is not there', async () => {
    const s = setup();
    const env = { ...s.env, STATUS_DB: undefined, COSTS_DB: undefined };
    const out = await board({ ...s, env } as Setup, { health: 30, costs: 30 });
    assert.deepEqual([out.health, out.costs], [{ state: 'unavailable', code: 'not_configured' }, { state: 'unavailable', code: 'not_configured' }]);
  });

  it('access is worked out from the roles alone', () => {
    assert.equal(accessOf(undefined).attention.reports, false);
    assert.equal(accessOf(['Super Admin']).superAdmin, true);
    assert.equal(accessOf(['Admin']).superAdmin, false);
  });
});
