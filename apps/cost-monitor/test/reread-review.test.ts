/**
 * The 2026-12-09 review of the re-read (#2455): the earlier days are read whatever happens to the
 * run's own day (no current token, a refused one), a refused account is asked once per run, days
 * already final for any account and days nothing can read take no slot, the progress table is
 * pruned, a dead-lettered run says failed, and a partial run says how many days are still unread.
 * Second review: a partial-null GraphQL answer is never $0, and an older run never overwrites a newer day.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { sealCostCredential, type CostProvider } from '@al-ummah/shared-types';
import { MIGRATIONS, sqliteD1 } from './d1-sqlite';
import { daysToFinalize, daysToRetry, fetchAiUsage, recordSourceDay } from '../src/accuracy';
import { GRAPHQL_URL } from '../src/graphql';
import { fetchContainers, ProductFetchError } from '../src/products';
import { consumeJobs, handleJob, MAX_FINALIZE, runProductJob, type CostJob, type JobRunner, type JobsEnv } from '../src/jobs';
import { prune } from '../src/store';

// Fake account ids (32 hex)
const CURRENT = '11111111111111111111111111111111';
const OLD = '22222222222222222222222222222222';
const INTERNAL = 'test-internal-api-key-0123456789';
const RUN = '7d1c2b9e-3f4a-4c5d-8e6f-0a1b2c3d4e5f';
const EARLY = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];

const env = (extra: Partial<JobsEnv> = {}): JobsEnv => ({ COSTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL, CLOUDFLARE_ACCOUNT_ID: CURRENT, CF_MOVED_FROM: `${OLD}@2026-12-05`, COLLECT_ENVS: 'production', ...extra });

async function store(db: D1Database, provider: CostProvider, value: string, at: string) {
  const s = await sealCostCredential(provider, value, { INTERNAL_API_KEY: INTERNAL });
  await db
    .prepare('INSERT INTO cost_credentials (provider, ciphertext, iv, key_id, last4, updated_by, updated_at, test_ok, test_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .bind(provider, s.ciphertext, s.iv, s.key_id, s.last4, 'admin', at, at)
    .run();
}

async function noAccess(db: D1Database, source: string, days: string[], account = OLD, credential = 'cloudflare_old', reason = 'no_token') {
  for (const d of days) {
    await db.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES (?, ?, ?, 'no_access', ?, ?, '2026-12-09T03:30:00Z')").bind(source, account, d, credential, reason).run();
  }
}

const states = async (db: D1Database, source: string) =>
  Object.fromEntries((((await db.prepare('SELECT day, account_id, state, reason FROM cost_source_days WHERE source = ? ORDER BY day, account_id').bind(source).all()).results ?? []) as { day: string; account_id: string; state: string; reason: string | null }[]).map((r) => [`${r.day}${r.account_id === OLD ? ' old' : ''}`, `${r.state}${r.reason && r.reason !== 'ok' ? `:${r.reason}` : ''}`]));

const job = (j: CostJob['job'], day: string, at: string, run?: string): CostJob => ({ v: 1, job: j, at, day, ...(run ? { run } : {}) });
const tokenOf = (init?: RequestInit) => String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace('Bearer ', '');

/**
 * Cloudflare for Containers: the listing and the usage, per token. `list403`/`gql` decide what a token gets:
 * the listing refused (no Containers Read), a GraphQL 200 that refuses, empty accounts, a 404 listing.
 */
function containersFetch(per: Record<string, 'ok' | 'list403' | 'list404' | 'gqlRefused' | 'gqlEmpty'>) {
  const asked: { token: string; what: 'list' | 'gql' }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const token = tokenOf(init);
    const mode = per[token] ?? 'ok';
    if (String(input) === GRAPHQL_URL) {
      asked.push({ token, what: 'gql' });
      if (mode === 'gqlRefused') return Response.json({ data: null, errors: [{ message: 'not authorized for that account' }] });
      if (mode === 'gqlEmpty') return Response.json({ data: { viewer: { accounts: [] } }, errors: null });
      return Response.json({ data: { viewer: { accounts: [{ c: [] }] } } });
    }
    asked.push({ token, what: 'list' });
    if (mode === 'list403') return Response.json({ success: false }, { status: 403 });
    if (mode === 'list404') return Response.json({ success: false }, { status: 404 });
    // One transcoder app, so the usage query runs
    return Response.json({ success: true, result: [{ id: 'app-1', name: 'al-ummah-media-transcoder' }] });
  }) as typeof fetch;
  return Object.assign(f, { asked });
}

/** Workers AI per token: 'ok', 401, or a GraphQL 200 that refuses. */
function aiFetch(per: Record<string, 'ok' | 'h401' | 'gqlRefused'>) {
  const asked: { token: string; account: string; day: string }[] = [];
  const f = (async (_input: string | URL, init?: RequestInit) => {
    const token = tokenOf(init);
    const body = JSON.parse(String(init?.body)) as { variables: { a: string; s: string } };
    const day = body.variables.s.slice(0, 10);
    asked.push({ token, account: body.variables.a, day });
    const mode = per[token] ?? 'ok';
    if (mode === 'h401') return new Response('{}', { status: 401 });
    if (mode === 'gqlRefused') return Response.json({ data: null, errors: [{ message: 'does not have permission to read that account' }] });
    return Response.json({ data: { viewer: { accounts: [{ ai: [{ count: 1, dimensions: { date: day, modelId: 'm' }, sum: { totalNeurons: 10 } }] }] } } });
  }) as typeof fetch;
  return Object.assign(f, { asked });
}

const NOW = new Date('2026-12-09T17:21:00Z');

describe('the earlier days are read whatever happens to the run’s own day', () => {
  it('containers with no current token: the old account’s days are still read, then the run says the day was skipped', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'containers', EARLY);
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    const f = containersFetch({});
    const out = await runProductJob(job('containers', '2026-12-08', NOW.toISOString()), e, f, NOW);
    assert.equal(out.status, 'skipped');
    assert.match(out.detail ?? '', /^no Cloudflare token; backfilled 4 day\(s\)$/);
    const s = await states(e.COSTS_DB, 'containers');
    for (const d of EARLY) assert.equal(s[`${d} old`], 'final', d);
    assert.equal(s['2026-12-08'], 'no_access:no_token');
    assert.ok(f.asked.every((a) => a.token === 'old-token'));
  });

  it('containers whose current token lacks Containers Read (403): the earlier days first, then the day is reported refused', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'containers', EARLY);
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    const out = await runProductJob(job('containers', '2026-12-08', NOW.toISOString()), e, containersFetch({ 'current-token': 'list403' }), NOW);
    assert.equal(out.status, 'failed');
    assert.equal(out.permanent, true, 'a refusal is flagged at once, not retried');
    assert.match(out.detail ?? '', /^Containers list answered HTTP 403: the token needs Containers Read; backfilled 4 day\(s\)$/);
    const s = await states(e.COSTS_DB, 'containers');
    for (const d of EARLY) assert.equal(s[`${d} old`], 'final', d);
    assert.equal(s['2026-12-08'], 'no_access:missing_permission');
  });

  it('ai with a refused current token (401): the earlier days first, then the day is reported', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'workers_ai', EARLY);
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    const out = await runProductJob(job('ai', '2026-12-08', NOW.toISOString()), e, aiFetch({ 'current-token': 'h401' }), NOW);
    assert.equal(out.status, 'failed');
    assert.match(out.detail ?? '', /^Cloudflare GraphQL answered HTTP 401; finalized 4 earlier day\(s\)$/);
    const s = await states(e.COSTS_DB, 'workers_ai');
    for (const d of EARLY) assert.equal(s[`${d} old`], 'final', d);
    assert.equal(s['2026-12-08'], 'no_access:invalid');
  });
});

describe('a refused account is asked once per run, and every day is still marked tried', () => {
  for (const mode of ['gqlRefused', 'gqlEmpty', 'list404'] as const) {
    it(`containers, ${mode}: one call to the old account, four days recorded as no access, the job does not fail`, async () => {
      const e = env();
      await noAccess(e.COSTS_DB, 'containers', EARLY);
      await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
      await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
      const f = containersFetch({ 'old-token': mode });
      const out = await runProductJob(job('containers', '2026-12-08', NOW.toISOString()), e, f, NOW);
      assert.equal(out.status, 'ok', out.detail);
      assert.match(out.detail ?? '', /4 day\(s\) still not readable/);
      const oldCalls = f.asked.filter((a) => a.token === 'old-token');
      assert.equal(oldCalls.filter((a) => a.what === 'list').length, 1, 'the refused account is listed once');
      const s = await states(e.COSTS_DB, 'containers');
      for (const d of EARLY) assert.match(s[`${d} old`]!, /^no_access:/, d);
      // Marked tried after the credential was set: the hourly pass does not ask again
      assert.deepEqual(await daysToRetry(e.COSTS_DB, 'containers', '2026-12-09'), []);
    });
  }

  it('fetchContainers: a GraphQL 200 that refuses, or no account at all, is a refusal (like Workers AI)', async () => {
    for (const mode of ['gqlRefused', 'gqlEmpty'] as const) {
      await assert.rejects(fetchContainers('t', OLD, '2026-12-01', ['production'], containersFetch({ t: mode })), (error: unknown) => error instanceof ProductFetchError && error.refusal && !error.retryable);
    }
    await assert.rejects(fetchContainers('t', OLD, '2026-12-01', ['production'], containersFetch({ t: 'list404' })), (error: unknown) => error instanceof ProductFetchError && error.refusal && error.status === 404);
  });

  it('a partial-null GraphQL 200 (viewer null, errors) is never read as $0: a refusal in any error is one, any other error throws', async () => {
    // The listing answers one app; the usage query answers `gql`
    const answering = (gql: unknown) =>
      (async (input: string | URL) =>
        String(input) === GRAPHQL_URL ? Response.json(gql) : Response.json({ success: true, result: [{ id: 'app-1', name: 'al-ummah-media-transcoder' }] })) as typeof fetch;
    const refusedSecond = { data: { viewer: null }, errors: [{ message: 'internal error on a shard' }, { message: 'not authorized for that account' }] };
    await assert.rejects(fetchContainers('t', OLD, '2026-12-01', ['production'], answering(refusedSecond)), (error: unknown) => error instanceof ProductFetchError && error.refusal);
    await assert.rejects(fetchAiUsage('t', OLD, '2026-12-01', answering(refusedSecond)), (error: unknown) => error instanceof ProductFetchError && error.refusal);
    // Any other error, or no list where the rows go, is a passing failure: retried, never refused, never $0
    const transient = (error: unknown) => error instanceof ProductFetchError && !error.refusal && error.retryable;
    const shard = [{ message: 'internal error on a shard' }];
    for (const body of [
      { data: { viewer: null }, errors: shard },
      { data: { viewer: null } },
      {},
      // Field-level partial nulls: the account is there, its usage field is not
      { data: { viewer: { accounts: [{ c: null, ai: null }] } }, errors: shard },
      { data: { viewer: { accounts: [{ c: [], ai: [] }] } }, errors: shard },
      { data: { viewer: { accounts: [{ c: null, ai: null }] } } },
      { data: { viewer: { accounts: [{}] } } },
    ]) {
      await assert.rejects(fetchContainers('t', OLD, '2026-12-01', ['production'], answering(body)), transient, JSON.stringify(body));
      await assert.rejects(fetchAiUsage('t', OLD, '2026-12-01', answering(body)), transient, JSON.stringify(body));
    }
    // An empty day is still an empty day
    const empty = await fetchContainers('t', OLD, '2026-12-01', ['production'], answering({ data: { viewer: { accounts: [{ c: [] }] } } }));
    assert.ok(empty.apps.every((a) => a.vcpuS === 0 && a.memoryGibS === 0), JSON.stringify(empty));
    assert.deepEqual(await fetchAiUsage('t', OLD, '2026-12-01', answering({ data: { viewer: { accounts: [{ ai: [] }] } } })), []);
  });

  it('a transient GraphQL error keeps the day’s Workers AI rows and the queue retries the run', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    await e.COSTS_DB.prepare("INSERT INTO cf_ai_usage_daily (day, account_id, model, neurons, requests, updated_at) VALUES ('2026-12-08', ?, 'm', 500, 5, '2026-12-08T23:00:00Z')").bind(CURRENT).run();
    const shardy = (async () => Response.json({ data: { viewer: { accounts: [{ ai: null }] } }, errors: [{ message: 'internal error on a shard' }] })) as unknown as typeof fetch;
    const out = await runProductJob(job('ai', '2026-12-08', NOW.toISOString()), e, shardy, NOW);
    assert.equal(out.status, 'failed');
    assert.equal(out.permanent, false);
    const kept = await e.COSTS_DB.prepare("SELECT neurons FROM cf_ai_usage_daily WHERE day = '2026-12-08' AND account_id = ?").bind(CURRENT).first<{ neurons: number }>();
    assert.equal(kept?.neurons, 500, 'the day’s rows are not replaced by none');
    assert.notEqual((await states(e.COSTS_DB, 'workers_ai'))['2026-12-08'], 'final');
    const runner: JobRunner = (j, en, _ctx, f, p) => runProductJob(j, en, f, NOW, p);
    assert.equal(await handleJob(job('ai', '2026-12-08', NOW.toISOString(), RUN), 1, e, undefined, runner, shardy), 'retry');
    // A refusal is not retried
    const refusing = (async () => Response.json({ data: null, errors: [{ message: 'not authorized for that account' }] })) as unknown as typeof fetch;
    assert.equal((await runProductJob(job('ai', '2026-12-08', NOW.toISOString()), e, refusing, NOW)).permanent, true);
  });

  it('ai: a GraphQL 200 that refuses the old account is asked once for its four days', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'workers_ai', EARLY);
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    const f = aiFetch({ 'old-token': 'gqlRefused' });
    const out = await runProductJob(job('ai', '2026-12-08', NOW.toISOString()), e, f, NOW);
    assert.equal(out.status, 'ok');
    assert.equal(f.asked.filter((a) => a.account === OLD).length, 1);
    const s = await states(e.COSTS_DB, 'workers_ai');
    for (const d of EARLY) assert.equal(s[`${d} old`], 'no_access:missing_permission', d);
  });
});

describe('which days are due', () => {
  it('a day already final for any account is not read again, hourly or daily', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'workers_ai', ['2026-12-02', '2026-12-03']);
    // Dec 2 was read on the current account before the move was configured
    await e.COSTS_DB.prepare("INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, updated_at) VALUES ('workers_ai', ?, '2026-12-02', 'final', 'cloudflare', 'ok', '2026-12-03T03:30:00Z')").bind(CURRENT).run();
    await store(e.COSTS_DB, 'cloudflare_old', 'old-token', '2026-12-09T17:20:00Z');
    assert.deepEqual(await daysToRetry(e.COSTS_DB, 'workers_ai', '2026-12-09'), ['2026-12-03']);
    assert.ok(!(await daysToFinalize(e.COSTS_DB, 'workers_ai', '2026-12-08', '2026-12-05')).includes('2026-12-02'));
  });

  it('MAX_FINALIZE slots go to days a token can read first; days without a token wait', async () => {
    // Moved on Dec 10: Dec 1–9 ran on the old account (no token), Dec 10–21 on the current one (refused before, a new key since)
    const e = env({ CF_MOVED_FROM: `${OLD}@2026-12-10` });
    const oldDays = Array.from({ length: 9 }, (_, i) => `2026-12-0${i + 1}`);
    const currentDays = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 10)}`);
    await noAccess(e.COSTS_DB, 'workers_ai', oldDays);
    await noAccess(e.COSTS_DB, 'workers_ai', currentDays, CURRENT, 'cloudflare', 'invalid');
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-22T00:00:00Z');
    const f = aiFetch({});
    const at = new Date('2026-12-23T03:30:00Z');
    await runProductJob(job('ai', '2026-12-22', at.toISOString()), e, f, at);
    const read = f.asked.map((a) => a.day).filter((d) => d !== '2026-12-22');
    assert.equal(read.length, MAX_FINALIZE);
    assert.deepEqual(read, currentDays.slice(0, MAX_FINALIZE));
    const s = await states(e.COSTS_DB, 'workers_ai');
    for (const d of currentDays.slice(0, MAX_FINALIZE)) assert.equal(s[d], 'final', d);
    for (const d of oldDays) assert.equal(s[`${d} old`], 'no_access:no_token', d);
  });

  it('the month’s source days are read through the (source, day) index', () => {
    const db = new DatabaseSync(':memory:');
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('workers_ai', '2026-12-01', '2026-12-09') as { detail: string }[]).map((r) => r.detail).join(' | ');
    assert.match(plan('SELECT day, state FROM cost_source_days WHERE source = ? AND day >= ? AND day < ?'), /idx_cost_source_days_source_day \(source=\? AND day>\? AND day<\?\)/);
    const retry = plan(`SELECT DISTINCT d.day AS day FROM cost_source_days d JOIN cost_credentials c ON c.provider = d.credential
         WHERE d.source = ? AND d.state = 'no_access' AND d.day >= ? AND d.day < ? AND c.test_ok = 1
           AND MAX(c.updated_at, COALESCE(c.test_at, c.updated_at)) > d.updated_at
           AND NOT EXISTS (SELECT 1 FROM cost_source_days f WHERE f.source = d.source AND f.day = d.day AND f.state = 'final')
         ORDER BY d.day`);
    assert.match(retry, /SEARCH d USING INDEX idx_cost_source_days_source_day/);
    assert.match(retry, /SEARCH f USING INDEX idx_cost_source_days_source_day/);
    assert.doesNotMatch(retry, /SCAN d\b/);
  });
});

describe('a day is recorded in run order', () => {
  it('a refused run that started before a newer one read the day final does not overwrite it; a newer refusal does', async () => {
    const e = env();
    const day = { source: 'containers' as const, accountId: OLD, day: '2026-12-01' };
    const older = new Date('2026-12-09T10:00:00Z');
    const newer = new Date('2026-12-09T10:05:00Z');
    // The newer run finishes first and reads the day final; the older one finishes after it, refused
    await recordSourceDay(e.COSTS_DB, { ...day, state: 'final' }, newer);
    await recordSourceDay(e.COSTS_DB, { ...day, state: 'no_access', credential: 'cloudflare_old', reason: 'missing_permission' }, older);
    assert.equal((await states(e.COSTS_DB, 'containers'))['2026-12-01 old'], 'final');
    // A run that started later and was refused is recorded (the token lost its permission since)
    await recordSourceDay(e.COSTS_DB, { ...day, state: 'no_access', credential: 'cloudflare_old', reason: 'missing_permission' }, new Date('2026-12-09T11:00:00Z'));
    assert.equal((await states(e.COSTS_DB, 'containers'))['2026-12-01 old'], 'no_access:missing_permission');
  });
});

describe('the progress table', () => {
  const runner: JobRunner = (j, e, _ctx, f, p) => runProductJob(j, e, f, NOW, p);

  it('a run that finishes with days still unread says how many', async () => {
    const e = env();
    await noAccess(e.COSTS_DB, 'workers_ai', EARLY);
    await store(e.COSTS_DB, 'cloudflare', 'current-token', '2026-12-01T00:00:00Z');
    assert.equal(await handleJob(job('ai', '2026-12-08', NOW.toISOString(), RUN), 1, e, undefined, runner, aiFetch({})), 'ack');
    const row = await e.COSTS_DB.prepare('SELECT status, done, total, unread FROM cost_job_progress WHERE id = ?').bind(RUN).first<Record<string, unknown>>();
    assert.deepEqual({ ...row }, { status: 'ok', done: 5, total: 5, unread: 4 });
  });

  it('a dead-lettered run says failed, with why', async () => {
    const e = env();
    await e.COSTS_DB.prepare("INSERT INTO cost_job_progress (id, job, day, job_key, origin, status, queued_at, updated_at) VALUES (?, 'ai', '2026-12-08', 'cost-job:ai:2026-12-08', 'read_again', 'running', ?, ?)").bind(RUN, NOW.toISOString(), NOW.toISOString()).run();
    const acked: string[] = [];
    const msg = { id: 'm1', body: job('ai', '2026-12-08', NOW.toISOString(), RUN), attempts: 6, ack: () => void acked.push('m1'), retry: () => assert.fail('a dead letter is not retried') };
    await consumeJobs({ queue: 'al-ummah-cost-jobs-dlq-qa', messages: [msg] }, e, undefined, runner, (async () => new Response('{}')) as unknown as typeof fetch);
    assert.deepEqual(acked, ['m1']);
    const row = await e.COSTS_DB.prepare('SELECT status, detail, finished_at FROM cost_job_progress WHERE id = ?').bind(RUN).first<Record<string, unknown>>();
    assert.equal(row?.status, 'failed');
    assert.equal(row?.detail, 'the job was dead-lettered');
    assert.ok(row?.finished_at);
  });

  it('prune drops the runs older than 30 days in batches, and a database without the table is not an error', async () => {
    const e = env();
    const now = new Date('2026-12-09T12:00:00Z');
    for (let i = 0; i < 5; i++) {
      const q = new Date(now.getTime() - (i < 3 ? 40 : 2) * 86_400_000 - i * 1000).toISOString();
      await e.COSTS_DB.prepare("INSERT INTO cost_job_progress (id, job, job_key, origin, status, queued_at, updated_at) VALUES (?, 'hourly', 'cost-job:hourly', 'run_now', 'ok', ?, ?)").bind(`run-${i}-0000`, q, q).run();
    }
    await prune(e.COSTS_DB, now);
    const left = ((await e.COSTS_DB.prepare('SELECT id FROM cost_job_progress ORDER BY id').all()).results ?? []).map((r) => (r as { id: string }).id);
    assert.deepEqual(left, ['run-3-0000', 'run-4-0000']);
    // A collector deployed before 0009 ran
    await e.COSTS_DB.prepare('DROP TABLE cost_job_progress').run();
    await prune(e.COSTS_DB, now);
  });
});
