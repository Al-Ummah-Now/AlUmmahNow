/**
 * The Costs ledger (COSTS-ACCURACY): per-day billed lines with provenance, plan awareness, Workers
 * AI measured over our estimate (kept beside it), DeepL as its own vendor, quotas, "No access".
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { ledgerLinesFor, parseCostFilter, sumLedgerLines } from '@al-ummah/shared-types';
import costsRouter from '../src/routers/costs.router';
import { costsDashboard } from '../src/lib/costs';
import { mergePlansSetting, plansOf } from '../src/lib/costLedger';
import { sqliteD1 } from './d1-sqlite';
import type { D1Database } from '../src/lib/types';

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

const NOW = new Date('2026-12-06T12:00:00Z');
const NEW = 'a07e4399d69a72b0953f1c71eee97359';
const OLD = '0e4b6e7f9faf280c3c9bf95995edc64f';

async function seedWorkers(db: D1Database, days = 6) {
  for (let d = 1; d <= days; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    // 3M requests a day: 18M by the 6th, the allowance (10M) passes on the 4th (12M → 2M billable, $0.30 whole million)
    await db.prepare("INSERT INTO ops_daily (day, resource_id, kind, env, name, requests, cpu_ms, log_events, logpush_requests, cost_usd, updated_at) VALUES (?, 'worker:al-ummah-now-production', 'worker', 'production', 'al-ummah-now-production', 3000000, 0, 0, 0, 0.9, 'x')").bind(day).run();
  }
}

const source = (db: D1Database, s: string, account: string, day: string, state: string, extra: { credential?: string; reason?: string; permission?: string } = {}) =>
  db
    .prepare('INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, permission, detail, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
    .bind(s, account, day, state, extra.credential ?? null, extra.reason ?? null, extra.permission ?? null, `${day}T23:00:00Z`)
    .run();

describe('Costs ledger (COSTS-ACCURACY)', () => {
  it('bills a Cloudflare product per day as the month bills: the day it passes the allowance carries the whole unit, days add to the month', async () => {
    const db = costsD1();
    await seedWorkers(db);
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const w = d.ledger.lines.find((l) => l.id === 'workers')!;
    assert.deepEqual(
      w.days.map((x) => x.usd),
      // 3M, 6M, 9M: inside 10M; 12M: 2M past → 2 units $0.60; 15M → 5 units $1.50 (+0.90); 18M → 8 units $2.40 (+0.90)
      [0, 0, 0, 0.6, 0.9, 0.9],
    );
    assert.equal(w.mtd, 2.4);
    assert.equal(w.today, 0.9);
    // No collector rows yet: Cloudflare's figures, not final
    assert.ok(w.days.every((x) => x.provenance === 'measured' && !x.complete));
    const req = w.meters.find((m) => m.key === 'workers_requests')!;
    assert.deepEqual({ used: req.used, included: req.included, period: req.period, overage: req.overage }, { used: 18e6, included: 10e6, period: 'month', overage: 8e6 });
    // The plan: unknown (no Billing Read, no admin setting) counts as paid but says estimate
    const plan = d.ledger.lines.find((l) => l.id === 'plan')!;
    assert.equal(plan.provenance, 'estimate');
    assert.equal(plan.projected, 5);
    assert.equal(d.ledger.plans.workers_paid.source, 'unknown');
  });

  it('marks a day final once the collector closed it, and says No access with the credential and permission when it was refused', async () => {
    const db = costsD1();
    // Usage collected on the 5th and 6th only: the 1st–4th were refused and nothing was ever read
    await seedWorkers(db);
    await db.prepare("DELETE FROM ops_daily WHERE day < '2026-12-05'").run();
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) await source(db, 'cloudflare_ops', OLD, day, 'no_access', { credential: 'cloudflare_old', reason: 'no_token' });
    await source(db, 'cloudflare_ops', NEW, '2026-12-05', 'final', { credential: 'cloudflare' });
    await source(db, 'cloudflare_ops', NEW, '2026-12-06', 'measured', { credential: 'cloudflare' });
    await source(db, 'containers', NEW, '2026-12-06', 'no_access', { credential: 'cloudflare', reason: 'missing_permission', permission: 'containers' });
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const w = d.ledger.lines.find((l) => l.id === 'workers')!;
    assert.deepEqual(w.days.map((x) => x.provenance), ['no_access', 'no_access', 'no_access', 'no_access', 'final', 'measured']);
    assert.deepEqual(w.days.map((x) => x.complete), [false, false, false, false, true, false]);
    assert.equal(w.provenance, 'no_access');
    assert.deepEqual(w.access, [{ reason: 'no_token', credential: 'cloudflare_old', permission: null, days: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], accountId: OLD, at: '2026-12-04T23:00:00Z' }]);
    const c = d.ledger.lines.find((l) => l.id === 'containers')!;
    assert.equal(c.access[0]!.permission, 'containers');
    assert.equal(c.todayProvenance, 'no_access');
  });

  it('days collected before the account move stay measured although the old account now refuses (no No access for them)', async () => {
    const db = costsD1();
    await seedWorkers(db);
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) await source(db, 'cloudflare_ops', OLD, day, 'no_access', { credential: 'cloudflare_old', reason: 'no_token' });
    await source(db, 'cloudflare_ops', NEW, '2026-12-05', 'final', { credential: 'cloudflare' });
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const w = d.ledger.lines.find((l) => l.id === 'workers')!;
    assert.deepEqual(w.days.map((x) => x.provenance), ['measured', 'measured', 'measured', 'measured', 'final', 'measured']);
    assert.deepEqual(w.access, []);
    assert.equal(w.provenance, 'measured');
  });

  it('without Workers Paid charges no plan fee and nothing but R2, and shows the free plan’s daily limits', async () => {
    const db = costsD1();
    await seedWorkers(db);
    await db.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('plans', ?, 'x')").bind(JSON.stringify({ workers_paid: { on: false, by: 'admin-1', byName: 'Owner', at: '2026-12-01T00:00:00Z' } })).run();
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const w = d.ledger.lines.find((l) => l.id === 'workers')!;
    assert.equal(w.mtd, 0);
    const plan = d.ledger.lines.find((l) => l.id === 'plan')!;
    assert.equal(plan.mtd, 0);
    assert.equal(plan.projected, 0);
    assert.equal(d.ledger.plans.workers_paid.source, 'admin');
    assert.equal(d.budget.parts.plan.projected, 0);
    assert.equal(d.budget.parts.cloudflare.mtd, 0);
    const req = w.meters.find((m) => m.key === 'workers_requests')!;
    assert.equal(req.period, 'day');
    assert.equal(req.included, 100_000);
    assert.deepEqual(req.today, { used: 3e6, included: 100_000, remaining: 0, overage: 2.9e6 });
  });

  it('Workers AI: Cloudflare’s measured Neurons replace our estimate on the days read (estimate kept), DeepL is its own vendor', async () => {
    const db = costsD1();
    const reports = sqliteD1();
    // Our records: 30K Neurons on the 5th and 6th (each 20K past 10K → $0.22), DeepL characters on the 5th
    await reports.prepare("INSERT INTO ai_usage_daily (day, model, feature, calls, input_tokens, neurons, usd) VALUES ('2026-12-05', '@cf/openai/whisper-large-v3-turbo', 'captions', 3, 0, 30000, 0.33), ('2026-12-06', '@cf/openai/whisper-large-v3-turbo', 'captions', 3, 0, 30000, 0.33), ('2026-12-05', 'deepl-pro', 'captions', 1, 40000, 100000, 1.1)").run();
    // Cloudflare measured the 5th: 50K Neurons of @cf/ models (40K past → $0.44); a non-@cf row is ignored
    await source(db, 'workers_ai', NEW, '2026-12-05', 'final', { credential: 'cloudflare' });
    await db.prepare("INSERT INTO cf_ai_usage_daily (day, account_id, model, neurons, requests, updated_at) VALUES ('2026-12-05', ?, '@cf/openai/whisper-large-v3-turbo', 50000, 9, 'x'), ('2026-12-05', ?, 'other/thing', 999999, 1, 'x')").bind(NEW, NEW).run();
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: reports } as never, NOW);
    const ai = d.ledger.lines.find((l) => l.id === 'workers_ai')!;
    const day5 = ai.days.find((x) => x.day === '2026-12-05')!;
    const day6 = ai.days.find((x) => x.day === '2026-12-06')!;
    assert.deepEqual({ usd: day5.usd, provenance: day5.provenance, estimateUsd: day5.estimateUsd }, { usd: 0.44, provenance: 'final', estimateUsd: 0.22 });
    assert.deepEqual({ usd: day6.usd, provenance: day6.provenance }, { usd: 0.22, provenance: 'estimate' });
    assert.equal(ai.mtd, 0.66);
    assert.equal(ai.estimateMtd, 0.44);
    assert.equal(ai.source, 'cf_ai_graphql');
    const neurons = ai.meters[0]!;
    assert.equal(neurons.period, 'day');
    assert.equal(neurons.account, true);
    assert.deepEqual(neurons.today, { used: 30000, included: 10000, remaining: 0, overage: 20000 });
    // The budget's ai part is the same billed figure; DeepL is not in it
    assert.equal(d.budget.parts.ai.mtd, 0.66);
    const deepl = d.ledger.lines.find((l) => l.id === 'deepl')!;
    assert.equal(deepl.vendor, 'deepl');
    assert.equal(deepl.mtd, 1.1);
    assert.equal(deepl.provenance, 'estimate');
    assert.equal(deepl.meters[0]!.used, 40000);
    assert.equal(d.budget.parts.deepl.mtd, 1.1);
  });

  it('a filter keeps one vendor or one Cloudflare product, and the totals follow it', async () => {
    const db = costsD1();
    await seedWorkers(db);
    const d = await costsDashboard({ COSTS_DB: db, REPORTS_DB: sqliteD1() } as never, NOW);
    const days = d.ledger.lines[0]!.days.map((x) => x.day);
    const cf = parseCostFilter({ vendor: 'cloudflare', product: 'workers' });
    assert.deepEqual(ledgerLinesFor(d.ledger.lines, cf.vendor, cf.product).map((l) => l.id), ['workers']);
    const cloudflare = sumLedgerLines(ledgerLinesFor(d.ledger.lines, 'cloudflare', null), days);
    const all = sumLedgerLines(d.ledger.lines, days);
    assert.ok(cloudflare.mtd >= 2.4 && cloudflare.mtd < all.mtd + 0.001);
    assert.equal(sumLedgerLines(ledgerLinesFor(d.ledger.lines, 'bunny', null), days).mtd, 0);
  });

  it('plans: a super admin sets them (audited), null hands them back to the collector, bad input is refused', async () => {
    assert.equal(typeof mergePlansSetting({}, { workers_paid: 'yes' }, { id: 'a', name: null }, NOW), 'string');
    assert.equal(typeof mergePlansSetting({}, { nope: true }, { id: 'a', name: null }, NOW), 'string');
    const set = mergePlansSetting({}, { workers_paid: true }, { id: 'a', name: 'Owner' }, NOW);
    assert.ok(typeof set !== 'string' && set.workers_paid?.on === true);
    assert.equal(plansOf(typeof set === 'string' ? {} : set, { access: 'ok', at: 'x', ratePlans: [], plans: { workers_paid: false } }).plans.workers_paid.source, 'admin');
    assert.equal(plansOf({}, { access: 'ok', at: 'x', ratePlans: [], plans: { workers_paid: false } }).workersPaid, false);

    const env = { COSTS_DB: costsD1(), REPORTS_DB: sqliteD1() };
    const appFor = (roles: string[]) => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { userId: 'admin-1', roles, email: 'owner@example.com', payload: { name: 'Owner' } } as never);
        await next();
      });
      app.route('/api/costs', costsRouter);
      return (path: string, init?: RequestInit) => app.request(path, init, env as never);
    };
    const put = (body: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    assert.equal((await appFor(['Admin'])('/api/costs/plans', put({ workers_paid: true }))).status, 403);
    const sa = appFor(['Super Admin']);
    assert.equal((await sa('/api/costs/plans', put({ workers_paid: 1 }))).status, 400);
    const ok = await sa('/api/costs/plans', put({ workers_paid: true }));
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { result: { workers_paid: { on: boolean; source: string; byName: string } } };
    assert.deepEqual({ on: body.result.workers_paid.on, source: body.result.workers_paid.source, by: body.result.workers_paid.byName }, { on: true, source: 'admin', by: 'Owner' });
    const audit = await env.REPORTS_DB.prepare("SELECT key, new_value FROM site_settings_log WHERE key = 'costs:plans'").all<{ key: string; new_value: string }>();
    assert.equal(audit.results.length, 1);
    const cleared = (await (await sa('/api/costs/plans', put({ workers_paid: null }))).json()) as { result: { workers_paid: { source: string } } };
    assert.equal(cleared.result.workers_paid.source, 'unknown');
  });
});
