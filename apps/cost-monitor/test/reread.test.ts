/**
 * The days a missing token kept from being read are read again once the token is set (owner
 * 2026-12-09: the old account's token was saved and tested at 12:20, the Costs page still said
 * "none is set" for Dec 1–4 until the next daily pass): the closed-day pass admin-api queues, the
 * hourly backstop for the rest, and the progress a run someone asked for reports.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealCostCredential, type CostProvider } from '@al-ummah/shared-types';
import { sqliteD1 } from './d1-sqlite';
import { AI_QUERY, daysToRetry } from '../src/accuracy';
import { GRAPHQL_URL } from '../src/graphql';
import { handleJob, isCostJob, MAX_ATTEMPTS, MAX_FINALIZE, runProductJob, type CostJob, type JobsEnv } from '../src/jobs';
import { runJob } from '../src/index';

// Fake account ids (32 hex): the current account, and the one used before the move on Dec 5
const CURRENT = '11111111111111111111111111111111';
const OLD = '22222222222222222222222222222222';
const INTERNAL = 'test-internal-api-key-0123456789';
const RUN = '0b6f3a52-6d0e-4b8e-9d55-2f1c0a7e9e10';

const env = (extra: Partial<JobsEnv> = {}): JobsEnv => ({ COSTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL, CLOUDFLARE_ACCOUNT_ID: CURRENT, CF_MOVED_FROM: `${OLD}@2026-12-05`, ...extra });

async function store(db: D1Database, provider: CostProvider, value: string, at: string, testOk: 0 | 1 | null = 1) {
  const s = await sealCostCredential(provider, value, { INTERNAL_API_KEY: INTERNAL });
  await db
    .prepare(
      `INSERT INTO cost_credentials (provider, ciphertext, iv, key_id, last4, updated_by, updated_at, test_ok, test_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, updated_at = excluded.updated_at, test_ok = excluded.test_ok, test_at = excluded.test_at`,
    )
    .bind(provider, s.ciphertext, s.iv, s.key_id, s.last4, 'admin', at, testOk, testOk === null ? null : at)
    .run();
}

/** A GraphQL that answers Workers AI for any day (one model, 100 Neurons); `refuse` answers 403 for that token. */
function aiFetch(refuse?: string): typeof fetch & { asked: { account: string; day: string; token: string }[] } {
  const asked: { account: string; day: string; token: string }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    assert.equal(String(input), GRAPHQL_URL);
    const body = JSON.parse(String(init?.body)) as { query: string; variables: { a: string; s: string } };
    assert.equal(body.query, AI_QUERY);
    const token = String((init?.headers as Record<string, string>).Authorization).replace('Bearer ', '');
    const day = body.variables.s.slice(0, 10);
    asked.push({ account: body.variables.a, day, token });
    if (token === refuse) return new Response('{}', { status: 403 });
    return Response.json({ data: { viewer: { accounts: [{ ai: [{ count: 2, dimensions: { date: day, modelId: '@cf/meta/m2m100-1.2b' }, sum: { totalNeurons: 100 } }] }] } } });
  }) as typeof fetch & { asked: { account: string; day: string; token: string }[] };
  f.asked = asked;
  return f;
}

const states = async (db: D1Database, source = 'workers_ai') =>
  Object.fromEntries((((await db.prepare('SELECT day, state, reason FROM cost_source_days WHERE source = ? ORDER BY day').bind(source).all()).results ?? []) as { day: string; state: string; reason: string | null }[]).map((r) => [r.day, `${r.state}${r.reason && r.reason !== 'ok' ? `:${r.reason}` : ''}`]));

const job = (j: CostJob['job'], day: string, at: string, run?: string): CostJob => ({ v: 1, job: j, at, day, ...(run ? { run } : {}) });

const progressRow = async (db: D1Database, id = RUN) => db.prepare('SELECT * FROM cost_job_progress WHERE id = ?').bind(id).first<Record<string, unknown>>();

describe('no-access days become final after the token appears', () => {
  it('the closed-day pass admin-api queues after a save reads the old account’s days with the new token', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    // Dec 8, 10:30 PM EST: the daily pass for Dec 8 has no old-account token for Dec 1–4
    const night = new Date('2026-12-09T03:30:00Z');
    let f = aiFetch();
    await runProductJob(job('ai', '2026-12-08', night.toISOString()), e, f, night);
    const before = await states(e.COSTS_DB);
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) assert.equal(before[d], 'no_access:no_token', d);
    assert.ok(f.asked.every((a) => a.account === CURRENT), 'nothing was asked of the old account without its token');

    // Dec 9, 12:20 PM EST: the super admin saves and tests the old account's token; admin-api queues ai for yesterday
    const saved = new Date('2026-12-09T17:20:00Z');
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', saved.toISOString());
    f = aiFetch();
    const out = await runProductJob(job('ai', '2026-12-08', saved.toISOString()), e, f, new Date('2026-12-09T17:21:00Z'));
    assert.equal(out.status, 'ok');
    assert.match(out.detail ?? '', /finalized 4 earlier day\(s\)/);
    const after = await states(e.COSTS_DB);
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) assert.equal(after[d], 'final', d);
    assert.deepEqual(
      f.asked.filter((a) => a.account === OLD).map((a) => [a.day, a.token]),
      ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d) => [d, 'old-token']),
    );
  });

  it('Containers: the same pass reads them for the transcoder too', async () => {
    const e = env({ COLLECT_ENVS: 'production' });
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    for (const d of ['2026-12-01', '2026-12-02']) {
      await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES ('containers', ?, ?, 'no_access', 'cloudflare_old', 'no_token', '2026-12-09T03:30:00Z')").bind(OLD, d).run();
    }
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    const tokens = new Set<string>();
    const f = (async (input: string | URL, init?: RequestInit) => {
      tokens.add(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''));
      if (String(input) === GRAPHQL_URL) return Response.json({ data: { viewer: { accounts: [{ containersMetricsAdaptiveGroups: [] }] } } });
      return Response.json({ success: true, result: [] });
    }) as typeof fetch;
    const out = await runProductJob(job('containers', '2026-12-08', '2026-12-09T17:20:00Z'), e, f, new Date('2026-12-09T17:21:00Z'));
    assert.equal(out.status, 'ok', out.detail);
    const after = await states(e.COSTS_DB, 'containers');
    assert.equal(after['2026-12-01'], 'final');
    assert.equal(after['2026-12-02'], 'final');
    assert.ok(tokens.has('Bearer old-token'), 'the old account was read with its new token');
  });

  it('the hourly pass reads them too when the queued run never came, and stops asking a key that is still refused', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    for (const d of ['2026-12-01', '2026-12-02']) {
      await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES ('workers_ai', ?, ?, 'no_access', 'cloudflare_old', 'no_token', '2026-12-09T03:30:00Z')").bind(OLD, d).run();
    }
    // Before any token: nothing for the hourly pass to retry
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), []);
    // A token that failed its test is not used either
    await store(e.COSTS_DB, 'cloudflare_old', 'bad-token', '2026-12-09T17:00:00Z', 0);
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), []);
    // Saved and tested: the 13:10 hourly pass reads both
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), ['2026-12-01', '2026-12-02']);
    const f = aiFetch('old-token');
    const hour = new Date('2026-12-09T18:10:00Z');
    const out = await runProductJob(job('ai', '2026-12-09', hour.toISOString()), e, f, hour);
    assert.equal(out.status, 'ok');
    assert.match(out.detail ?? '', /2 day\(s\) still not readable/);
    // This token is refused: recorded as such, and the next hour does not ask again
    assert.equal((await states(e.COSTS_DB))['2026-12-01'], 'no_access:missing_permission');
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), []);
    const again = aiFetch();
    await runProductJob(job('ai', '2026-12-09', '2026-12-09T19:10:00Z'), e, again, new Date('2026-12-09T19:10:00Z'));
    assert.ok(again.asked.every((a) => a.account === CURRENT), 'a refused key is not asked every hour');
    // A re-test that passes (the permission was added) makes them due again
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T20:00:00Z');
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), ['2026-12-01', '2026-12-02']);
  });

  it('more days than MAX_FINALIZE: the queued pass reads the oldest, the next hourly pass the rest', async () => {
    const e = env({ CF_MOVED_FROM: `${OLD}@2026-12-20` });
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    const days = Array.from({ length: 14 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
    for (const d of days) {
      await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES ('workers_ai', ?, ?, 'no_access', 'cloudflare_old', 'no_token', '2026-12-16T03:30:00Z')").bind(OLD, d).run();
    }
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-16T17:20:00Z');
    await runProductJob(job('ai', '2026-12-15', '2026-12-16T17:20:00Z'), e, aiFetch(), new Date('2026-12-16T17:21:00Z'));
    let s = await states(e.COSTS_DB);
    assert.equal(days.filter((d) => s[d] === 'final').length, MAX_FINALIZE);
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-16'), days.slice(MAX_FINALIZE));
    await runProductJob(job('ai', '2026-12-16', '2026-12-16T18:10:00Z'), e, aiFetch(), new Date('2026-12-16T18:10:00Z'));
    s = await states(e.COSTS_DB);
    assert.ok(days.every((d) => s[d] === 'final'), JSON.stringify(s));
  });
});

describe('the progress of a run someone asked for', () => {
  it('a job may carry its run id; a malformed one is refused', () => {
    assert.ok(isCostJob({ v: 1, job: 'ai', at: '2026-12-09T17:20:00.000Z', day: '2026-12-08', run: RUN }));
    assert.ok(!isCostJob({ v: 1, job: 'ai', at: '2026-12-09T17:20:00.000Z', day: '2026-12-08', run: 'x' }));
    assert.ok(!isCostJob({ v: 1, job: 'ai', at: '2026-12-09T17:20:00.000Z', day: '2026-12-08', run: "1'; DROP TABLE x;--" }));
  });

  it('queued → running with the days done of the total → ok, with the range it read', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) {
      await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES ('workers_ai', ?, ?, 'no_access', 'cloudflare_old', 'no_token', '2026-12-09T03:30:00Z')").bind(OLD, d).run();
    }
    for (const d of ['2026-12-05', '2026-12-06', '2026-12-07']) {
      await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, updated_at) VALUES ('workers_ai', ?, ?, 'final', 'cloudflare', '2026-12-09T03:30:00Z')").bind(CURRENT, d).run();
    }
    await e.COSTS_DB.prepare("INSERT INTO cost_job_progress (id, job, day, job_key, credential, origin, status, queued_at, updated_at) VALUES (?, 'ai', '2026-12-08', 'cost-job:ai:2026-12-08', 'cloudflare_old', 'read_again', 'queued', '2026-12-09T17:20:00Z', '2026-12-09T17:20:00Z')").bind(RUN).run();
    // Watch the row while the job runs: every day read moves it on
    const seen: { status: string; done: number; total: number; step: string | null }[] = [];
    const f = aiFetch();
    const watching = (async (input: string | URL, init?: RequestInit) => {
      const r = await progressRow(e.COSTS_DB);
      seen.push({ status: String(r?.status), done: Number(r?.done), total: Number(r?.total), step: (r?.step as string) ?? null });
      return f(input, init);
    }) as typeof fetch;
    const verdict = await handleJob(job('ai', '2026-12-08', '2026-12-09T17:20:00.000Z', RUN), 1, e, undefined, runJob, watching);
    assert.equal(verdict, 'ack');
    assert.deepEqual(seen.map((s) => `${s.status} ${s.step} ${s.done}/${s.total}`), ['running day 0/5', 'running earlier 1/5', 'running earlier 2/5', 'running earlier 3/5', 'running earlier 4/5']);
    const done = await progressRow(e.COSTS_DB);
    assert.equal(done?.status, 'ok');
    assert.equal(done?.done, 5);
    assert.equal(done?.total, 5);
    assert.equal(done?.range_from, '2026-12-01');
    assert.equal(done?.range_to, '2026-12-08');
    assert.equal(done?.origin, 'read_again', 'the row admin-api wrote keeps its origin and credential');
    assert.equal(done?.credential, 'cloudflare_old');
    assert.ok(done?.started_at && done?.finished_at);
  });

  it('a failure the queue retries says retrying with the reason; the last attempt says failed', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    const down = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch;
    const j = job('ai', '2026-12-08', '2026-12-09T17:20:00.000Z', RUN);
    assert.equal(await handleJob(j, 1, e, undefined, runJob, down), 'retry');
    let r = await progressRow(e.COSTS_DB);
    assert.equal(r?.status, 'retrying');
    assert.equal(r?.attempts, 1);
    assert.match(String(r?.detail), /HTTP 503/);
    assert.equal(r?.origin, 'run_now', 'a row admin-api could not write is made by the job');
    assert.equal(await handleJob(j, MAX_ATTEMPTS, e, undefined, runJob, down), 'ack');
    r = await progressRow(e.COSTS_DB);
    assert.equal(r?.status, 'failed');
    assert.equal(r?.attempts, MAX_ATTEMPTS);
    assert.match(String(r?.detail), /HTTP 503/);
    assert.ok(r?.finished_at);
  });

  it('a run without days is one step; a skip says why; a scheduled run writes no row', async () => {
    const e = env();
    const skipped = await handleJob({ v: 1, job: 'bunny', at: '2026-12-09T17:20:00.000Z', day: '2026-12-09', run: RUN }, 1, e, undefined, runJob, aiFetch());
    assert.equal(skipped, 'ack');
    const r = await progressRow(e.COSTS_DB);
    assert.equal(r?.status, 'skipped');
    assert.equal(r?.detail, 'no Bunny key');
    assert.equal(`${r?.done}/${r?.total}`, '1/1');
    await handleJob({ v: 1, job: 'bunny', at: '2026-12-09T17:20:00.000Z', day: '2026-12-09' }, 1, e, undefined, runJob, aiFetch());
    const n = await e.COSTS_DB.prepare('SELECT COUNT(*) AS n FROM cost_job_progress').first<{ n: number }>();
    assert.equal(n?.n, 1);
  });
});
