/**
 * /api/widgets/summary: each section by the rule of the page it comes from, the Costs page's own figures, the Users page's
 * accounts, one section failing alone, the short cache, and nothing personal in the answer.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import widgetsRouter from '../src/routers/widgets.router';
import { costsDashboard } from '../src/lib/costs';
import { costsOf, widgetSummary, WIDGET_CACHE_S, WIDGET_DAYS, type WidgetsEnv } from '../src/lib/widgets';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-23T15:00:00Z');
const all = { users: true, costs: true, visits: true };

function d1(sql: string[]): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  for (const s of sql) raw.exec(s);
  const exec = (text: string, args: unknown[]) => {
    const stmt = raw.prepare(text);
    const p = args.map((a) => a ?? null) as never[];
    return /^\s*(SELECT|WITH)/i.test(text) ? { results: stmt.all(...p) } : (stmt.run(...p), { results: [] });
  };
  const st = (text: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => st(text, next),
    first: async () => exec(text, args).results[0] ?? null,
    all: async () => exec(text, args),
    run: async () => exec(text, args),
  });
  return { raw, db: { prepare: (text: string) => st(text) } as unknown as D1Database };
}

/** The two tables of the search database the users section reads, as api-videos' migrations leave them. */
function searchDb() {
  const snapshot = readFileSync(join(process.cwd(), '..', 'api-videos', 'migrations', 'search.schema.snapshot.sql'), 'utf8');
  return d1(['content_ownership', 'admin_deletions'].map((t) => snapshot.split('\n').find((l) => l.startsWith(`CREATE TABLE ${t} `))!));
}

function costsDb() {
  const dir = join(process.cwd(), '..', 'cost-monitor', 'migrations');
  return d1(readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(join(dir, f), 'utf8')));
}

const profile = (raw: DatabaseSync, id: string, createdAt: number | null, extra: { deleted?: boolean; kind?: string } = {}) =>
  raw.prepare('INSERT INTO content_ownership (kind, id, email, admin_title, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?)').run(extra.kind ?? 'profile', id, `${id}@example.com`, `Name ${id}`, createdAt, extra.deleted ? 1 : 0);

const VISITS = {
  days: 30, from: '2026-11-24', to: '2026-12-23', visits: 9,
  daily: [{ day: '2026-12-22', visits: 4 }, { day: '2026-12-23', visits: 5 }],
  sources: [{ source: 'search:google', visits: 6 }, { source: 'direct', visits: 3 }],
  referrers: [{ host: 'someone.example', visits: 1 }], landing: [], countries: [{ country: 'EG', visits: 2 }],
};

function setup(over: Partial<WidgetsEnv> = {}, visits: () => Response = () => Response.json({ success: true, result: VISITS })) {
  const search = searchDb();
  const asked: string[] = [];
  const env = {
    SEARCH_DB: search.db, COSTS_DB: costsDb().db, INTERNAL_API_KEY: 'k', ENVIRONMENT: 'qa',
    VIDEOS: { fetch: async (input: Request | string) => { asked.push(String(input)); return visits(); } },
    ...over,
  } as unknown as WidgetsEnv;
  return { env, search: search.raw, asked };
}

function memoryCache() {
  const kept = new Map<string, Response>();
  return {
    kept,
    match: async (key: Request) => kept.get(key.url)?.clone(),
    put: async (key: Request, value: Response) => void kept.set(key.url, value),
  } as unknown as Pick<Cache, 'match' | 'put'> & { kept: Map<string, Response> };
}

const ask = (env: WidgetsEnv, roles: string[] | null) => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (roles) c.set('auth' as never, { userId: 'usr_admin', roles, payload: {} } as never);
    await next();
  });
  app.route('/api/widgets', widgetsRouter);
  return app.request('/api/widgets/summary', undefined, env as never);
};
type Body = { success: boolean; result: Record<'users' | 'costs' | 'visits', { state: string; code?: string }> };

afterEach(() => { delete (globalThis as { caches?: unknown }).caches; });

describe('who sees which section', () => {
  it('admins every one; moderators users and visits; anyone else none', async () => {
    const states = async (roles: string[] | null) => {
      const res = await ask(setup().env, roles);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
      const { result } = (await res.json()) as Body;
      return [result.users.state, result.costs.state, result.visits.state];
    };
    assert.deepEqual(await states(['Admin']), ['ok', 'ok', 'ok']);
    assert.deepEqual(await states(['Super Admin']), ['ok', 'ok', 'ok']);
    assert.deepEqual(await states(['Moderator']), ['ok', 'forbidden', 'ok']);
    assert.deepEqual(await states(['content_reviewer']), ['forbidden', 'forbidden', 'forbidden']);
    assert.deepEqual(await states(null), ['forbidden', 'forbidden', 'forbidden']);
  });

  it('reads nothing for a section the admin may not see', async () => {
    const { env, asked } = setup({ SEARCH_DB: { prepare: () => assert.fail('read') } as never, COSTS_DB: { prepare: () => assert.fail('read') } as never });
    await widgetSummary(env, { actorId: 'x', may: { users: false, costs: false, visits: false }, now: NOW });
    assert.deepEqual(asked, []);
  });

  it('a kept answer is not given to an admin who may not see it', async () => {
    const { env } = setup();
    const cache = memoryCache();
    await widgetSummary(env, { actorId: 'x', may: all, now: NOW, cache });
    const out = await widgetSummary(env, { actorId: 'y', may: { ...all, costs: false }, now: NOW, cache });
    assert.deepEqual(out.costs, { state: 'forbidden' });
  });
});

describe('users', () => {
  it('counts the accounts of the Users page and the new ones per UTC day', async () => {
    const { env, search } = setup();
    const today = Date.parse('2026-12-23T00:00:00Z');
    profile(search, 'a', today);
    profile(search, 'b', today - 1);
    profile(search, 'c', today - 1 - DAY / 2);
    profile(search, 'first', today - (WIDGET_DAYS - 1) * DAY);
    profile(search, 'older', today - (WIDGET_DAYS - 1) * DAY - 1);
    profile(search, 'undated', null);
    profile(search, 'deleted', today, { deleted: true });
    profile(search, 'channel', today, { kind: 'channel' });
    profile(search, 'recently-deleted', today);
    profile(search, 'purged-then-back', today);
    const drop = search.prepare("INSERT INTO admin_deletions (kind, target_id, deleted_at, deleted_by, purged_at) VALUES ('user', ?, '2026-12-23', 'x', ?)");
    drop.run('recently-deleted', null);
    drop.run('purged-then-back', '2026-12-23');

    const { users } = await widgetSummary(env, { actorId: 'x', may: all, now: NOW });
    assert.equal(users.state, 'ok');
    assert.ok(users.state === 'ok');
    assert.equal(users.total, 7);
    assert.equal(users.daily.length, WIDGET_DAYS);
    assert.deepEqual(users.daily[0], { day: '2026-11-24', count: 1 });
    assert.deepEqual(users.daily.slice(-2), [{ day: '2026-12-22', count: 2 }, { day: '2026-12-23', count: 2 }]);
    assert.equal(users.asOf, '2026-12-23T15:00:00.000Z');
  });
});

describe('costs', () => {
  const line = (id: string, vendor: string, mtd: number, provenance: string, days: [string, number, string][]) =>
    ({ id, vendor, mtd, today: 0, projected: mtd * 2, provenance, todayProvenance: provenance, days: days.map(([day, usd, p]) => ({ day, usd, provenance: p, complete: day !== '2026-12-02' })), meters: [], access: [], source: 's' });
  const dashboard = (budgetUsd: number | null) => ({
    budget: { capUsd: 100, month: '2026-12', mtd: 6.5, projected: 90 },
    settings: { budgetUsd },
    ledger: { lines: [
      line('workers', 'cloudflare', 3, 'measured', [['2026-12-01', 2, 'final'], ['2026-12-02', 1, 'measured']]),
      line('d1', 'cloudflare', 1, 'final', [['2026-12-01', 1, 'final']]),
      line('bunny', 'bunny', 2.5, 'estimate', [['2026-12-01', 2.5, 'estimate']]),
      line('resend', 'resend', 0, 'final', []),
    ] },
  }) as never;

  it('is the Costs page: month, forecast, budget, days, vendors, the weakest label', () => {
    assert.deepEqual(costsOf(dashboard(500)), {
      month: '2026-12', mtd: 6.5, projected: 90, budget: 500, provenance: 'estimate',
      daily: [{ day: '2026-12-01', usd: 5.5, provenance: 'estimate', complete: true }, { day: '2026-12-02', usd: 1, provenance: 'measured', complete: false }],
      vendors: [{ vendor: 'cloudflare', mtd: 4, provenance: 'measured' }, { vendor: 'bunny', mtd: 2.5, provenance: 'estimate' }],
    });
    assert.equal(costsOf(dashboard(null)).budget, 100);
  });

  it('agrees with the dashboard over a real costs database', async () => {
    const { env } = setup();
    const d = await costsDashboard(env as never, new Date(NOW));
    const { costs } = await widgetSummary(env, { actorId: 'x', may: all, now: NOW });
    assert.ok(costs.state === 'ok');
    assert.equal(costs.mtd, d.budget.mtd);
    assert.equal(costs.projected, d.forecast.trailing);
    assert.equal(costs.daily.length, 23);
    assert.equal(costs.month, '2026-12');
  });
});

describe('visits, failures and the cache', () => {
  it('takes 30 days from api-videos and leaves out hosts and countries', async () => {
    const { env, asked } = setup();
    const { visits } = await widgetSummary(env, { actorId: 'x', may: all, now: NOW });
    assert.match(asked[0]!, /\/internal\/admin\/analytics\/visits\?days=30$/);
    assert.deepEqual(visits, {
      state: 'ok', asOf: '2026-12-23T15:00:00.000Z', total: 9,
      daily: [{ day: '2026-12-22', count: 4 }, { day: '2026-12-23', count: 5 }],
      sources: [{ source: 'search:google', count: 6 }, { source: 'direct', count: 3 }],
    });
  });

  it('one section failing leaves the others, says no detail, and is not kept', async () => {
    let up = false;
    const { env } = setup({}, () => (up ? Response.json({ success: true, result: VISITS }) : Response.json({ success: false, error: 'secret detail' }, { status: 500 })));
    const cache = memoryCache();
    const first = await widgetSummary(env, { actorId: 'x', may: all, now: NOW, cache });
    assert.deepEqual(first.visits, { state: 'unavailable', code: 'failed' });
    assert.equal(first.users.state, 'ok');
    up = true;
    assert.equal((await widgetSummary(env, { actorId: 'x', may: all, now: NOW, cache })).visits.state, 'ok');
  });

  it('says when a database is not there or not migrated', async () => {
    const { env } = setup({ COSTS_DB: undefined, SEARCH_DB: d1([]).db as never });
    const out = await widgetSummary(env, { actorId: 'x', may: all, now: NOW });
    assert.deepEqual(out.costs, { state: 'unavailable', code: 'not_configured' });
    assert.deepEqual(out.users, { state: 'unavailable', code: 'not_ready' });
  });

  it('is kept ten minutes per environment and asks nothing meanwhile', async () => {
    const { env, asked } = setup();
    const cache = memoryCache();
    const first = await widgetSummary(env, { actorId: 'x', may: all, now: NOW, cache });
    assert.deepEqual(await widgetSummary(env, { actorId: 'y', may: all, now: NOW + 60_000, cache }), first);
    assert.equal(asked.length, 1);
    assert.equal([...cache.kept.values()][0]!.headers.get('Cache-Control'), `max-age=${WIDGET_CACHE_S}`);
    await widgetSummary({ ...env, ENVIRONMENT: 'production' }, { actorId: 'y', may: all, now: NOW, cache });
    assert.equal(asked.length, 2);
  });

  it('holds no name, email, id or host', async () => {
    const { env, search } = setup();
    profile(search, 'usr_someone', NOW - DAY);
    const text = await (await ask(env, ['Admin'])).text();
    assert.doesNotMatch(text, /usr_|example\.com|Name |someone|@/);
  });
});
