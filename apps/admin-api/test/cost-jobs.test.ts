/**
 * Costs: the collector's manual triggers and their progress (owner 2026-12-09). A credential saved or
 * tested and passing queues the jobs that read its no-access days again; "Read again now" and
 * "Run now" queue jobs on demand (super admins, audited, one run per job and day at a time); GET /jobs
 * is what the page polls; the ledger stops saying "none is set" once the key is set.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { COST_JOB_TIMED_OUT, type CostJob, type CostJobProgress, type CostLedger } from '@al-ummah/shared-types';
import costsRouter from '../src/routers/costs.router';
import { costsDashboard, REUSABLE, saveCredential } from '../src/lib/costs';
import { BUILTIN_RETRIES } from '../src/lib/errors-actions';
import { sqliteD1 } from './d1-sqlite';

const INTERNAL = 'test-internal-api-key-0123456789';
const OLD_TOKEN = 'cf-old-account-token-abcdefghijklWXYZ';

function costsD1(): D1Database {
  const dir = join(process.cwd(), '..', 'cost-monitor', 'migrations');
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(join(dir, f), 'utf8'));
  const exec = (sql: string, args: unknown[]) => {
    const stmt = db.prepare(sql);
    const p = args.map((a) => (a === undefined ? null : a)) as never[];
    if (/^\s*(SELECT|WITH|EXPLAIN)/i.test(sql)) return { results: stmt.all(...p), success: true, meta: { changes: 0 } };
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

/** Cloudflare answering a read-only token's test: `ok` passes every check, else the token is refused. */
function cloudflareFetch(ok = true): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/tokens/verify')) return ok ? Response.json({ success: true, result: { status: 'active' } }) : Response.json({ success: false }, { status: 401 });
    if (url.endsWith('/graphql')) return Response.json({ data: { viewer: { accounts: [{ w: [] }] } }, errors: null });
    return Response.json({ success: true, result: [] });
  }) as typeof fetch;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Queue = { send(body: unknown, opts?: unknown): Promise<void>; sent: CostJob[] };
const queue = (fail = false): Queue => {
  const sent: CostJob[] = [];
  return {
    sent,
    async send(body) {
      if (fail) throw new Error('Queue send failed: 500');
      sent.push(body as CostJob);
    },
  };
};

function setup(roles: string[], q: Queue | null = queue()) {
  const env = { COSTS_DB: costsD1(), REPORTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL, ENVIRONMENT: 'qa', ...(q ? { COST_JOBS_QUEUE: q } : {}) };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles, email: 'owner@example.com', payload: { name: 'Owner' } } as never);
    await next();
  });
  app.route('/api/costs', costsRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  return { req, env };
}
const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { 'Content-Type': 'application/json' } });
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const audits = async (env: { REPORTS_DB: D1Database }, key: string) =>
  ((await env.REPORTS_DB.prepare('SELECT new_value FROM site_settings_log WHERE key = ? ORDER BY created_at, rowid').bind(key).all<{ new_value: string }>()).results ?? []).map((r) => JSON.parse(r.new_value) as Record<string, unknown>);

describe('a credential saved or tested reads its no-access days again', () => {
  it('saving the old account’s token (test passes) queues Containers and Workers AI for yesterday, each with its progress row', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    globalThis.fetch = cloudflareFetch();
    const res = await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { test: { ok: boolean }; rereads: CostJobProgress[] } }).result;
    assert.equal(out.test.ok, true);
    assert.deepEqual(q.sent.map((j) => [j.job, j.day]), [['containers', yesterday()], ['ai', yesterday()]]);
    assert.ok(q.sent.every((j) => j.v === 1 && typeof j.run === 'string' && j.run.length >= 8));
    assert.deepEqual(out.rereads.map((r) => [r.job, r.status, r.origin, r.credential, r.id]), q.sent.map((j) => [j.job, 'queued', 'credential_saved', 'cloudflare_old', j.run]));
    const rows = (await env.COSTS_DB.prepare('SELECT job_key FROM cost_job_progress ORDER BY job').all<{ job_key: string }>()).results;
    assert.deepEqual(rows.map((r) => r.job_key), [`cost-job:ai:${yesterday()}`, `cost-job:containers:${yesterday()}`]);
  });

  it('re-testing it and passing queues runs that follow the ones running since before the test (credential_tested); Read again then hands those back', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    globalThis.fetch = cloudflareFetch();
    await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
    const first = q.sent.map((j) => j.run);
    // The collector started the saved key's runs before the test (they read the old key), so new ones follow them
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running'").run();
    await new Promise((r) => setTimeout(r, 5));
    const res = await req('/api/costs/credentials/cloudflare_old/test', send('POST'));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { rereads: CostJobProgress[] } }).result;
    assert.equal(q.sent.length, 4);
    assert.deepEqual(out.rereads.map((r) => [r.job, r.origin, r.credential]), [['containers', 'credential_tested', 'cloudflare_old'], ['ai', 'credential_tested', 'cloudflare_old']]);
    assert.ok(out.rereads.every((r) => !first.includes(r.id)));
    assert.deepEqual(out.rereads.map((r) => r.id), q.sent.slice(2).map((j) => j.run));
    // A press of Read again now while they run hands back the newest ones, queues nothing
    const again = ((await (await req('/api/costs/access/cloudflare_old/read-again', send('POST'))).json()) as { result: { runs: CostJobProgress[]; reused: boolean } }).result;
    assert.equal(again.reused, true);
    assert.deepEqual(again.runs.map((r) => r.id), out.rereads.map((r) => r.id));
    assert.equal(q.sent.length, 4);
    // The test's time is taken after the test, and the runs are queued then
    const cred = await env.COSTS_DB.prepare("SELECT test_at FROM cost_credentials WHERE provider = 'cloudflare_old'").first<{ test_at: string }>();
    assert.ok(out.rereads.every((r) => r.queuedAt === cred!.test_at));
  });

  it('saves and tests in a row share the run still queued: at most one queued follow-up per job and day', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    globalThis.fetch = cloudflareFetch();
    const ids: string[][] = [];
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 3));
      const res = i % 2 ? await req('/api/costs/credentials/cloudflare_old/test', send('POST')) : await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
      assert.equal(res.status, 200);
      ids.push((((await res.json()) as { result: { rereads: CostJobProgress[] } }).result.rereads ?? []).map((r) => r.id));
    }
    // Nothing has started reading yet: one queued run per job_key, handed back to every save and test
    assert.equal(q.sent.length, 2);
    assert.ok(ids.every((x) => x.join() === ids[0]!.join()), JSON.stringify(ids));
    const queued = (await env.COSTS_DB.prepare("SELECT job_key, COUNT(*) AS n FROM cost_job_progress WHERE status = 'queued' GROUP BY job_key").all<{ job_key: string; n: number }>()).results;
    assert.deepEqual(queued.map((r) => r.n), [1, 1]);
    // Once they run, the next save queues one follow-up each, and further saves share those
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running'").run();
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 3));
      await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
    }
    assert.equal(q.sent.length, 4);
    const after = (await env.COSTS_DB.prepare("SELECT status, COUNT(*) AS n FROM cost_job_progress GROUP BY status ORDER BY status").all<{ status: string; n: number }>()).results;
    assert.deepEqual(after.map((r) => [r.status, r.n]), [['queued', 2], ['running', 2]]);
  });

  it('the test time is when the test finished, not when it began', async () => {
    const { env } = setup(['Super Admin']);
    const slow = (async (input: string | URL, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 40));
      return cloudflareFetch()(input, init);
    }) as typeof fetch;
    const began = new Date('2026-12-09T17:20:00.000Z');
    const out = await saveCredential(env as never, 'cloudflare_old', OLD_TOKEN, { id: 'admin-1', name: 'Owner' }, slow, began);
    const row = await env.COSTS_DB.prepare("SELECT updated_at, test_at FROM cost_credentials WHERE provider = 'cloudflare_old'").first<{ updated_at: string; test_at: string }>();
    assert.equal(row!.updated_at, began.toISOString());
    assert.ok(Date.parse(row!.test_at) - began.getTime() >= 40, row!.test_at);
    assert.ok(out.rereads.every((r) => r.queuedAt === row!.test_at));
  });

  it('a test that fails queues nothing', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    globalThis.fetch = cloudflareFetch(false);
    const res = await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { test: { ok: boolean }; rereads: unknown[] } }).result;
    assert.equal(out.test.ok, false);
    assert.deepEqual(out.rereads, []);
    assert.equal(q.sent.length, 0);
    assert.equal((await env.COSTS_DB.prepare('SELECT COUNT(*) AS n FROM cost_job_progress').first<{ n: number }>())?.n, 0);
    assert.equal((await req('/api/costs/credentials/cloudflare_old/test', send('POST'))).status, 200);
    assert.equal(q.sent.length, 0);
  });

  it('a queue that fails does not fail the save: the key is stored and tested, the run says it was not queued', async () => {
    const { req, env } = setup(['Super Admin'], queue(true));
    globalThis.fetch = cloudflareFetch();
    const res = await req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { view: { set: boolean }; test: { ok: boolean }; rereads: unknown[] } }).result;
    assert.equal(out.view.set, true);
    assert.equal(out.test.ok, true);
    // The runs that could not be queued come back failed, so the page says why (the hourly pass reads the days)
    assert.deepEqual((out.rereads as CostJobProgress[]).map((r) => `${r.job} ${r.status}: ${r.detail}`), ['containers failed: Could not queue the job', 'ai failed: Could not queue the job']);
    const rows = (await env.COSTS_DB.prepare('SELECT status, detail FROM cost_job_progress').all<{ status: string; detail: string }>()).results;
    assert.deepEqual(rows.map((r) => `${r.status}: ${r.detail}`), ['failed: Could not queue the job', 'failed: Could not queue the job']);
  });

  it('no queue bound here (local dev): the save works and queues nothing; Bunny and Resend have no re-read', async () => {
    const none = setup(['Super Admin'], null);
    globalThis.fetch = cloudflareFetch();
    assert.equal((await none.req('/api/costs/credentials/cloudflare_old', send('PUT', { value: OLD_TOKEN }))).status, 200);
    const q = queue();
    const { req } = setup(['Super Admin'], q);
    globalThis.fetch = (async () => Response.json({ ThisMonthCharges: 3.2 })) as typeof fetch;
    const out = ((await (await req('/api/costs/credentials/bunny', send('PUT', { value: 'bunny-account-key-0123456789abcdef' }))).json()) as { result: { rereads: unknown[] } }).result;
    assert.deepEqual(out.rereads, []);
    assert.equal(q.sent.length, 0);
  });
});

describe('Read again now and Run now', () => {
  it('Read again now queues the credential’s re-read once, audited on the credential; Bunny has none', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    const res = await req('/api/costs/access/cloudflare_old/read-again', send('POST'));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { runs: CostJobProgress[]; reused: boolean } }).result;
    assert.equal(out.reused, false);
    assert.deepEqual(out.runs.map((r) => [r.job, r.day, r.origin, r.credential]), [['containers', yesterday(), 'read_again', 'cloudflare_old'], ['ai', yesterday(), 'read_again', 'cloudflare_old']]);
    const again = ((await (await req('/api/costs/access/cloudflare_old/read-again', send('POST'))).json()) as { result: { runs: CostJobProgress[]; reused: boolean } }).result;
    assert.equal(again.reused, true);
    assert.deepEqual(again.runs.map((r) => r.id), out.runs.map((r) => r.id));
    assert.equal(q.sent.length, 2);
    const log = await audits(env, 'costs:credential:cloudflare_old');
    assert.equal(log.length, 1, 'the second press is not a second change');
    assert.equal(log[0]!.action, 'read_again');
    const bunny = await req('/api/costs/access/bunny/read-again', send('POST'));
    assert.equal(bunny.status, 400);
    assert.equal(((await bunny.json()) as { code: string }).code, 'not_rereadable');
    assert.equal((await req('/api/costs/access/stripe/read-again', send('POST'))).status, 400);
  });

  it('two presses at once queue one run: one message, one audit, the second gets the first back', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    const [a, b] = await Promise.all([req('/api/costs/jobs/containers/run', send('POST')), req('/api/costs/jobs/containers/run', send('POST'))]);
    const outs = await Promise.all([a, b].map(async (r) => ((await r.json()) as { result: { progress: CostJobProgress; reused: boolean } }).result));
    assert.deepEqual(outs.map((o) => o.reused).sort(), [false, true]);
    assert.equal(outs[0]!.progress.id, outs[1]!.progress.id);
    assert.equal(q.sent.length, 1);
    assert.equal(((await env.COSTS_DB.prepare('SELECT COUNT(*) AS n FROM cost_job_progress').first<{ n: number }>())!.n), 1);
    assert.equal((await audits(env, 'costs:job:containers')).length, 1);
    // Read again now pressed twice at once: two runs (Containers, Workers AI), not four
    await Promise.all([req('/api/costs/access/cloudflare/read-again', send('POST')), req('/api/costs/access/cloudflare/read-again', send('POST'))]);
    assert.equal(q.sent.length, 2, 'containers is the run already under way; ai queued once');
    assert.equal((await audits(env, 'costs:credential:cloudflare')).length, 1);
  });

  it('Read again now when one job cannot be queued: the other is queued and audited, the failed one says so', async () => {
    const sent: CostJob[] = [];
    const flaky = { sent, async send(body: unknown) { if ((body as CostJob).job === 'ai') throw new Error('Queue send failed: 500'); sent.push(body as CostJob); } };
    const { req, env } = setup(['Super Admin'], flaky);
    const res = await req('/api/costs/access/cloudflare_old/read-again', send('POST'));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { runs: CostJobProgress[]; reused: boolean } }).result;
    assert.deepEqual(out.runs.map((r) => `${r.job} ${r.status}`), ['containers queued', 'ai failed']);
    const log = await audits(env, 'costs:credential:cloudflare_old');
    assert.equal(log.length, 1);
    assert.deepEqual(log[0]!.jobs, [`containers:${yesterday()}`]);
    // Neither could be queued: the request fails
    const down = setup(['Super Admin'], queue(true));
    assert.equal((await down.req('/api/costs/access/cloudflare_old/read-again', send('POST'))).status, 503);
  });

  it('Resend and Bunny days are not read again (400 not_rereadable); before migration 0009 the triggers answer 503 not_ready', async () => {
    const { req, env } = setup(['Super Admin']);
    for (const credential of ['resend', 'bunny']) {
      const res = await req(`/api/costs/access/${credential}/read-again`, send('POST'));
      assert.equal(res.status, 400, credential);
      assert.equal(((await res.json()) as { code: string }).code, 'not_rereadable');
    }
    await env.COSTS_DB.prepare('DROP TABLE cost_job_progress').run();
    for (const path of ['/api/costs/jobs/containers/run', '/api/costs/access/cloudflare_old/read-again']) {
      const res = await req(path, send('POST'));
      assert.equal(res.status, 503, path);
      assert.equal(((await res.json()) as { code: string }).code, 'not_ready', path);
    }
    // The dashboard and the progress list still answer (no runs yet)
    assert.deepEqual(((await (await req('/api/costs/jobs')).json()) as { result: unknown[] }).result, []);
  });

  it('the Errors page Retry runs every job cost-monitor flags, ai and plans included', async () => {
    const q = queue();
    for (const job of ['ai', 'plans', 'containers']) {
      const out = await BUILTIN_RETRIES['cost-job']!({ COST_JOBS_QUEUE: q } as never, { job, at: '2026-12-09T17:00:00.000Z', day: '2026-12-08' }, '1');
      assert.equal(out.status, 'resolved', job);
    }
    assert.deepEqual(q.sent.map((j) => j.job), ['ai', 'plans', 'containers']);
    assert.equal((await BUILTIN_RETRIES['cost-job']!({ COST_JOBS_QUEUE: q } as never, { job: 'backup', at: '2026-12-09T17:00:00.000Z' }, '1')).status, 'dismissed');
  });

  it('Run now queues each job as its cron runs it, once at a time, audited', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    const today = new Date().toISOString().slice(0, 10);
    for (const job of ['hourly', 'daily', 'containers', 'bunny', 'resend', 'account', 'ai', 'plans']) {
      const res = await req(`/api/costs/jobs/${job}/run`, send('POST'));
      assert.equal(res.status, 200, job);
      const out = ((await res.json()) as { result: { progress: CostJobProgress; reused: boolean } }).result;
      assert.equal(out.reused, false);
      assert.equal(out.progress.status, 'queued');
      assert.equal(out.progress.origin, 'run_now');
    }
    assert.deepEqual(q.sent.map((j) => `${j.job}:${j.day ?? '-'}`), ['hourly:-', 'daily:-', `containers:${yesterday()}`, `bunny:${today}`, `resend:${yesterday()}`, `account:${yesterday()}`, `ai:${yesterday()}`, `plans:${today}`]);
    const second = ((await (await req('/api/costs/jobs/containers/run', send('POST'))).json()) as { result: { progress: CostJobProgress; reused: boolean } }).result;
    assert.equal(second.reused, true);
    assert.equal(second.progress.id, q.sent[2]!.run);
    assert.equal(q.sent.length, 8);
    const log = await audits(env, 'costs:job:containers');
    assert.deepEqual(log.map((l) => [l.action, l.day]), [['run_now', yesterday()]]);
  });

  it('a run that finished or went stale does not block the next one', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    await req('/api/costs/jobs/plans/run', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'ok'").run();
    await req('/api/costs/jobs/plans/run', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running', updated_at = '2026-01-01T00:00:00Z'").run();
    await req('/api/costs/jobs/plans/run', send('POST'));
    assert.equal(q.sent.length, 3);
    // The stale run the third one replaced is closed as timed out, so it does not linger as running
    const rows = (await env.COSTS_DB.prepare('SELECT id, status, detail, finished_at FROM cost_job_progress ORDER BY queued_at, rowid').all<{ id: string; status: string; detail: string | null; finished_at: string | null }>()).results;
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [[q.sent[0]!.run, 'failed'], [q.sent[1]!.run, 'failed'], [q.sent[2]!.run, 'queued']]);
    assert.ok(rows.slice(0, 2).every((r) => r.detail === COST_JOB_TIMED_OUT && r.finished_at));
  });

  it('a run of another job and day, or one still moving, is not closed by a new run', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    await req('/api/costs/jobs/plans/run', send('POST'));
    await req('/api/costs/jobs/containers/run', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running', updated_at = '2026-01-01T00:00:00Z' WHERE job = 'containers'").run();
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'ok' WHERE job = 'plans'").run();
    await req('/api/costs/jobs/plans/run', send('POST'));
    const byJob = (await env.COSTS_DB.prepare("SELECT job, status FROM cost_job_progress ORDER BY queued_at, rowid").all<{ job: string; status: string }>()).results;
    assert.deepEqual(byJob.map((r) => [r.job, r.status]), [['plans', 'ok'], ['containers', 'running'], ['plans', 'queued']]);
  });

  it('the stale run is closed only once the new one is sent: a failed send leaves it as it was', async () => {
    const { req, env } = setup(['Super Admin'], queue());
    await req('/api/costs/jobs/plans/run', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running', updated_at = '2026-01-01T00:00:00Z'").run();
    (env as { COST_JOBS_QUEUE: Queue }).COST_JOBS_QUEUE = queue(true);
    await req('/api/costs/jobs/plans/run', send('POST'));
    const rows = (await env.COSTS_DB.prepare('SELECT status, detail FROM cost_job_progress ORDER BY queued_at, rowid').all<{ status: string; detail: string | null }>()).results;
    assert.deepEqual(rows.map((r) => [r.status, r.detail]), [['running', null], ['failed', 'Could not queue the job']]);
  });

  it('a close of the stale run that fails never stops the send: the new run is queued and sent, the old one stays', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    await req('/api/costs/jobs/plans/run', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running', updated_at = '2026-01-01T00:00:00Z'").run();
    const db = env.COSTS_DB;
    const failing = { run: async () => Promise.reject(new Error('D1 busy')) };
    env.COSTS_DB = { ...db, prepare: (sql: string) => (sql.includes('updated_at < ? AND id != ?') ? { bind: () => failing } : db.prepare(sql)) } as unknown as D1Database;
    const res = await req('/api/costs/jobs/plans/run', send('POST'));
    assert.equal(res.status, 200);
    const out = ((await res.json()) as { result: { progress: CostJobProgress; reused: boolean } }).result;
    assert.equal(out.reused, false);
    assert.equal(q.sent.length, 2);
    assert.equal(out.progress.id, q.sent[1]!.run);
    const rows = (await db.prepare('SELECT id, status FROM cost_job_progress ORDER BY queued_at, rowid').all<{ id: string; status: string }>()).results;
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [[q.sent[0]!.run, 'running'], [q.sent[1]!.run, 'queued']]);
  });

  it('the reuse lookup and the insert’s check search idx_cost_job_progress_key (job_key, status)', async () => {
    const { env } = setup(['Super Admin']);
    for (const sql of [`SELECT * FROM cost_job_progress WHERE ${REUSABLE} ORDER BY queued_at DESC LIMIT 1`, `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM cost_job_progress WHERE ${REUSABLE})`]) {
      const plan = (await env.COSTS_DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind('cost-job:plans', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z').all<{ detail: string }>()).results.map((r) => r.detail);
      assert.ok(plan.some((d) => /SEARCH cost_job_progress USING INDEX idx_cost_job_progress_key \(job_key=\? AND status=\?\)/.test(d)), plan.join(' | '));
    }
  });

  it('only super admins may run them; an unknown job is refused; no queue says so', async () => {
    const admin = setup(['Admin']);
    assert.equal((await admin.req('/api/costs/jobs/hourly/run', send('POST'))).status, 403);
    assert.equal((await admin.req('/api/costs/access/cloudflare_old/read-again', send('POST'))).status, 403);
    // Admins may watch the progress
    assert.equal((await admin.req('/api/costs/jobs')).status, 200);
    assert.equal((await setup(['Moderator']).req('/api/costs/jobs')).status, 403);
    const sa = setup(['Super Admin']);
    assert.equal((await sa.req('/api/costs/jobs/backup/run', send('POST'))).status, 400);
    const none = setup(['Super Admin'], null);
    const res = await none.req('/api/costs/jobs/hourly/run', send('POST'));
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { code: string }).code, 'not_configured');
  });

  it('GET /jobs and the dashboard carry the runs with their progress as the collector moves them', async () => {
    const q = queue();
    const { req, env } = setup(['Super Admin'], q);
    await req('/api/costs/access/cloudflare_old/read-again', send('POST'));
    await env.COSTS_DB.prepare("UPDATE cost_job_progress SET status = 'running', step = 'earlier', done = 2, total = 5, range_from = '2026-12-01', range_to = '2026-12-08' WHERE job = 'ai'").run();
    const jobs = ((await (await req('/api/costs/jobs')).json()) as { result: CostJobProgress[] }).result;
    const ai = jobs.find((j) => j.job === 'ai')!;
    assert.deepEqual([ai.status, ai.step, ai.done, ai.total, ai.rangeFrom, ai.rangeTo], ['running', 'earlier', 2, 5, '2026-12-01', '2026-12-08']);
    const dash = ((await (await req('/api/costs')).json()) as { result: { jobs: CostJobProgress[] } }).result;
    assert.equal(dash.jobs.length, 2);
  });
});

describe('the ledger once the key is set', () => {
  async function ledgerWith(credentialAt: string | null, testOk = 1): Promise<CostLedger> {
    const env = { COSTS_DB: costsD1(), REPORTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL };
    for (const source of ['containers', 'workers_ai', 'bunny']) {
      for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) {
        await env.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES (?, ?, ?, 'no_access', ?, 'no_token', '2026-12-09T03:30:00Z')")
          .bind(source, source === 'bunny' ? '' : '22222222222222222222222222222222', day, source === 'bunny' ? 'bunny' : 'cloudflare_old')
          .run();
      }
    }
    if (credentialAt) {
      for (const provider of ['cloudflare_old', 'bunny']) {
        await env.COSTS_DB.prepare("INSERT INTO cost_credentials (provider, ciphertext, iv, key_id, last4, updated_by, updated_at, test_ok, test_at) VALUES (?, 'x', 'y', 'k', 'WXYZ', 'admin-1', ?, ?, ?)").bind(provider, credentialAt, testOk, credentialAt).run();
      }
    }
    return (await costsDashboard(env as never, new Date('2026-12-09T17:25:00Z'))).ledger;
  }
  const accessOf = (l: CostLedger, id: string) => l.lines.find((x) => x.id === id)!.access;

  it('before the key: the notice stands as it is', async () => {
    const l = await ledgerWith(null);
    assert.equal(accessOf(l, 'containers')[0]!.reason, 'no_token');
    assert.equal(accessOf(l, 'containers')[0]!.readingAgainSince, undefined);
  });

  it('set and tested after the days were tried: Containers and Workers AI are being read again; Bunny is not re-read', async () => {
    const l = await ledgerWith('2026-12-09T17:20:00Z');
    for (const id of ['containers', 'workers_ai']) {
      const a = accessOf(l, id)[0]!;
      assert.equal(a.readingAgainSince, '2026-12-09T17:20:00Z', id);
      assert.deepEqual(a.days, ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
    }
    assert.equal(accessOf(l, 'bunny')[0]!.readingAgainSince, undefined);
  });

  it('a key whose test failed, or days tried after the key was set, keep the notice as it is', async () => {
    assert.equal(accessOf(await ledgerWith('2026-12-09T17:20:00Z', 0), 'containers')[0]!.readingAgainSince, undefined);
    assert.equal(accessOf(await ledgerWith('2026-12-08T17:20:00Z'), 'containers')[0]!.readingAgainSince, undefined);
  });
});
