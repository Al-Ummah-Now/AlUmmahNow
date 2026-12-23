/**
 * /api/costs/* (COST-1): who may see and change what, keys sealed and never returned or audited,
 * connection tests on recorded API answers, editable alert settings driving the alert tick,
 * opt-in alert emails (once per subscriber, en and ar), the weekly digest's hour, the dashboard.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { openCostCredential, type CostCredentialRow } from '@al-ummah/shared-types';
import costsRouter from '../src/routers/costs.router';
import { apportionCents, envLines, envsFromRows, lineDayCents, moversByEnv, productLines, resourceDayCents, splitDayCents, trendByKind, withCloudflareLines, runWeeklyDigest, testBunny, testCloudflare, testResend, topMovers, CF_API } from '../src/lib/costs';
import { localTime, processCostAlertMailJob, queueCostEmails, renderCostEmail } from '../src/lib/cost-alert-mail';
import { alertEvent, allowanceAlerts, findSpikes, loadContainerResourceDays, syncCostAlerts, type CostAlert, type AlertSink, type ResourceDay } from '../src/lib/opsCost';
import { accountAllowanceLines, billedCloudflare, meterUsageOf, type MeterUsage } from '../src/lib/cfBilling';
import { billLine, CF_METERS, PROJECTION_MIN_DAYS, type CfMeterKey } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { analyticsFromRun, costsDashboard, testValue } from '../src/lib/costs';
import { sqliteD1 } from './d1-sqlite';

const INTERNAL = 'qa-internal-api-key-0123456789';
const CF_TOKEN = 'cf-read-only-token-abcdefghijklmnopWXYZ';

function costsD1(): D1Database {
  const dir = join(process.cwd(), '..', 'cost-monitor', 'migrations');
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(join(dir, f), 'utf8'));
  const exec = (sql: string, args: unknown[]) => {
    const stmt = db.prepare(sql);
    const p = args.map((a) => (a === undefined ? null : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...p), success: true, meta: { changes: 0 } };
    const r = stmt.run(...p);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  };
  const st = (sql: string, args: unknown[] = []) => ({
    bind: (...n: unknown[]) => st(sql, n),
    first: async <T>() => (exec(sql, args).results[0] as T) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
  });
  return { prepare: (sql: string) => st(sql), batch: async (list: { run: () => Promise<unknown> }[]) => { const out = []; for (const x of list) out.push(await x.run()); return out; } } as unknown as D1Database;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Cloudflare answers as recorded for a read-only token: verify, GraphQL, the six listings. */
function cloudflareFetch(opts: { analytics?: boolean; deny?: string[]; invalid?: boolean } = {}): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${CF_TOKEN}`);
    if (url.endsWith('/user/tokens/verify')) return opts.invalid ? json({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }, 401) : json({ success: true, result: { id: 'tok', status: 'active' } });
    if (url.endsWith('/tokens/verify')) return json({ success: false }, 401);
    if (url === `${CF_API}/graphql`) {
      return opts.analytics === false
        ? json({ data: null, errors: [{ message: 'not authorized for that account', path: ['viewer', 'accounts'] }] })
        : json({ data: { viewer: { accounts: [{ w: [{ sum: { requests: 1234 } }] }] } }, errors: null });
    }
    for (const name of opts.deny ?? []) if (url.includes(`/${name === 'kv' ? 'storage/kv' : name === 'd1' ? 'd1' : name === 'workers' ? 'workers/scripts' : name === 'r2' ? 'r2' : name === 'queues' ? 'queues' : name === 'billing' ? 'billable/usage' : 'containers'}`)) return json({ success: false }, 403);
    return json({ success: true, result: [] });
  }) as typeof fetch & { calls: string[] };
  f.calls = calls;
  return f;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function setup(roles: string[], auth: Record<string, unknown> = {}) {
  const env = { COSTS_DB: costsD1(), REPORTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL, ENVIRONMENT: 'qa' };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles, email: 'owner@example.com', payload: { name: 'Owner' }, ...auth } as never);
    await next();
  });
  app.route('/api/costs', costsRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  return { req, env };
}
const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { 'Content-Type': 'application/json' } });

describe('costs permissions', () => {
  it('moderators get nothing; admins see the dashboard but cannot set keys or settings', async () => {
    assert.equal((await setup(['Moderator']).req('/api/costs')).status, 403);
    const admin = setup(['Admin']);
    const res = await admin.req('/api/costs');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const body = (await res.json()) as { result: { canManage: boolean; connections: { set: boolean }[] } };
    assert.equal(body.result.canManage, false);
    assert.deepEqual(body.result.connections.map((c) => c.set), [false, false, false, false]);
    assert.equal((await admin.req('/api/costs/credentials/cloudflare', send('PUT', { value: CF_TOKEN }))).status, 403);
    assert.equal((await admin.req('/api/costs/settings', send('PUT', { budgetUsd: 100 }))).status, 403);
    assert.equal((await admin.req('/api/costs/credentials')).status, 403);
  });

  it('works with no data, no token and no budget set: budget is null and collector state is "unknown"', async () => {
    const res = await setup(['Super Admin']).req('/api/costs');
    const body = (await res.json()) as { result: { budget: { mtd: number; capUsd: number | null; share: number | null; projectedShare: number | null }; collector: { tokenSource: string } } };
    assert.equal(body.result.budget.capUsd, null);
    assert.equal(body.result.budget.share, null);
    assert.equal(body.result.budget.projectedShare, null);
    assert.equal(body.result.collector.tokenSource, 'unknown');
  });
});

describe('credentials', () => {
  it('a super admin sets a key: sealed at rest, tested, audited by last4 only, never returned', async () => {
    const { req, env } = setup(['Super Admin']);
    globalThis.fetch = cloudflareFetch();
    assert.equal((await req('/api/costs/credentials/cloudflare', send('PUT', { value: 'short' }))).status, 400);
    assert.equal((await req('/api/costs/credentials/stripe', send('PUT', { value: CF_TOKEN }))).status, 400);
    const res = await req('/api/costs/credentials/cloudflare', send('PUT', { value: CF_TOKEN }));
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(CF_TOKEN));
    const out = JSON.parse(text).result;
    assert.equal(out.view.last4, 'WXYZ');
    assert.equal(out.view.updatedByName, 'Owner');
    assert.equal(out.test.code, 'cf_ok');

    const row = (await env.COSTS_DB.prepare('SELECT * FROM cost_credentials').first<CostCredentialRow>())!;
    assert.ok(!row.ciphertext.includes('WXYZ'));
    assert.equal(await openCostCredential(row, { INTERNAL_API_KEY: INTERNAL }), CF_TOKEN);
    const log = (await env.REPORTS_DB.prepare("SELECT key, old_value, new_value, actor_id FROM site_settings_log WHERE key LIKE 'costs:%'").all<{ key: string; new_value: string; old_value: string; actor_id: string }>()).results;
    assert.equal(log.length, 1);
    assert.equal(log[0]!.key, 'costs:credential:cloudflare');
    assert.ok(!JSON.stringify(log).includes(CF_TOKEN));
    assert.equal(JSON.parse(log[0]!.new_value).last4, 'WXYZ');

    const dash = await (await req('/api/costs')).text();
    assert.ok(!dash.includes(CF_TOKEN));
    assert.equal(JSON.parse(dash).result.connections[0].last4, 'WXYZ');
  });

  it('Test checks the stored key again; Remove deletes it; both audited', async () => {
    const { req, env } = setup(['Super Admin']);
    assert.equal((await req('/api/costs/credentials/bunny/test', send('POST'))).status, 404);
    globalThis.fetch = (async () => json({ ThisMonthCharges: 3.2, Balance: 10 })) as typeof fetch;
    await req('/api/costs/credentials/bunny', send('PUT', { value: 'bunny-account-key-0123456789abcdef' }));
    globalThis.fetch = (async () => json({}, 401)) as typeof fetch;
    const t = (await (await req('/api/costs/credentials/bunny/test', send('POST'))).json()) as { result: { test: { ok: boolean; code: string }; view: { test: { ok: boolean } } } };
    assert.equal(t.result.test.code, 'bunny_invalid');
    assert.equal(t.result.view.test.ok, false);
    assert.equal((await req('/api/costs/credentials/bunny', send('DELETE'))).status, 200);
    assert.equal(await env.COSTS_DB.prepare('SELECT * FROM cost_credentials').first(), null);
    const actions = (await env.REPORTS_DB.prepare("SELECT new_value FROM site_settings_log WHERE key = 'costs:credential:bunny' ORDER BY created_at, rowid").all<{ new_value: string }>()).results.map((r) => JSON.parse(r.new_value).action);
    assert.deepEqual(actions, ['set', 'tested', 'removed']);
  });

  it('a rotated master secret shows the key as unreadable instead of failing', async () => {
    const { req, env } = setup(['Super Admin']);
    globalThis.fetch = cloudflareFetch();
    await req('/api/costs/credentials/cloudflare', send('PUT', { value: CF_TOKEN }));
    (env as { INTERNAL_API_KEY: string }).INTERNAL_API_KEY = 'rotated-internal-api-key-9876543210';
    const list = (await (await req('/api/costs/credentials')).json()) as { result: { unreadable?: boolean }[] };
    assert.equal(list.result[0]!.unreadable, true);
  });

  it('keeps the code and checks of a partial Cloudflare test; admins without ops:manage get them without the message', async () => {
    const { req, env } = setup(['Super Admin']);
    globalThis.fetch = cloudflareFetch({ deny: ['d1', 'queues'] });
    await req('/api/costs/credentials/cloudflare', send('PUT', { value: CF_TOKEN }));
    type View = { test: { ok: boolean; code: string; checks: { name: string; ok: boolean }[]; message: string } };
    const stored = ((await (await req('/api/costs/credentials')).json()) as { result: View[] }).result[0]!.test;
    assert.equal(stored.code, 'cf_partial');
    assert.deepEqual(stored.checks.filter((c) => !c.ok).map((c) => c.name), ['d1', 'queues']);
    assert.match(stored.message, /cannot list d1, queues/);
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'admin-2', roles: ['Admin'], email: 'a@example.com', payload: {} } as never);
      await next();
    });
    app.route('/api/costs', costsRouter);
    const seen = ((await (await app.request('/api/costs', undefined, env as never)).json()) as { result: { connections: View[] } }).result.connections[0]!.test;
    assert.equal(seen.code, 'cf_partial');
    assert.equal(seen.checks.length, stored.checks.length);
    assert.equal(seen.message, '');
  });

  it('the budget meter uses the levels and the budget from the alert settings', async () => {
    const { req } = setup(['Super Admin']);
    assert.equal((await req('/api/costs/settings', send('PUT', { budgetUsd: 300, budgetLevels: [0.9, 0.6] }))).status, 200);
    const budget = ((await (await req('/api/costs')).json()) as { result: { budget: { capUsd: number; levels: number[] } } }).result.budget;
    assert.equal(budget.capUsd, 300);
    assert.deepEqual(budget.levels, [0.6, 0.9]);
  });
});

describe('connection tests (recorded answers)', () => {
  it('Cloudflare: ok, partial listing access, no analytics, invalid', async () => {
    assert.equal((await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch())).code, 'cf_ok');
    const partial = await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch({ deny: ['d1', 'queues'] }));
    assert.equal(partial.code, 'cf_partial');
    assert.equal(partial.ok, true);
    assert.match(partial.message, /d1, queues/);
    assert.equal((await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch({ analytics: false }))).code, 'cf_no_analytics');
    assert.equal((await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch({ invalid: true }))).code, 'cf_invalid');
  });

  it('Bunny needs the account key; Resend needs a full-access key', async () => {
    assert.equal((await testBunny('k', (async () => json({ ThisMonthCharges: 1 })) as typeof fetch)).code, 'bunny_ok');
    assert.equal((await testBunny('k', (async () => json({ VideoLibraryId: 1 })) as typeof fetch)).code, 'bunny_not_account');
    assert.equal((await testResend('re_x', (async () => json({ object: 'list', data: [] })) as typeof fetch)).code, 'resend_ok');
    const restricted = (async () => json({ statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }, 401)) as typeof fetch;
    assert.equal((await testResend('re_x', restricted)).code, 'resend_sending_only');
  });
});

describe('settings and alerts', () => {
  it('validates and audits settings changes', async () => {
    const { req, env } = setup(['Super Admin']);
    assert.equal((await req('/api/costs/settings', send('PUT', { budgetUsd: -1 }))).status, 400);
    assert.equal((await req('/api/costs/settings', send('PUT', { nope: 1 }))).status, 400);
    assert.equal((await req('/api/costs/settings', send('PUT', { budgetLevels: [3] }))).status, 400);
    const ok = (await (await req('/api/costs/settings', send('PUT', { budgetUsd: 300, budgetLevels: [0.9, 0.25], spikeFactor: 3 }))).json()) as { result: { budgetUsd: number; budgetLevels: number[] } };
    assert.equal(ok.result.budgetUsd, 300);
    assert.deepEqual(ok.result.budgetLevels, [0.25, 0.9]);
    const log = await env.REPORTS_DB.prepare("SELECT old_value, new_value FROM site_settings_log WHERE key = 'costs:settings'").first<{ old_value: string; new_value: string }>();
    assert.equal(JSON.parse(log!.old_value).budgetUsd, null);
    assert.equal(JSON.parse(log!.new_value).spikeFactor, 3);
    const cleared = (await (await req('/api/costs/settings', send('PUT', { budgetUsd: null }))).json()) as { result: { budgetUsd: number | null } };
    assert.equal(cleared.result.budgetUsd, null);
  });

  it('budget alerts stay quiet while the monthly budget is unset', async () => {
    const db = costsD1();
    const now = new Date('2026-11-14T15:00:00Z');
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, cost_usd, updated_at) VALUES ('2026-11-10', 'worker:videos', 'worker', 'production', 'videos', 900, 'x')").run();
    const reported: unknown[] = [];
    const sink: AlertSink = { report: async (events) => void reported.push(...events), resolve: async () => undefined };
    const out = await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' } as never, sink, now);
    assert.equal(out.opened, 0);
    assert.deepEqual(reported, []);
  });

  it('the alert tick follows the settings and emails each new alert to its subscribers once', async () => {
    const db = costsD1();
    const now = new Date('2026-11-14T15:00:00Z');
    await db.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('alerts', ?, 'x')").bind(JSON.stringify({ budgetUsd: 50, budgetLevels: [0.5], projectedAlert: false })).run();
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, cost_usd, updated_at) VALUES ('2026-11-10', 'worker:videos', 'worker', 'production', 'videos', 30, 'x')").run();
    // The budget counts Cloudflare as billed: 80M D1 rows written is $30 past the 50M included
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, writes, cost_usd, updated_at) VALUES ('2026-11-10', 'd1:al-ummah-now-d1', 'd1', 'production', 'al-ummah-now-d1', 80000000, 80, 'x')").run();
    for (const kind of ['budget', 'spike']) await db.prepare("INSERT INTO cost_alert_subscriptions (user_id, kind, email, locale, created_at) VALUES ('u1', ?, 'owner@example.com', 'ar', 'x')").bind(kind).run();
    const sent: unknown[] = [];
    const queueEnv = { COSTS_DB: db, CONTACT_MAIL_QUEUE: { sendBatch: async (m: unknown[]) => void sent.push(...m), send: async () => undefined } as never };
    const sink: AlertSink = { report: async () => undefined, resolve: async () => undefined };
    const notify = async (fresh: { kind: 'budget' | 'spike'; key: string; data: never }[]) => {
      for (const a of fresh) await queueCostEmails(queueEnv, a.kind, a.key, a.data, now);
    };
    const first = await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' } as never, sink, now, notify as never);
    assert.ok(first.opened >= 1);
    assert.equal(sent.length, 1, 'one email: the 50% level of a $50 budget');
    await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' } as never, sink, now, notify as never);
    assert.equal(sent.length, 1, 'already open: not emailed again');
    const row = await db.prepare('SELECT fingerprint, status, kind FROM cost_alert_deliveries').first<{ fingerprint: string; status: string; kind: string }>();
    assert.deepEqual({ ...row }, { fingerprint: 'ops-cost:budget:2026-11:50', status: 'queued', kind: 'budget' });
  });

  it('the mail job sends in the subscriber language, once; unsubscribed means skipped', async () => {
    const db = costsD1();
    const now = new Date('2026-11-14T15:00:00Z');
    await db.prepare("INSERT INTO cost_alert_subscriptions (user_id, kind, email, locale, created_at) VALUES ('u1', 'spike', 'owner@example.com', 'ar', 'x')").run();
    const queueEnv = { COSTS_DB: db, CONTACT_MAIL_QUEUE: { sendBatch: async () => undefined } as never };
    await queueCostEmails(queueEnv, 'spike', 'ops-cost:spike:qa:total', { type: 'spike', env: 'qa', name: 'qa total', resource: false, day: '2026-11-14', cost: 9.5, baseline: 1.25 }, now);
    const bodies: { subject: string; html: string; to: string[] }[] = [];
    globalThis.fetch = (async (_u: string | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ id: 'email-1' });
    }) as typeof fetch;
    const env = { COSTS_DB: db, REPORTS_DB: sqliteD1(), RESEND_API_KEY: 're_test_key_0123456789', ENVIRONMENT: 'qa', ADMIN_WEB_URL: 'https://admin.qa.alummahnow.net' };
    const msg = { id: 'm1', attempts: 1, body: { v: 1 as const, kind: 'cost-alert' as const, fingerprint: 'ops-cost:spike:qa:total', userId: 'u1' }, ack() {}, retry() {} };
    assert.equal(await processCostAlertMailJob(env as never, msg), 'done');
    assert.equal(await processCostAlertMailJob(env as never, msg), 'done');
    assert.equal(bodies.length, 1);
    assert.match(bodies[0]!.subject, /^\[qa\] التكاليف: قفزة في الإنفاق/);
    assert.match(bodies[0]!.html, /dir="rtl"/);
    assert.match(bodies[0]!.html, /https:\/\/admin\.qa\.alummahnow\.net\/costs/);
    assert.deepEqual(bodies[0]!.to, ['owner@example.com']);
  });

  it('renders every email kind in English too', () => {
    const base = { to: 'a@example.com', locale: 'en' as const, environment: 'production' };
    assert.equal(renderCostEmail({ brand: brandOf(), ...base, payload: { type: 'budget', month: '2026-11', level: 0.8, mtd: 320, cap: 400, projected: 420 } }).subject, 'Costs: 80% of the monthly budget used');
    assert.equal(renderCostEmail({ brand: brandOf(), ...base, payload: { type: 'projected', month: '2026-11', mtd: 200, cap: 400, projected: 640 } }).subject, 'Costs: projected to go over the monthly budget');
    const digest = renderCostEmail({ brand: brandOf(), ...base, payload: { type: 'digest', week: '2026-11-16', mtd: 120, cap: 400, projected: 310, lastWeek: 50, weekBefore: 40, products: [{ product: 'bunny', mtd: 60 }], envs: { production: 80, qa: 10, stage: 0, account: 30 }, movers: [{ label: 'videos-qa', env: 'qa', change: 4.5 }], openAlerts: 1 } });
    assert.match(digest.text, /Bunny/);
    assert.match(digest.text, /\+\$4\.50/);
    assert.doesNotMatch(digest.text, /Stage/, 'zero environments are left out');
    const unsetDigest = renderCostEmail({ brand: brandOf(), ...base, payload: { type: 'digest', week: '2026-11-16', mtd: 120, cap: null, projected: 310, lastWeek: 50, weekBefore: 40, products: [], envs: {}, movers: [], openAlerts: 0 } });
    assert.match(unsetDigest.text, /Not set/);
  });
});

describe('subscriptions and digest', () => {
  it('each admin subscribes only themselves, at their account address; no email, no subscription', async () => {
    const { req, env } = setup(['Admin']);
    assert.equal((await req('/api/costs/subscriptions/me', send('PUT', { kinds: ['nope'] }))).status, 400);
    const res = (await (await req('/api/costs/subscriptions/me', send('PUT', { kinds: ['digest', 'budget'], locale: 'ar', email: 'attacker@example.com' }))).json()) as { result: { kinds: string[]; email: string } };
    assert.deepEqual(res.result.kinds, ['budget', 'digest']);
    assert.equal(res.result.email, 'owner@example.com');
    const rows = (await env.COSTS_DB.prepare('SELECT user_id, email, locale FROM cost_alert_subscriptions').all<{ email: string }>()).results;
    assert.ok(rows.every((r) => r.email === 'owner@example.com'));
    await req('/api/costs/subscriptions/me', send('PUT', { kinds: [] }));
    assert.equal((await env.COSTS_DB.prepare('SELECT COUNT(*) AS n FROM cost_alert_subscriptions').first<{ n: number }>())!.n, 0);
    assert.equal((await setup(['Admin'], { email: undefined, payload: {} }).req('/api/costs/subscriptions/me', send('PUT', { kinds: ['spike'] }))).status, 400);
  });

  it("the digest goes out on the settings' weekday and hour in New York time, once", async () => {
    // 2026-11-16 is a Monday; 14:00 UTC = 09:00 EST
    assert.deepEqual(localTime(new Date('2026-11-16T14:00:00Z')), { weekday: 1, hour: 9, date: '2026-11-16' });
    const db = costsD1();
    await db.prepare("INSERT INTO cost_alert_subscriptions (user_id, kind, email, locale, created_at) VALUES ('u1', 'digest', 'owner@example.com', 'en', 'x')").run();
    const sent: unknown[] = [];
    const env = { COSTS_DB: db, REPORTS_DB: sqliteD1(), CONTACT_MAIL_QUEUE: { sendBatch: async (m: unknown[]) => void sent.push(...m) } };
    assert.equal(await runWeeklyDigest(env as never, new Date('2026-11-16T13:00:00Z')), 0);
    assert.equal(await runWeeklyDigest(env as never, new Date('2026-11-17T14:00:00Z')), 0);
    assert.equal(await runWeeklyDigest(env as never, new Date('2026-11-16T14:00:00Z')), 1);
    assert.equal(await runWeeklyDigest(env as never, new Date('2026-11-16T14:05:00Z')), 0);
    assert.equal(sent.length, 1);
    const payload = JSON.parse((await db.prepare('SELECT payload FROM cost_alert_deliveries').first<{ payload: string }>())!.payload);
    assert.equal(payload.type, 'digest');
    assert.equal(payload.cap, null);
  });
});

describe('dashboard maths', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  const rows: ResourceDay[] = [];
  for (let n = 1; n <= 14; n++) {
    rows.push({ day: day(n), env: 'qa', resource_id: 'worker:al-ummah-web-qa', name: 'al-ummah-web-qa', kind: 'worker', cost: n <= 7 ? 3 : 1 });
    rows.push({ day: day(n), env: 'production', resource_id: 'd1:al-ummah-now-reports', name: 'al-ummah-now-reports', kind: 'd1', cost: n <= 7 ? 0.5 : 1 });
  }
  const extras = { bunny: [{ day: day(1), cost: 2 }], containers: [], ai: [{ day: day(2), cost: 0.25 }], resend: [] };

  it('products: month to date, projection and the two weeks compared, plus the plan', () => {
    const lines = productLines(rows, extras, now);
    const workers = lines.find((l) => l.product === 'workers')!;
    assert.equal(workers.last7, 21);
    assert.equal(workers.prev7, 7);
    assert.ok(lines.some((l) => l.product === 'plan'));
    assert.ok(lines.some((l) => l.product === 'bunny'));
  });

  it('movers rank the biggest increases and decreases', () => {
    const m = topMovers(rows, productLines(rows, extras, now), now);
    assert.equal(m.up[0]!.id, 'worker:al-ummah-web-qa');
    assert.equal(m.up[0]!.change, 14);
    assert.equal(m.up[0]!.monthlyImpact, 60);
    assert.equal(m.down[0]!.id, 'd1:al-ummah-now-reports');
  });

  it('movers per environment: stage and QA keep their own lists however big production moves', () => {
    const big: ResourceDay[] = [...rows];
    // Eight production resources jumping far more than anything in QA or stage
    for (let i = 0; i < 8; i++) for (let n = 1; n <= 14; n++) big.push({ day: day(n), env: 'production', resource_id: `worker:p${i}`, name: `p${i}`, kind: 'worker', cost: n <= 7 ? 50 : 1 });
    for (let n = 1; n <= 14; n++) big.push({ day: day(n), env: 'stage', resource_id: 'kv:s', name: 's', kind: 'kv', cost: n <= 7 ? 0.2 : 0.1 });
    const products = productLines(big, extras, now);
    const all = topMovers(big, products, now);
    assert.ok(!all.up.some((m) => m.env === 'qa' || m.env === 'stage'), 'production crowds the account-wide list');
    const by = moversByEnv(big, products, now);
    assert.equal(by.qa.up[0]!.id, 'worker:al-ummah-web-qa');
    assert.equal(by.qa.up[0]!.change, 14);
    assert.equal(by.stage.up[0]!.id, 'kv:s');
    assert.equal(by.stage.up[0]!.change, 0.7);
    assert.equal(by.production.up.length, 8);
    assert.equal(by.production.down[0]!.id, 'd1:al-ummah-now-reports');
    for (const e of ['production', 'stage', 'qa'] as const) for (const m of [...by[e].up, ...by[e].down]) assert.equal(m.env, e);
  });

  it('daily spend by resource kind: per env and all, from the raw rows before this month', () => {
    const days = [day(3), day(2), day(1)];
    const k = trendByKind(rows, days);
    assert.deepEqual(k.all.map((s) => s.key), ['worker', 'd1', 'r2', 'queue', 'kv', 'do']);
    assert.deepEqual(k.qa.find((s) => s.key === 'worker')!.values, [3, 3, 3]);
    assert.deepEqual(k.production.find((s) => s.key === 'd1')!.values, [0.5, 0.5, 0.5]);
    assert.deepEqual(k.stage.flatMap((s) => s.values), Array(18).fill(0));
    assert.deepEqual(k.all.find((s) => s.key === 'worker')!.values, [3, 3, 3]);
    assert.deepEqual(k.all.find((s) => s.key === 'd1')!.values, [0.5, 0.5, 0.5]);
  });

  it('environments: Cloudflare by env, account-wide costs and the plan under account', () => {
    const e = envLines(rows, [], { ...extras, sources: { containers: 'none' } }, now);
    assert.ok(e.qa! > e.production!);
    assert.ok(e.account! >= 2.25);
  });
});

describe('Cloudflare billed estimate (COST-GAPS)', () => {
  it('maps each kind to its billed meters, KV writes without the lists and deletes', () => {
    assert.deepEqual(meterUsageOf({ kind: 'kv', requests: 0, cpu_ms: null, reads: 10, writes: 9, kv_lists: 3, kv_deletes: 2, log_events: null, logpush_requests: null, gb_seconds: null, stored_bytes: 1024 ** 3 }), {
      kv_reads: 10, kv_writes: 4, kv_lists: 3, kv_deletes: 2, kv_storage_gb: 1,
    });
    assert.deepEqual(meterUsageOf({ kind: 'queue', requests: 5, cpu_ms: null, reads: 5, writes: 5, kv_lists: null, kv_deletes: null, log_events: null, logpush_requests: null, gb_seconds: null, stored_bytes: null }), { queues_operations: 15 });
  });

  it('applies the allowances once to the month, projects the days left and averages storage over the month', () => {
    const now = new Date('2026-11-21T00:00:00Z'); // 20 days elapsed, 10 left
    const days = new Map<string, MeterUsage>();
    for (let d = 1; d <= 20; d++) days.set(`2026-11-${String(d).padStart(2, '0')}`, { d1_rows_written: 5e6, r2_storage_gb: 30 });
    days.set('2026-10-31', { d1_rows_written: 100e6 }); // last month: not in the month so far
    const b = billedCloudflare(days, now);
    // 100M written − 50M included = $50; projected 150M − 50M = $100
    assert.equal(b.mtd.lines.find((l) => l.key === 'd1_rows_written')!.cost, 50);
    assert.equal(b.projected.lines.find((l) => l.key === 'd1_rows_written')!.cost, 100);
    // 30 GB for 20 of 30 days = 20 GB-months so far, 30 projected; first 10 included
    assert.equal(b.usage.mtd.r2_storage_gb, 20);
    assert.equal(b.usage.projected.r2_storage_gb, 30);
    assert.equal(b.mtd.total, 50 + 0.15);
    assert.ok(b.mtd.listTotal > b.mtd.total, 'list price ignores the included usage');
  });

  it('today\'s storage counts only for the part of the day the data covers (AUDIT-2 round 9)', () => {
    const now = new Date('2026-11-21T21:40:00Z');
    const days = new Map<string, MeterUsage>();
    for (let d = 1; d <= 21; d++) days.set(`2026-11-${String(d).padStart(2, '0')}`, { r2_storage_gb: 30 });
    const healthy = billedCloudflare(days, now, new Date('2026-11-21T21:00:00Z'));
    const refused = billedCloudflare(days, now, new Date('2026-11-21T15:00:00Z'));
    // 20 whole days + 21/24 of today, over 30 days; the earlier cut has fewer GB-months
    assert.ok(Math.abs(healthy.usage.mtd.r2_storage_gb! - (30 * (20 + 21 / 24)) / 30) < 1e-9);
    assert.ok(Math.abs(refused.usage.mtd.r2_storage_gb! - (30 * (20 + 15 / 24)) / 30) < 1e-9);
    assert.ok(refused.usage.mtd.r2_storage_gb! < healthy.usage.mtd.r2_storage_gb!);
    // The month end is the same 30 GB for the whole month either way
    assert.ok(Math.abs(healthy.usage.projected.r2_storage_gb! - 30) < 1e-9 && Math.abs(refused.usage.projected.r2_storage_gb! - 30) < 1e-9);
  });

  it('the dashboard counts Cloudflare as billed, lists the meters, the fixed costs, idle cost, drivers and the stacked trend', async () => {
    const db = costsD1();
    const now = new Date('2026-11-21T12:00:00Z');
    for (let d = 1; d <= 20; d++) {
      const day = `2026-11-${String(d).padStart(2, '0')}`;
      await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, requests, cpu_ms, log_events, logpush_requests, cost_usd, updated_at) VALUES (?, 'worker:al-ummah-now-production', 'worker', 'production', 'al-ummah-now-production', 2000000, 60000000, 3400000, 2000000, 1.5, 'x')").bind(day).run();
    }
    await db.prepare("INSERT INTO cost_fixed_items (id, name, amount_usd, period, start_date, end_date, note, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000001', 'Apple Developer', 99, 'yearly', '2026-01-01', NULL, NULL, 'x', 'x')").run();
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, now);
    // 40M requests (−10M) $9, 1.2B CPU ms (−30M) $23.40, 68M log events (−20M) $28.80, 40M Logpush (−10M) $1.50
    assert.equal(d.cloudflare.billedMtd, 62.7);
    assert.equal(d.budget.parts.cloudflare.mtd, 62.7);
    assert.ok(d.cloudflare.listMtd > d.cloudflare.billedMtd);
    assert.deepEqual(d.cloudflare.lines.filter((l) => l.cost > 0).map((l) => l.key).sort(), ['logpush_requests', 'logs_events', 'workers_cpu_ms', 'workers_requests']);
    // Meters with no al-ummah source are listed so the page can say why they are $0
    assert.ok(d.cloudflare.lines.some((l) => l.key === 'browser_hours' && l.source === 'none'));
    assert.equal(d.fixed.projected, 8.25);
    assert.equal(d.budget.parts.fixed.projected, 8.25);
    assert.ok(d.products.some((p) => p.product === 'fixed'));
    assert.equal(d.idle.parts.fixed, 8.25);
    assert.equal(d.drivers[0]!.id, 'worker:al-ummah-now-production');
    assert.deepEqual(d.trend.series.map((x) => x.key), ['production', 'stage', 'qa', 'bunny', 'containers', 'ai', 'resend', 'plan', 'fixed']);
    // COSTS-ACCURACY: the ledger's Workers line is the same billed figure, its days adding up to it
    const workers = d.ledger.lines.find((l) => l.id === 'workers')!;
    assert.equal(workers.mtd, 62.7);
    assert.equal(workers.days.length, 21);
    assert.equal(Math.round(workers.days.reduce((s, x) => s + x.usd, 0) * 100), 6270);
    assert.ok(Math.abs(d.ledger.lines.reduce((s, l) => s + l.mtd, 0) - d.budget.mtd) <= 0.02);
    // A day is its $0.275 share at the cent without drift (27¢ or 28¢); today (12:00 UTC) carries half.
    // The month's days add up to the fixed month to date exactly
    const fixedSeries = d.trend.series.find((x) => x.key === 'fixed')!;
    assert.ok([0.27, 0.28].includes(fixedSeries.values.at(-2)!));
    assert.ok([0.13, 0.14].includes(fixedSeries.values.at(-1)!));
    const month = d.trend.days.at(-1)!.slice(0, 7);
    assert.equal(Math.round(fixedSeries.values.reduce((sum, v, i) => sum + (d.trend.days[i]!.startsWith(month) ? v : 0), 0) * 100), Math.round(d.fixed.mtd * 100));
    const planSeries = d.trend.series.find((x) => x.key === 'plan')!;
    assert.equal(Math.round(planSeries.values.reduce((sum, v, i) => sum + (d.trend.days[i]!.startsWith(month) ? v : 0), 0) * 100), Math.round(d.budget.parts.plan.mtd * 100));
  });
});

describe('fixed and other costs (COST-GAPS)', () => {
  it('super admins add, change and remove them, each audited; admins only read; bad input refused', async () => {
    const admin = setup(['Admin']);
    assert.equal((await admin.req('/api/costs/fixed', send('POST', { name: 'Linear', amountUsd: 10, period: 'monthly', startDate: '2026-11-01' }))).status, 403);
    const { req, env } = setup(['Super Admin']);
    const bad = await req('/api/costs/fixed', send('POST', { name: 'Linear', amountUsd: -1, period: 'monthly', startDate: '2026-11-01' }));
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { field: string }).field, 'amountUsd');
    const made = await req('/api/costs/fixed', send('POST', { name: 'Apple Developer', amountUsd: 99, period: 'yearly', startDate: '2026-01-10', note: 'App Store' }));
    assert.equal(made.status, 201);
    const item = ((await made.json()) as { result: { id: string; amountUsd: number } }).result;
    assert.equal(item.amountUsd, 99);
    const changed = await req(`/api/costs/fixed/${item.id}`, send('PUT', { name: 'Apple Developer Program', amountUsd: 99, period: 'yearly', startDate: '2026-01-10', endDate: '2027-01-09' }));
    assert.equal(changed.status, 200);
    assert.equal((await admin.req('/api/costs/fixed')).status, 200, 'admins may read the list');
    const list = ((await (await req('/api/costs/fixed')).json()) as { result: { name: string; endDate: string | null }[] }).result;
    assert.deepEqual(list.map((x) => [x.name, x.endDate]), [['Apple Developer Program', '2027-01-09']]);
    assert.equal((await req(`/api/costs/fixed/${item.id}`, send('DELETE'))).status, 200);
    assert.equal((await req(`/api/costs/fixed/${item.id}`, send('DELETE'))).status, 404);
    const audits = (await env.REPORTS_DB.prepare('SELECT key, old_value, new_value FROM site_settings_log ORDER BY rowid').all<{ key: string; old_value: string | null; new_value: string | null }>()).results ?? [];
    assert.deepEqual(audits.map((a) => [a.key, a.old_value === null, a.new_value]).map(([k, o, n], i) => [k, o, i === 2 ? n : typeof n]), [
      [`costs:fixed:${item.id}`, true, 'string'],
      [`costs:fixed:${item.id}`, false, 'string'],
      [`costs:fixed:${item.id}`, false, '{"removed":true}'],
    ]);
  });
});

describe('a token Cloudflare refuses (no Account Analytics Read)', () => {
  const run = (status: string, detail: unknown) => ({ status, detail: JSON.stringify(detail), finished_at: '2026-11-21T10:05:00Z' });

  it('reads the hourly run: refused on 401/403, code 10000 or "not authorized"; ok and other failures are not', () => {
    assert.equal(analyticsFromRun(run('failed', { error: 'Cloudflare GraphQL returned no data: not authorized for that account' })).state, 'refused');
    assert.equal(analyticsFromRun(run('failed', { error: 'Cloudflare GraphQL answered HTTP 401' })).state, 'refused');
    assert.equal(analyticsFromRun(run('partial', { errors: ['Authentication error (10000)'] })).state, 'refused');
    assert.deepEqual(analyticsFromRun(run('ok', {})), { state: 'ok', at: '2026-11-21T10:05:00Z', via: 'run' });
    assert.equal(analyticsFromRun(run('failed', { error: 'collector is not configured (account id or COLLECT_ENVS missing)' })).state, 'unknown');
    assert.equal(analyticsFromRun(run('partial', { errors: ['dataset is not available'] })).state, 'unknown');
    assert.equal(analyticsFromRun(null).state, 'unknown');
  });

  it('the dashboard says so, and a super admin\'s "Check again" queues an hourly collection (admins may not)', async () => {
    const { req, env } = setup(['Super Admin']);
    await env.COSTS_DB.prepare("INSERT INTO collector_runs (id, kind, started_at, finished_at, status, detail) VALUES ('r1', 'hourly', '2026-11-21T10:00:00Z', '2026-11-21T10:05:00Z', 'failed', ?)")
      .bind(JSON.stringify({ token: 'release', error: 'Cloudflare GraphQL returned no data: not authorized for that account' }))
      .run();
    const body = (await (await req('/api/costs')).json()) as { result: { collector: { analytics: { state: string; via: string } } } };
    assert.deepEqual(body.result.collector.analytics, { state: 'refused', at: '2026-11-21T10:05:00Z', via: 'run' });

    const sent: unknown[] = [];
    (env as Record<string, unknown>).COST_JOBS_QUEUE = { send: async (b: unknown) => void sent.push(b) };
    const res = await req('/api/costs/collector/check', send('POST'));
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { result: unknown }).result, { queued: true, tested: false });
    assert.equal(sent.length, 1);
    assert.equal((sent[0] as { job: string; v: number }).job, 'hourly');

    const admin = setup(['Admin']);
    assert.equal((await admin.req('/api/costs/collector/check', send('POST'))).status, 403);
    // No queue and no token: nothing to run
    assert.equal((await setup(['Super Admin']).req('/api/costs/collector/check', send('POST'))).status, 503);
  });
});

/**
 * AUDIT-2 (2026-11-21): every tile on /costs is the sum of the rows it summarises. A month of
 * several resources in every env (each row priced at list from its own meters, as the collector
 * does), with fixed costs, through costsDashboard; then each total against its rows.
 */
describe('every Costs tile equals the sum of its rows', () => {
  it('Cloudflare, budget, products, envs, trend, fixed and idle all reconcile', async () => {
    const db = costsD1();
    const now = new Date('2026-11-21T12:00:00Z');
    const RES = [
      { id: 'worker:al-ummah-now-production', kind: 'worker', env: 'production', m: { requests: 1.8e6, cpu_ms: 4e7, log_events: 3e6, logpush_requests: 1.8e6 } },
      { id: 'worker:al-ummah-now-stage', kind: 'worker', env: 'stage', m: { requests: 4e4, cpu_ms: 6e5, log_events: 5e4 } },
      { id: 'd1:al-ummah-now-reports', kind: 'd1', env: 'production', m: { reads: 2e8, writes: 1.9e6 } },
      { id: 'd1:al-ummah-now-reports-qa', kind: 'd1', env: 'qa', m: { reads: 3e7, writes: 4e5 } },
      { id: 'r2:al-ummah-now-videos', kind: 'r2', env: 'production', m: { reads: 9e5, writes: 4e4 } },
      { id: 'kv:al-ummah-now-analytics-kv', kind: 'kv', env: 'production', m: { reads: 6e5, writes: 2e4, kv_lists: 1e3, kv_deletes: 500 } },
      { id: 'queue:al-ummah-now-videos', kind: 'queue', env: 'production', m: { writes: 5e5 } },
    ] as const;
    for (let d = 1; d <= 21; d++) {
      const day = `2026-11-${String(d).padStart(2, '0')}`;
      // QA storm on the 7th to 12th, like November's
      const storm = d >= 7 && d <= 12 ? 8 : 1;
      for (const r of RES) {
        const k = r.env === 'qa' ? storm : 1;
        const m: Record<string, number> = Object.fromEntries(Object.entries(r.m).map(([key, v]) => [key, v * k * (d === 21 ? 0.5 : 1)]));
        // List price, unrounded, as the collector prices a resource-day
        const cost = Object.entries(meterUsageOf({ kind: r.kind, ...m } as never)).reduce((acc, [key, used]) => acc + ((used ?? 0) / CF_METERS[key as CfMeterKey].unit) * CF_METERS[key as CfMeterKey].price, 0);
        const cols = Object.keys(m);
        await db
          .prepare(`INSERT INTO ops_daily (day, resource_id, kind, env, name, ${cols.join(', ')}, cost_usd, updated_at) VALUES (?, ?, ?, ?, ?, ${cols.map(() => '?').join(', ')}, ?, 'x')`)
          .bind(day, r.id, r.kind, r.env, r.id.split(':')[1], ...cols.map((c) => m[c]), cost)
          .run();
      }
    }
    for (const [i, [name, amount, period, start, end]] of ([['Apple Developer', 99, 'yearly', '2026-03-01', null], ['Linear', 10, 'monthly', '2026-06-01', null], ['ElevenLabs', 22, 'monthly', '2026-08-15', '2026-12-14']] as const).entries()) {
      await db.prepare('INSERT INTO cost_fixed_items (id, name, amount_usd, period, start_date, end_date, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, \'x\', \'x\')').bind(`00000000-0000-4000-8000-00000000000${i}`, name, amount, period, start, end).run();
    }
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, now);
    const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a.toFixed(2)} vs ${b.toFixed(2)}`);
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const L = d.cloudflare.lines;
    assert.ok(d.cloudflare.billedMtd > 0 && d.cloudflare.listMtd > d.cloudflare.billedMtd, 'a month with billed usage past the allowance');

    near(sum(L.map((l) => l.cost)), d.cloudflare.billedMtd, 0.015, 'Cloudflare billed lines = Billed so far');
    near(sum(L.map((l) => l.listCost)), d.cloudflare.listMtd, 0.06, 'Cloudflare list lines = At list price');
    near(sum(L.map((l) => l.projectedCost)), d.cloudflare.billedProjected, 0.015, 'Cloudflare month-end lines = Billed by month end');
    const parts = Object.values(d.budget.parts);
    near(sum(parts.map((p) => p.mtd)), d.budget.mtd, 0.015, 'Where it goes (so far) = budget month to date');
    near(sum(parts.map((p) => p.projected)), d.budget.projected, 0.015, 'Where it goes (month end) = forecast');
    near(d.budget.parts.cloudflare.mtd, d.cloudflare.billedMtd, 0.015, 'budget Cloudflare part = Billed so far');
    near(d.forecast.trailing, d.budget.projected, 0.015, 'forecast = budget projection');

    const product = (k: string) => d.products.find((p) => p.product === k)?.mtd ?? 0;
    const lineList = (keys: string[]) => sum(L.filter((l) => keys.includes(l.key)).map((l) => l.listCost));
    near(product('d1'), lineList(['d1_rows_read', 'd1_rows_written', 'd1_storage_gb']), 0.001, 'By product D1 = its Cloudflare lines, to the cent');
    near(product('workers'), lineList(['workers_requests', 'workers_cpu_ms', 'logs_events', 'logpush_requests']), 0.001, 'By product Workers = its lines, to the cent');
    for (const l of L) assert.equal(Math.round(l.listCost * 100) / 100, l.listCost, `${l.key} list price is in whole cents, so lines add up to what is shown`);
    const cfProducts = sum(['d1', 'workers', 'r2', 'kv', 'durable_objects', 'queues'].map(product));
    near(cfProducts, d.cloudflare.listMtd, 0.001, 'Cloudflare products = At list price, to the cent');
    near(sum(L.map((l) => l.listCost)), d.cloudflare.listMtd, 0.001, 'At list price = its lines, to the cent');
    const productsTotal = sum(d.products.map((p) => p.mtd));
    near(productsTotal, d.budget.mtd + (d.cloudflare.listMtd - d.cloudflare.billedMtd), 0.06, 'products at list − included usage = billed month to date');
    near(sum(Object.values(d.envs)), productsTotal, 0.001, 'By environment = By product, to the cent');
    // Drivers split like the totals: each product's resources and each env's rows add up to the tile
    const cents = (x: number) => Math.round(x * 100);
    const KIND: Record<string, string> = { worker: 'workers', d1: 'd1', r2: 'r2', kv: 'kv', queue: 'queues', do: 'durable_objects' };
    for (const p of ['workers', 'd1', 'r2', 'kv', 'queues']) assert.equal(cents(sum(d.drivers.filter((x) => KIND[x.kind] === p).map((x) => x.mtdUsd))), cents(product(p)), `${p} drivers = ${p}`);
    for (const e of ['production', 'stage', 'qa'] as const) assert.equal(cents(sum(d.drivers.filter((x) => x.env === e).map((x) => x.mtdUsd))), cents(d.envs[e]), `${e} drivers = ${e} tile`);
    // The sparkline is the two weeks Top movers compares: the 14 full days before today
    const spark = d.drivers[0]!.daily.days;
    assert.equal(spark.length, 14);
    assert.equal(spark[0], '2026-11-07');
    assert.equal(spark.at(-1), '2026-11-20');
    near(d.envs.qa, sum(d.trend.series.find((s) => s.key === 'qa')!.values.filter((_, i) => d.trend.days[i]!.startsWith('2026-11'))), 0.03, 'QA tile = QA bars this month');
    const trendMonth = sum(d.trend.series.flatMap((s) => s.values.filter((_, i) => d.trend.days[i]!.startsWith('2026-11'))));
    near(trendMonth, productsTotal, 0.2, 'daily chart this month = By product (per-day cents)');
    // Grouped by resource kind: every env's kinds are its Cloudflare bars to the cent, every day; all is their sum
    assert.equal(d.trendByKind.days.length, d.trend.days.length);
    for (const e of ['production', 'stage', 'qa'] as const) {
      const bars = d.trend.series.find((s) => s.key === e)!.values;
      d.trend.days.forEach((day, i) => {
        if (!day.startsWith('2026-11')) return;
        assert.equal(cents(sum(d.trendByKind[e].map((s) => s.values[i]!))), cents(bars[i]!), `${e} kinds on ${day}`);
      });
    }
    for (const k of d.trendByKind.all) k.values.forEach((v, i) => assert.equal(cents(v), cents(sum((['production', 'stage', 'qa'] as const).map((e) => d.trendByKind[e].find((x) => x.key === k.key)!.values[i]!)))));
    const qaMonth = sum(d.trendByKind.qa.flatMap((s) => s.values.filter((_, i) => d.trend.days[i]!.startsWith('2026-11'))));
    near(qaMonth, d.envs.qa!, 0.03, 'QA by kind this month = QA tile');
    // Movers per env never mix environments
    for (const e of ['production', 'stage', 'qa'] as const) for (const m of [...d.moversByEnv[e].up, ...d.moversByEnv[e].down]) assert.equal(m.env, e);

    near(d.budget.parts.fixed.projected, d.fixed.projected, 0.015, 'fixed part = fixed month end');
    // Apple $99/yr, Linear $10, ElevenLabs $22 (active Aug 15 – Dec 14, so all of November)
    near(d.fixed.projected, 99 / 12 + 10 + 22, 0.015, 'fixed month end = its list');
    near(d.fixed.mtd, (99 / 12 + 10 + 22) * (20.5 / 30), 0.015, 'fixed so far = the elapsed share of the list');
    near(sum(Object.values(d.idle.parts)), d.idle.monthlyUsd, 0.015, 'idle parts = idle');
    near(sum(Object.values(d.idle.byEnv)), d.idle.parts.cloudflare, 0.03, 'idle per env = idle Cloudflare');
    assert.ok(d.idle.monthlyUsd <= d.budget.projected, 'idle never exceeds the month-end forecast');
  });
});

describe('rounding: lines are the source, totals are built from the parts shown', () => {
  it('a product is the sum of its Cloudflare lines in cents, and products re-sort by it', () => {
    const products = [
      { product: 'workers', mtd: 1, projected: 2, last7: 0, prev7: 0 },
      { product: 'd1', mtd: 48.4523, projected: 90, last7: 0, prev7: 0 },
      { product: 'bunny', mtd: 5, projected: 9, last7: 0, prev7: 0 },
    ] as never;
    const out = withCloudflareLines(products, [
      { key: 'd1_rows_read', listCost: 40.11 },
      { key: 'd1_rows_written', listCost: 8.33 },
      { key: 'workers_requests', listCost: 60.2 },
      { key: 'workers_cpu_ms', listCost: 0.81 },
    ]);
    assert.deepEqual(out.map((p: { product: string; mtd: number }) => [p.product, p.mtd]), [['workers', 61.01], ['d1', 48.44], ['bunny', 5]]);
  });

  it('splits cents by largest remainder, adding up exactly', () => {
    const out = apportionCents(100, new Map([['a', 1], ['b', 1], ['c', 1]]));
    assert.deepEqual([...out.values()], [34, 33, 33]);
    assert.equal([...apportionCents(2601, new Map([['x', 26.006]]))][0]![1], 2601, 'a lone resource is its product, to the cent');
    assert.deepEqual([...apportionCents(5, new Map([['a', 0], ['b', 0]]))].map(([, c]) => c), [3, 2]);
  });

  it('a product\'s resources add up to it every day, and environments are the sums of their rows', () => {
    const now = new Date('2026-11-21T12:00:00Z');
    const rd = (day: string, id: string, kind: string, env: string, cost: number) => ({ day, resource_id: id, kind, env, name: id, cost }) as never;
    const days = [
      rd('2026-11-05', 'r2:videos', 'r2', 'production', 26.006),
      rd('2026-11-05', 'w:p', 'worker', 'production', 20.004),
      rd('2026-11-05', 'w:q', 'worker', 'qa', 20.004),
      rd('2026-11-05', 'w:s', 'worker', 'stage', 0.546),
      rd('2026-10-31', 'w:p', 'worker', 'production', 9), // last month: not this month's cents
    ];
    const lines = new Map([
      ['r2_storage_gb', new Map([['2026-11-05', 2600]])],
      ['workers_requests', new Map([['2026-11-05', 4000]])],
      ['workers_cpu_ms', new Map([['2026-11-05', 55]])],
      ['kv_reads', new Map([['2026-11-05', 7]])], // no KV resource that day: account-wide
    ]) as never;
    const { rows, envDays } = resourceDayCents(days, lines, now);
    assert.equal(rows.get('r2:videos')!.usd, 26, 'the only R2 resource equals R2, not a cent more');
    assert.equal(Math.round(['w:p', 'w:q', 'w:s'].reduce((a, id) => a + rows.get(id)!.usd, 0) * 100), 4055);
    assert.equal(rows.get('w:s')!.usd, 0.55, 'a small resource keeps its own rounding');
    assert.equal(rows.get('account:kv')!.usd, 0.07);
    assert.equal(envDays.get('stage')!.get('2026-11-05'), 55);
    // By kind: the same cents, so an env's kinds add up to its day exactly; account-wide KV goes with production
    const { kindDays } = resourceDayCents(days, lines, now);
    const k = trendByKind(days, ['2026-10-31', '2026-11-05'], kindDays);
    for (const e of ['production', 'stage', 'qa'] as const) {
      const shown = (envDays.get(e)?.get('2026-11-05') ?? 0) + (e === 'production' ? envDays.get('account')?.get('2026-11-05') ?? 0 : 0);
      assert.equal(Math.round(k[e].reduce((sum, x) => sum + x.values[1]! * 100, 0)), shown, `${e} kinds = ${e} day`);
    }
    assert.equal(k.production.find((x) => x.key === 'r2')!.values[1], 26);
    assert.equal(k.production.find((x) => x.key === 'kv')!.values[1], 0.07);
    assert.equal(k.production.find((x) => x.key === 'worker')!.values[0], 9, 'last month from the raw rows');
    assert.equal(Math.round(k.all.reduce((sum, x) => sum + x.values[1]! * 100, 0)), 2600 + 4055 + 7);
    const products = [{ product: 'r2', mtd: 26, projected: 0, last7: 0, prev7: 0 }, { product: 'workers', mtd: 40.55, projected: 0, last7: 0, prev7: 0 }, { product: 'kv', mtd: 0.07, projected: 0, last7: 0, prev7: 0 }, { product: 'containers', mtd: 8.7, projected: 0, last7: 0, prev7: 0 }, { product: 'bunny', mtd: 30, projected: 0, last7: 0, prev7: 0 }] as never[];
    const envs = envsFromRows(rows, products as never, [], 'none', now);
    assert.equal(Math.round((envs.production! - rows.get('r2:videos')!.usd - rows.get('w:p')!.usd - 8.7) * 100), 0, 'production = its rows + Containers');
    assert.equal(envs.qa, rows.get('w:q')!.usd);
    assert.equal(Math.round(envs.account! * 100), 3007);
    assert.equal(Math.round(Object.values(envs).reduce((a, b) => a + b, 0) * 100), Math.round((26 + 40.55 + 0.07 + 8.7 + 30) * 100));
  });

  it('a day is split with each resource rounded on its own; the largest takes the rest, never below zero', () => {
    assert.deepEqual([...splitDayCents(103, new Map([['big', 1.004], ['s1', 0.004], ['s2', 0.006]]))], [['big', 102], ['s1', 0], ['s2', 1]]);
    assert.deepEqual([...splitDayCents(98, new Map([['big', 1.004], ['s1', 0.004], ['s2', 0.006]]))], [['big', 97], ['s1', 0], ['s2', 1]]);
    // The largest would go negative: largest remainder instead, still adding up
    const lr = splitDayCents(1, new Map([['a', 0.02], ['b', 0.02]]));
    assert.equal([...lr.values()].reduce((a, b) => a + b, 0), 1);
  });

  it('through a day of hourly collections no line, product, resource or environment steps back, and the chart\'s month is the month to date', () => {
    // Production grows fast, stage barely: the case where shares of a rounded total once took a cent back
    const rates: Record<string, { env: string; reqs: number }> = { 'w:prod': { env: 'production', reqs: 9_100_000 }, 'w:api': { env: 'production', reqs: 2_700_000 }, 'w:stage': { env: 'stage', reqs: 1_366_000 }, 'w:qa': { env: 'qa', reqs: 33_000 } };
    const listOf = (reqs: number) => billLine('workers_requests', reqs).listCost;
    let prev: Record<string, number> | null = null;
    for (let minutes = 30; minutes <= 24 * 60 - 30; minutes += 10) {
      const now = new Date(Date.parse('2026-11-21T00:00:00Z') + minutes * 60_000);
      const part = minutes / 1440;
      const resourceDays: never[] = [];
      const meterDays = new Map<string, Record<string, number>>();
      for (const day of ['2026-11-19', '2026-11-20', '2026-11-21']) {
        const share = day === '2026-11-21' ? part : 1;
        let total = 0;
        for (const [id, r] of Object.entries(rates)) {
          const reqs = Math.round(r.reqs * share);
          total += reqs;
          resourceDays.push({ day, resource_id: id, kind: 'worker', env: r.env, name: id, cost: listOf(reqs) } as never);
        }
        meterDays.set(day, { workers_requests: total, r2_storage_gb: 26 });
      }
      const cents = lineDayCents(meterDays as never, now);
      const { rows, envDays } = resourceDayCents(resourceDays, cents, now);
      const line = [...cents.get('workers_requests')!.values()].reduce((a, b) => a + b, 0);
      const storage = [...cents.get('r2_storage_gb')!.values()].reduce((a, b) => a + b, 0);
      const fig: Record<string, number> = { line, storage };
      for (const [id, r] of rows) fig[id] = Math.round(r.usd * 100);
      for (const [env, m] of envDays) fig[`env:${env}`] = [...m.values()].reduce((a, b) => a + b, 0);
      assert.equal(Object.keys(rates).reduce((a, id) => a + fig[id]!, 0), line, 'resources = the product');
      if (prev) for (const [k, v] of Object.entries(fig)) assert.ok(v >= (prev[k] ?? 0), `${k} stepped back at ${now.toISOString()}: ${prev[k]} → ${v}`);
      prev = fig;
    }
  });

  it('storage counts today only for the part the data covers', () => {
    const now = new Date('2026-11-21T21:00:00Z');
    const days = new Map([['2026-11-20', { r2_storage_gb: 3000 }], ['2026-11-21', { r2_storage_gb: 3000 }]]) as never;
    const full = lineDayCents(days, now).get('r2_storage_gb')!;
    const early = lineDayCents(days, now, new Date('2026-11-21T15:00:00Z')).get('r2_storage_gb')!;
    assert.equal(full.get('2026-11-20'), early.get('2026-11-20'), 'a past day is fixed');
    assert.ok(early.get('2026-11-21')! < full.get('2026-11-21')!, 'a collection that stopped earlier counts less of today');
  });

  it('a Cloudflare product\'s weekly change is the sum of its resources\' changes, to the cent', () => {
    const now = new Date('2026-11-21T12:00:00Z');
    const days: never[] = [];
    // Four D1 databases whose daily costs round differently: the product must not drift a cent
    const costs: Record<string, [number, number]> = { 'd1:a': [0.2286, 0.0001], 'd1:b': [0.0586, 0.0001], 'd1:c': [0.0014, 2.3628], 'd1:d': [0.0011, 0.0097] };
    for (const [id, [lastDay, prevDay]] of Object.entries(costs)) {
      for (let i = 1; i <= 14; i++) {
        const day = `2026-11-${String(21 - i).padStart(2, '0')}`;
        days.push({ day, resource_id: id, kind: 'd1', env: 'production', name: id, cost: i <= 7 ? lastDay : prevDay } as never);
      }
    }
    const products = productLines(days, { bunny: [], containers: [], ai: [], resend: [] }, now);
    const d1 = products.find((p) => p.product === 'd1')!;
    const movers = topMovers(days, products, now, 100);
    const change = [...movers.up, ...movers.down].filter((m) => m.product === 'd1').reduce((sum, m) => sum + Math.round(m.change * 100), 0);
    assert.equal(Math.round((d1.last7 - d1.prev7) * 100), change);
  });

  it('"Data as of" is the last collection that read Cloudflare, not a later refused one', async () => {
    const db = costsD1();
    const run = (id: string, at: string, status: string, detail: object) =>
      db.prepare("INSERT INTO collector_runs (id, kind, started_at, finished_at, status, detail) VALUES (?, 'hourly', ?, ?, ?, ?)").bind(id, at, at, status, JSON.stringify(detail)).run();
    await run('ok1', '2026-11-21T06:05:00Z', 'ok', {});
    await run('ref1', '2026-11-21T09:05:00Z', 'partial', { errors: ['Authentication error (10000)'] });
    await run('ref2', '2026-11-21T10:05:00Z', 'failed', { error: 'Cloudflare GraphQL returned no data: not authorized for that account' });
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, new Date('2026-11-21T11:00:00Z'));
    assert.equal(d.dataAsOf, '2026-11-21T06:05:00Z');
    assert.equal(d.collector.analytics?.state, 'refused');
  });
});

/**
 * AUN cost-containers: every line of the 2026-12-01 bill on Costs. Containers (CPU, memory, disk,
 * egress per region) and Workers AI Neurons are lines of the Cloudflare bill, billed after the
 * account's included usage; the whole account's billable usage (Billing Read) shows beside ours.
 */
describe('containers, Workers AI and the whole account on Costs', () => {
  const NOW = new Date('2026-12-01T21:40:00Z');
  const LAST = new Date('2026-11-30T21:40:00Z');

  async function seedContainers(db: D1Database, month = '2026-11', days = 30) {
    // The bill's month: 1.6775M vCPU-s, 6.586M GiB-s, 10.98M GB-s, 441.34 GB + 42.74 GB egress, spread over production and QA
    for (let d = 1; d <= days; d++) {
      const day = `${month}-${String(d).padStart(2, '0')}`;
      const put = (app: string, env: string, share: number) =>
        db.prepare(
          `INSERT INTO container_usage_daily (day, app, env, vcpu_s, memory_gib_s, disk_gb_s, egress_na_eu_gb, egress_oc_kr_tw_gb, egress_other_gb, cost_usd, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'x')`,
        ).bind(day, app, env, (1_677_500 / days) * share, (6_586_000 / days) * share, (10.98e6 / days) * share, (441.34 / days) * share, (42.74 / days) * share, 1.8 * share).run();
      await put('al-ummah-media-transcoder', 'production', 0.75);
      await put('al-ummah-media-transcoder-qa', 'qa', 0.25);
    }
  }

  it('containers are billed lines after the account’s included seconds, and their own budget part (not counted twice)', async () => {
    const db = costsD1();
    await seedContainers(db);
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST);
    const line = (k: string) => d.cloudflare.lines.find((l) => l.key === k)!;
    // The bill's three Containers charges: $33.10, $16.24, $0.72 (25 GiB-h, 375 vCPU-min, 200 GB-h included)
    assert.ok(Math.abs(line('containers_vcpu_s').used - 1_677_500) < 1e-3);
    assert.equal(line('containers_vcpu_s').cost, 33.1);
    assert.equal(line('containers_memory_gib_s').cost, 16.24);
    assert.equal(line('containers_disk_gb_s').cost, 0.72);
    assert.equal(line('containers_vcpu_s').included, 22_500);
    // Egress within its free 1 TB / 500 GB: listed at $0.00 with how far through the allowance it is
    assert.equal(line('containers_egress_na_eu_gb').cost, 0);
    assert.ok(Math.abs(line('containers_egress_na_eu_gb').used - 441.34) < 1e-6);
    assert.equal(line('containers_egress_na_eu_gb').included, 1000);
    assert.equal(line('containers_egress_other_gb').included, 500);
    // The budget's containers part is the billed figure; the Cloudflare part leaves containers out
    assert.equal(d.budget.parts.containers.mtd, 50.06);
    assert.equal(d.budget.parts.cloudflare.mtd, 0);
    // Per application and env, at list price
    assert.deepEqual(d.containers.apps.map((a) => `${a.app}:${a.env}`), ['al-ummah-media-transcoder:production', 'al-ummah-media-transcoder-qa:qa']);
    assert.ok(Math.abs(d.containers.apps[0]!.egressGb.na_eu - 441.34 * 0.75) < 1e-6);
    // At list price, split by each app's own cost (3:1 here) so the apps add up to the Containers lines to the cent
    const containersList = d.cloudflare.lines.filter((l) => l.key.startsWith('containers_')).reduce((a, l) => a + l.listCost, 0);
    assert.equal(d.containers.apps[0]!.listUsd, Math.round(containersList * 75) / 100);
    assert.equal(Math.round((d.containers.apps[0]!.listUsd + d.containers.apps[1]!.listUsd) * 100), Math.round(containersList * 100));
  });

  it('containers count once: per env on Environments, once on the daily chart, in the forecast and in the idle month', async () => {
    const db = costsD1();
    await seedContainers(db);
    // The env totals the collector writes beside the per-app rows (cost_product_daily, list price)
    for (let d = 1; d <= 30; d++) {
      for (const [env, share] of [['production', 0.75], ['qa', 0.25]] as const) {
        await db.prepare("INSERT INTO cost_product_daily (day, env, product, quantity, unit, cost_usd, source, updated_at) VALUES (?, ?, 'containers', 1, 'vCPU-s', ?, 'cloudflare-graphql', 'x')").bind(`2026-11-${String(d).padStart(2, '0')}`, env, 1.8 * share).run();
      }
    }
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST);
    const containers = d.products.find((p) => p.product === 'containers')!.mtd;
    // Environments: the containers product split by env from its own rows, none of it account-wide
    assert.ok(Math.abs(d.envs.production! - containers * 0.75) <= 0.01, JSON.stringify(d.envs));
    assert.ok(Math.abs(d.envs.qa! - containers * 0.25) <= 0.01, JSON.stringify(d.envs));
    assert.ok(d.envs.account! < 10, `account-wide is only the plan, not the containers: ${JSON.stringify(d.envs)}`);
    // The per-app list prices add up to the containers product to the cent
    assert.equal(Math.round(d.containers.apps.reduce((a, x) => a + x.listUsd, 0) * 100), Math.round(containers * 100));
    // The daily chart draws containers in their own series only, not again under production
    const sum = (key: string) => d.trend.series.find((x) => x.key === key)!.values.reduce((a, b) => a + b, 0);
    assert.equal(Math.round(sum('production') * 100), 0);
    assert.ok(sum('containers') > 50);
    // Forecast: the billed containers once (~$50 + the $5 plan), not also their list-price days (~$110)
    assert.ok(d.forecast.linear > 50 && d.forecast.linear < 60, String(d.forecast.linear));
    // Idle month: containers are their own idle part, billed after the allowance like their budget
    // part (so never above the month-end figure); the Cloudflare part does not bill them again
    assert.equal(d.idle.parts.cloudflare, 0);
    assert.ok(d.idle.parts.containers > 40 && d.idle.parts.containers <= d.budget.parts.containers.projected + 0.01, JSON.stringify(d.idle.parts));
    assert.equal(d.idle.monthlyUsd, Math.round(Object.values(d.idle.parts).reduce((a, b) => a + b, 0) * 100) / 100);
  });

  it('every meter of the bill is listed, the $0.00 ones too, and the new Durable Objects lines are fed', async () => {
    const db = costsD1();
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, requests, reads, writes, deletes, rows_read, rows_written, gb_seconds, cost_usd, updated_at) VALUES ('2026-11-30', 'do:videos:RealtimeHub', 'do', 'production', 'RealtimeHub', 741870, 1062390, 357690, 25970, 192020, 149350, 92450, 0.2, 'x')").run();
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, requests, image_transforms, cost_usd, updated_at) VALUES ('2026-11-30', 'worker:al-ummah-now-production', 'worker', 'production', 'al-ummah-now-production', 10, 19, 0.01, 'x')").run();
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST);
    const keys = d.cloudflare.lines.map((l) => l.key);
    for (const k of Object.keys(CF_METERS)) assert.ok(keys.includes(k as never), k);
    const line = (k: string) => d.cloudflare.lines.find((l) => l.key === k)!;
    assert.equal(line('do_storage_deletes').used, 25_970);
    assert.equal(line('do_rows_read').used, 192_020);
    assert.equal(line('do_rows_written').used, 149_350);
    assert.equal(line('do_storage_reads').cost, 0.2);
    assert.equal(line('images_transformations').used, 19);
    assert.equal(line('images_transformations').source, 'measured');
    assert.equal(line('artifacts_operations').source, 'none');
  });

  it('Workers AI Neurons come from what our code ran, billed per day past 10,000 a day, as the ai budget part', async () => {
    const db = costsD1();
    const reports = sqliteD1();
    await reports.prepare("INSERT INTO ai_usage_daily (day, model, feature, calls, neurons, usd) VALUES ('2026-11-29', '@cf/openai/whisper', 'captions', 3, 60000, 0.66), ('2026-11-30', '@cf/meta/llama', 'categorize', 2, 5000, 0.055)").run();
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: reports } as never, LAST);
    const ai = d.cloudflare.lines.find((l) => l.key === 'workers_ai_neurons')!;
    assert.equal(ai.used, 65_000);
    assert.equal(ai.perDay, true);
    assert.equal(ai.included, 300_000);
    // 65K in the month is far under 300K, but the 29th used 60K: 50K past that day's 10K bills $0.55
    assert.equal(ai.cost, 0.55);
    assert.equal(d.budget.parts.ai.mtd, 0.55);
  });

  it('the whole account beside ours, when the token reads billing; plainly says so when it does not', async () => {
    const db = costsD1();
    await seedContainers(db);
    const none = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST);
    assert.equal(none.cloudflare.account.access, 'unknown');
    assert.ok(none.cloudflare.lines.every((l) => l.account === null));
    await db.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('account_usage', ?, 'x')").bind(JSON.stringify({ access: 'no_billing_read', at: '2026-11-30T21:10:00Z' })).run();
    assert.equal((await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST)).cloudflare.account.access, 'no_billing_read');
    await db.prepare("UPDATE cost_settings SET value = ? WHERE key = 'account_usage'").bind(JSON.stringify({ access: 'unavailable', at: '2026-11-30T21:10:00Z' })).run();
    assert.equal((await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST)).cloudflare.account.access, 'unavailable');
    await db.prepare("UPDATE cost_settings SET value = ? WHERE key = 'account_usage'").bind(JSON.stringify({ access: 'ok', at: '2026-11-30T21:10:00Z' })).run();
    const put = (day: string, id: string, name: string, meter: string | null, q: number, unit: string | null = null) =>
      db.prepare("INSERT INTO cf_account_usage_daily (day, metric_id, metric_name, meter, quantity, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x')").bind(day, id, name, meter, q, unit).run();
    await put('2026-11-10', 'm1', 'Container Egress, North America + Europe', 'containers_egress_na_eu_gb', 300);
    await put('2026-11-20', 'm1', 'Container Egress, North America + Europe', 'containers_egress_na_eu_gb', 145);
    await put('2026-11-20', 'm2', 'Browser Run', 'browser_hours', 1.4);
    await put('2026-11-20', 'm3', 'Stream Minutes Delivered', null, 30, 'Minutes');
    await put('2026-11-19', 'm4', 'Regular Twitch Neurons', 'workers_ai_neurons', 60_000);
    await put('2026-11-20', 'm4', 'Regular Twitch Neurons', 'workers_ai_neurons', 5_000);
    await put('2026-10-31', 'm1', 'Container Egress, North America + Europe', 'containers_egress_na_eu_gb', 999);
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, LAST);
    const egress = d.cloudflare.lines.find((l) => l.key === 'containers_egress_na_eu_gb')!;
    // The month's account total, last month left out; ours 441.34, other projects 3.66 GB
    assert.equal(egress.account, 445);
    assert.equal(d.cloudflare.lines.find((l) => l.key === 'browser_hours')!.account, 1.4);
    assert.deepEqual(d.cloudflare.account.daily?.workers_ai_neurons, [60_000, 5_000]);
    // A meter Cloudflare reported nothing for reads as 0 for the account, not unknown
    assert.equal(d.cloudflare.lines.find((l) => l.key === 'kv_reads')!.account, 0);
    assert.deepEqual(d.cloudflare.account.other, [{ name: 'Stream Minutes Delivered', quantity: 30, unit: 'Minutes' }]);
  });

  it('a free allowance 80% used, or projected to bill, opens one alert per meter and period, keyed by its reason', () => {
    const lines = [
      { key: 'containers_egress_na_eu_gb' as const, used: 850, included: 1000, projectedCost: 0, account: true, billed: true },
      { key: 'kv_reads' as const, used: 1.09e6, included: 10e6, projectedCost: 0, account: true, billed: true },
      { key: 'do_requests' as const, used: 741_870, included: 1e6, projectedCost: 0.15, account: false, billed: true },
      { key: 'workers_cpu_ms' as const, used: 100e6, included: 30e6, projectedCost: 1.42, account: true, billed: true },
      { key: 'analytics_engine_writes' as const, used: 9e6, included: 10e6, projectedCost: 0, account: true, billed: false },
    ];
    const alerts = allowanceAlerts(lines, '2026-11-23', brandOf());
    assert.deepEqual(alerts.map((a) => a.key), ['ops-cost:allowance:2026-11-23:containers_egress_na_eu_gb', 'ops-cost:allowance-projected:2026-11-23:do_requests']);
    assert.equal(alerts[0]!.kind, 'budget');
    assert.equal(alerts[0]!.data.type, 'allowance');
    assert.equal(alerts[0]!.title, 'Free allowance 85% used: Containers egress, North America and Europe');
    assert.equal(alerts[0]!.message, 'Containers egress, North America and Europe: 850 GB of the included 1,000 GB used since 2026-11-23 (whole account). Projected to bill $0.00 by the end of the period');
    assert.equal(alerts[1]!.title, 'Free allowance projected to run out: Durable Objects requests');
    assert.equal(alerts[1]!.message, 'Durable Objects requests: 741,870 of the included 1,000,000 used since 2026-11-23 (Al Ummah Now only). Projected to bill $0.15 by the end of the period');
    // Both open the Cloudflare tab, and the stored text is not redacted
    for (const a of alerts) {
      const event = alertEvent(a, 'production', new Date('2026-12-01T00:00:00Z'))!;
      assert.equal(event.action?.itemUrl, '/costs/cloudflare');
      assert.equal(event.action?.title, a.title);
      assert.equal(event.message, a.message);
    }
  });

  /** The account's bill as the Analytics fallback reads it: the period from 23 December, used so far. */
  const cpuBill = (through: string, used: number) => ({
    start: '2026-12-23T00:00:00.000Z', end: '2027-01-23T00:00:00.000Z', through, currency: null, analyticsCycleDay: 23,
    lines: [{ id: 'workers_cpu_ms', name: 'Workers CPU time', meter: 'workers_cpu_ms' as const, used, unit: 'Milliseconds', billable: null, pricingUnit: null, cost: null }],
  });
  const putBill = (db: ReturnType<typeof costsD1>, bill: unknown) =>
    db.prepare("INSERT OR REPLACE INTO cost_settings (key, value, updated_at) VALUES ('account_usage', ?, 'x')").bind(JSON.stringify({ access: 'no_billing_read', bill })).run();
  const recorder = () => {
    const reported: string[] = [];
    const resolved: string[] = [];
    const sink: AlertSink = { report: async (events) => void reported.push(...events.map((e) => e.action!.key)), resolve: async (keys) => void resolved.push(...keys) };
    return { reported, resolved, sink };
  };
  const CPU_USE = 'ops-cost:allowance:2026-12-23:workers_cpu_ms';
  const CPU_PROJECTED = 'ops-cost:allowance-projected:2026-12-23:workers_cpu_ms';

  it('minutes into a period are not projected: no alert, and the open false one resolves on the next tick (prod 2026-12-23)', async () => {
    // 0.14% used ten minutes in, which scaled to a $2.84 bill
    const bill = cpuBill('2026-12-23T00:10:30.000Z', 40_620.052);
    assert.equal(accountAllowanceLines(bill)[0]!.projectedCost, null);
    const db = costsD1();
    await putBill(db, bill);
    await db.prepare('INSERT INTO ops_cost_alerts (key, value, opened_at, last_seen_at) VALUES (?, 0, ?, ?)').bind(CPU_USE, 'x', 'x').run();
    const { reported, resolved, sink } = recorder();
    const now = new Date('2026-12-23T01:20:00Z');
    assert.deepEqual(await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' }, sink, now), { opened: 0, resolved: 1 });
    assert.deepEqual([reported, resolved], [[], [CPU_USE]]);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM ops_cost_alerts').first<{ n: number }>())!.n, 0);
  });

  it('projects from PROJECTION_MIN_DAYS on, by the measured cutoff and not the clock', () => {
    const at = (days: number) => new Date(Date.parse('2026-12-23T00:00:00Z') + days * 86_400_000).toISOString();
    assert.equal(accountAllowanceLines(cpuBill(at(PROJECTION_MIN_DAYS - 0.01), 10e6))[0]!.projectedCost, null);
    // 10M ms in 7 of 31 days → 44.3M: 14.3M past the 30M, 15 whole millions × $0.02
    assert.equal(accountAllowanceLines(cpuBill(at(PROJECTION_MIN_DAYS), 10e6))[0]!.projectedCost, 0.3);
    assert.equal(accountAllowanceLines(cpuBill(at(PROJECTION_MIN_DAYS), 5e6))[0]!.projectedCost, 0);
  });

  it('80% really used alerts on the first day; a projection alert gives way to it and both resolve when the period turns', async () => {
    const env = { ENVIRONMENT: 'production' };
    const early = costsD1();
    await putBill(early, cpuBill('2026-12-23T06:00:00.000Z', 25e6));
    const first = recorder();
    await syncCostAlerts({ COSTS_DB: early, ...env }, first.sink, new Date('2026-12-23T06:10:00Z'));
    assert.deepEqual(first.reported, [CPU_USE]);

    const db = costsD1();
    const { reported, resolved, sink } = recorder();
    await putBill(db, cpuBill('2027-01-02T00:00:00.000Z', 15e6));
    await syncCostAlerts({ COSTS_DB: db, ...env }, sink, new Date('2027-01-02T00:10:00Z'));
    assert.deepEqual(reported, [CPU_PROJECTED]);
    // A bill that cannot be read says nothing about the allowance: the alert stays
    await putBill(db, undefined);
    await syncCostAlerts({ COSTS_DB: db, ...env }, sink, new Date('2027-01-05T00:10:00Z'));
    assert.deepEqual(resolved, []);
    await putBill(db, cpuBill('2027-01-08T00:00:00.000Z', 25e6));
    await syncCostAlerts({ COSTS_DB: db, ...env }, sink, new Date('2027-01-08T00:10:00Z'));
    assert.deepEqual([reported, resolved], [[CPU_PROJECTED, CPU_USE], [CPU_PROJECTED]]);
    const next = { ...cpuBill('2027-01-23T00:10:00.000Z', 50_000), start: '2027-01-23T00:00:00.000Z', end: '2027-02-23T00:00:00.000Z' };
    await putBill(db, next);
    await syncCostAlerts({ COSTS_DB: db, ...env }, sink, new Date('2027-01-23T00:20:00Z'));
    assert.deepEqual(resolved, [CPU_PROJECTED, CPU_USE]);
  });

  it('a busy first minutes of a month: the budget projection carries the last 7 days, and the month’s own pace waits', async () => {
    const db = costsD1();
    const day = (d: string, cost: number) => db.prepare("INSERT INTO cost_product_daily (day, env, product, quantity, unit, cost_usd, source, updated_at) VALUES (?, 'account', 'bunny', 1, 'x', ?, 'x', 'x')").bind(d, cost).run();
    for (let d = 24; d <= 30; d++) await day(`2026-11-${d}`, 1);
    await day('2026-12-01', 0.5);
    const early = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, new Date('2026-12-01T00:10:00Z'));
    assert.equal(early.forecast.linear, null);
    // $0.50 so far and $1 a day for the 31 days left, not $0.50 × 4,464
    assert.ok(Math.abs(early.budget.parts.bunny.projected - 31.5) < 0.02, String(early.budget.parts.bunny.projected));
    const later = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, new Date('2026-12-08T00:00:00Z'));
    assert.equal(typeof later.forecast.linear, 'number');
  });

  it('uses the account billing window and its measured cutoff for Workers request alerts', async () => {
    const db = costsD1();
    const now = new Date('2026-12-05T00:00:00Z');
    const start = '2026-11-20T00:00:00Z';
    const bill = {
      start, end: '2026-12-20T00:00:00Z', through: now.toISOString(), currency: 'USD',
      lines: [{ id: 'requests', name: 'Workers Standard Requests', meter: 'workers_requests', used: 7_000_000, unit: 'Requests', billable: 0, pricingUnit: 'Requests', cost: 0 }],
    };
    await db.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('account_usage', ?, ?)").bind(JSON.stringify({ access: 'ok', at: now.toISOString(), bill }), now.toISOString()).run();
    const sink: AlertSink = { report: async () => undefined, resolve: async () => undefined };
    const fresh: CostAlert[] = [];
    await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' }, sink, now, async (alerts) => { fresh.push(...alerts); });
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0]!.key, 'ops-cost:allowance-projected:2026-11-20:workers_requests');
    assert.deepEqual(fresh[0]!.data, { type: 'allowance', basis: 'projection', month: '2026-11-20', meter: 'workers_requests', used: 7_000_000, included: 10_000_000, share: 0.7, projectedCost: 1.2, account: true });
  });

  it('uses the fallback snapshot for allowance alerts only while its cycle setting matches', async () => {
    const db = costsD1();
    const now = new Date('2026-12-05T00:00:00Z');
    const bill = {
      start: '2026-11-23T00:00:00Z', end: '2026-12-23T00:00:00Z', through: now.toISOString(),
      currency: null, analyticsCycleDay: 23,
      lines: [{ id: 'workers_requests', name: 'Workers requests', meter: 'workers_requests', used: 8_000_000, unit: 'Requests', billable: null, pricingUnit: null, cost: null }],
    };
    await db.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('account_usage', ?, ?)").bind(JSON.stringify({ access: 'no_billing_read', at: now.toISOString(), bill }), now.toISOString()).run();
    const edited = costsD1();
    await edited.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('account_usage', ?, ?), ('alerts', ?, ?)")
      .bind(JSON.stringify({ access: 'no_billing_read', bill }), now.toISOString(), JSON.stringify({ billingCycleStartDay: 25 }), now.toISOString()).run();
    const sink: AlertSink = { report: async () => undefined, resolve: async () => undefined };
    const fresh: CostAlert[] = [];
    await syncCostAlerts({ COSTS_DB: db, ENVIRONMENT: 'production' }, sink, now, async (alerts) => { fresh.push(...alerts); });
    assert.equal(fresh[0]?.key, 'ops-cost:allowance:2026-11-23:workers_requests');
    assert.equal(fresh[0]?.data.type === 'allowance' && fresh[0].data.analytics, true);
    assert.equal((await syncCostAlerts({ COSTS_DB: edited, ENVIRONMENT: 'production' }, sink, now)).opened, 0);
  });

  it('the allowance email names the line in each language, Arabic numbers never grouped', () => {
    const payload = { type: 'allowance' as const, basis: 'use' as const, month: '2026-11', meter: 'containers_egress_na_eu_gb' as const, used: 1234.5, included: 1000 * 2, share: 0.6172, projectedCost: 0, account: true };
    const en = renderCostEmail({ brand: brandOf(), to: 'a@example.com', locale: 'en', payload });
    assert.match(en.subject, /61% of the free Containers egress, North America and Europe used/);
    assert.match(en.text, /whole Cloudflare account/);
    const ar = renderCostEmail({ brand: brandOf(), to: 'a@example.com', locale: 'ar', payload });
    assert.match(ar.subject, /بيانات الحاويات الصادرة، أمريكا الشمالية وأوروبا/);
    assert.ok(ar.text.includes('١٢٣٤٫٥'), ar.text);
    assert.ok(!/[٬,]\d|٬/.test(ar.text.replace(/[A-Za-z@.:/]+/g, '')), 'no grouping in Arabic');
    assert.ok(en.text.includes('1,234.5\u00a0GB') && ar.text.includes('١٢٣٤٫٥\u00a0غيغابايت'), 'amounts carry their unit');
    // A projection says so, never "0% used"; real use too early to project says that
    const projected = { ...payload, basis: 'projection' as const, meter: 'workers_cpu_ms' as const, used: 15_000_000.4, included: 30e6, share: 0.5, projectedCost: 0.34 };
    const mail = (locale: 'en' | 'ar', p: Parameters<typeof renderCostEmail>[0]['payload']) => renderCostEmail({ brand: brandOf(), to: 'a@example.com', locale, payload: p });
    assert.match(mail('en', projected).subject, /the free Workers CPU time is projected to run out/);
    assert.doesNotMatch(mail('en', projected).subject, /%/);
    assert.ok(mail('en', projected).text.includes('15,000,000\u00a0ms'));
    assert.match(mail('ar', projected).subject, /يُتوقع نفاد الحصة المجانية لبند وقت معالج Workers/);
    assert.ok(mail('ar', projected).text.includes('١٥٠٠٠٠٠٠\u00a0مللي\u00a0ثانية'));
    assert.ok(mail('en', { ...payload, projectedCost: null }).text.includes('Too early in the period to say'));
    assert.ok(mail('ar', { ...payload, projectedCost: null }).text.includes('لم يمضِ من الدورة ما يكفي لتوقّعها'));
  });

  it('the token test treats Billing Read as optional: without it the token still passes, and says what the account totals need', async () => {
    const r = await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch({ deny: ['billing'] }));
    assert.equal(r.ok, true);
    assert.equal(r.code, 'cf_ok_no_billing');
    assert.match(r.message, /Billing > Read/);
    assert.equal((await testCloudflare(CF_TOKEN, 'acc', cloudflareFetch({ deny: ['billing', 'containers'] }))).code, 'cf_partial');
  });

  it('a transcoder’s spend jump is caught like any other driver', async () => {
    const db = costsD1();
    for (let d = 20; d <= 30; d++) {
      const cost = d === 30 ? 25 : 1;
      await db.prepare("INSERT INTO container_usage_daily (day, app, env, cost_usd, updated_at) VALUES (?, 'al-ummah-media-transcoder', 'production', ?, 'x')").bind(`2026-11-${d}`, cost).run();
    }
    const days = await loadContainerResourceDays({ COSTS_DB: db }, '2026-11-01');
    const spikes = findSpikes(days, NOW);
    assert.ok(spikes.some((s) => s.key === 'ops-cost:spike:production:container:al-ummah-media-transcoder' && s.cost === 25), JSON.stringify(spikes));
  });
});

describe('the old account\'s token (cloudflare_old)', () => {
  it('is tested against Cloudflare for the old account only, never sent to another provider', async () => {
    const hosts: string[] = [];
    const f = (async (input: string | URL) => {
      const url = String(input);
      hosts.push(new URL(url).host);
      if (url.endsWith('/tokens/verify')) return Response.json({ success: true, result: { status: 'active' } });
      if (url.endsWith('/graphql')) return Response.json({ data: { viewer: { accounts: [{ w: [] }] } } });
      assert.ok(url.includes('/accounts/0e4b6e7f9faf280c3c9bf95995edc64f/'), url);
      return Response.json({ success: true, result: [] });
    }) as typeof fetch;
    const r = await testValue({ REPORTS_DB: {} as never, CLOUDFLARE_ACCOUNT_ID: 'a07e4399d69a72b0953f1c71eee97359' }, 'cloudflare_old', 'cf-old-account-token-abcdefghijkl', f);
    assert.equal(r.ok, true);
    assert.deepEqual([...new Set(hosts)], ['api.cloudflare.com']);
  });
});

describe('vendor and Cloudflare rates (Costs → Settings → Rates)', () => {
  const NOW = new Date('2026-11-30T21:40:00Z');
  const body = async <T>(res: Response) => ((await res.json()) as { result: T }).result;

  it('admins (ops:read, media:manage) read the rates; only super admins change them; moderators get nothing', async () => {
    assert.equal((await setup(['Moderator']).req('/api/costs/rates')).status, 403);
    const admin = setup(['Admin']);
    const res = await admin.req('/api/costs/rates');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const view = await body<{ effective: Record<string, number>; defaults: Record<string, number>; defaultScheduled: { effectiveDate: string; rates: Record<string, number> }[]; setting: { overrides: object } }>(res);
    assert.equal(view.effective.workers_requests, 0.3);
    assert.equal(view.defaults.workers_paid_base_usd, 5);
    assert.deepEqual(view.defaultScheduled, [{ effectiveDate: '2027-03-15', rates: { r2_storage_gb: 0.0185 }, note: 'Cloudflare R2 Standard storage list price update' }]);
    assert.deepEqual(view.setting.overrides, {});
    assert.equal((await admin.req('/api/costs/rates', send('PUT', { overrides: { workers_requests: 1 } }))).status, 403);
  });

  it('a super admin\'s change is validated, stored, audited and mirrored to global_settings for api-videos', async () => {
    const owner = setup(['Super Admin']);
    const puts: { key: string; value: string }[] = [];
    (owner.env as Record<string, unknown>).global_settings = { put: async (key: string, value: string) => void puts.push({ key, value }) };
    const bad = await owner.req('/api/costs/rates', send('PUT', { overrides: { r2_storage_gb: -1 } }));
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, 'bad_request');
    assert.equal((await owner.req('/api/costs/rates', send('PUT', { overrides: { nope: 1 } }))).status, 400);
    assert.equal((await owner.req('/api/costs/rates', send('PUT', { scheduled: [{ effectiveDate: '2027-02-30', rates: { kv_reads: 1 } }] }))).status, 400);
    assert.equal(puts.length, 0);

    const input = { overrides: { workers_requests: 0.6 }, scheduled: [{ effectiveDate: '2027-01-01', rates: { r2_class_a: 5 }, note: 'Cloudflare notice' }] };
    const res = await owner.req('/api/costs/rates', send('PUT', input));
    assert.equal(res.status, 200);
    const view = await body<{ effective: Record<string, number>; setting: { overrides: object; updatedBy: string; updatedByName: string } }>(res);
    assert.equal(view.effective.workers_requests, 0.6);
    assert.equal(view.setting.updatedBy, 'admin-1');
    assert.equal(view.setting.updatedByName, 'Owner');
    const stored = await owner.env.COSTS_DB.prepare("SELECT value, updated_by FROM cost_settings WHERE key = 'rates'").first<{ value: string; updated_by: string }>();
    assert.deepEqual(JSON.parse(stored!.value).overrides, { workers_requests: 0.6 });
    assert.equal(stored!.updated_by, 'admin-1');
    const log = await owner.env.REPORTS_DB.prepare("SELECT key, old_value, new_value, actor_id FROM site_settings_log WHERE key = 'costs:rates'").all<{ key: string; old_value: string | null; new_value: string; actor_id: string }>();
    assert.equal(log.results?.length, 1);
    assert.equal(log.results![0]!.old_value, null);
    assert.deepEqual(JSON.parse(log.results![0]!.new_value).scheduled, input.scheduled);
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.key, 'ops/cost-rates.json');
    assert.deepEqual(JSON.parse(puts[0]!.value).overrides, { workers_requests: 0.6 });
    // GET reads the saved setting back
    assert.equal((await body<{ effective: Record<string, number> }>(await owner.req('/api/costs/rates'))).effective.workers_requests, 0.6);
  });

  it('a failed mirror never fails the save', async () => {
    const owner = setup(['Super Admin']);
    (owner.env as Record<string, unknown>).global_settings = { put: async () => { throw new Error('R2 down'); } };
    assert.equal((await owner.req('/api/costs/rates', send('PUT', { overrides: { kv_reads: 1 } }))).status, 200);
  });

  it('a rate change re-prices the billed estimate at once', async () => {
    const db = costsD1();
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, requests, cost_usd, updated_at) VALUES ('2026-11-29', 'worker:al-ummah-now-production', 'worker', 'production', 'al-ummah-now-production', 30000000, 9, 'x')").run();
    const before = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const line = (d: typeof before) => d.cloudflare.lines.find((l) => l.key === 'workers_requests')!;
    // 30M requests, 10M included: 20 × $0.30
    assert.equal(line(before).cost, 6);
    assert.equal(before.rates.effective.workers_requests, 0.3);
    await db.prepare("INSERT INTO cost_settings (key, value, updated_by, updated_at) VALUES ('rates', ?, 'admin-1', 'x')").bind(JSON.stringify({ overrides: { workers_requests: 0.5, workers_paid_base_usd: 7 }, scheduled: [] })).run();
    const after = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    assert.equal(line(after).cost, 10);
    assert.ok(Math.abs(line(after).listCost - 15) < 0.01, 'the list price follows too');
    assert.equal(after.cloudflare.billedMtd - before.cloudflare.billedMtd, 4);
    assert.equal(after.rates.effective.workers_requests, 0.5);
    assert.equal(after.rates.setting.overrides.workers_requests, 0.5);
  });

  it('the dashboard lists AI spend per feature, Short suggestions included; [] without records', async () => {
    const reports = sqliteD1();
    assert.deepEqual((await costsDashboard({ COSTS_DB: costsD1(), REPORTS_DB: reports } as never, NOW)).aiByFeature, []);
    await reports
      .prepare(
        "INSERT INTO ai_usage_daily (day, model, feature, calls, neurons, usd) VALUES ('2026-11-29', '@cf/meta/llama', 'shorts_suggest', 4, 20000, 0.22), ('2026-11-30', '@cf/meta/llama', 'shorts_suggest', 2, 10000, 0.11), ('2026-11-30', '@cf/openai/whisper', 'captions', 1, 3000, 0.033), ('2026-10-31', '@cf/meta/llama', 'shorts_suggest', 9, 90000, 0.99)",
      )
      .run();
    const d = await costsDashboard({ COSTS_DB: costsD1(), REPORTS_DB: reports } as never, NOW);
    assert.deepEqual(d.aiByFeature, [
      { feature: 'shorts_suggest', todayUsd: 0.11, mtdUsd: 0.33, todayNeurons: 10000, mtdNeurons: 30000, mtdCalls: 6 },
      { feature: 'captions', todayUsd: 0.033, mtdUsd: 0.033, todayNeurons: 3000, mtdNeurons: 3000, mtdCalls: 1 },
    ]);
    // No REPORTS_DB at all: none, never an error
    assert.deepEqual((await costsDashboard({ COSTS_DB: costsD1() } as never, NOW)).aiByFeature, []);
  });
});
