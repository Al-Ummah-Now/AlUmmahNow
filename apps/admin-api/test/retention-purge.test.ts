/**
 * Retention purges with a record (#1432, lib/retention-purge.ts): one run per purge for the schedule and
 * "Purge now", idempotent starts, step-by-step progress, a failing step that is recorded and does not stop the
 * others, the videos step waiting on its admin job (with a stuck-job timeout and transient read errors), the
 * atomic claim and fenced saves (two advancers never run one run), the 5-minute resume, and the
 * /api/retention/purges routes (super admins only, audited, details for ops:read only). Real migrations on
 * node:sqlite, a fake api-videos, a fake STATUS_DB and a fake clock.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
  clearRetentionCache,
  contentStepResult,
  dueRangesSql,
  RETENTION_PURGE_AUDIT_KEY,
  RETENTION_PURGE_JOB,
  RETENTION_PURGE_JOB_STUCK_MS,
  RETENTION_PURGE_STEPS,
  statusRestorePurgeSql,
} from '@al-ummah/shared-types';
import router from '../src/routers/retention.router';
import {
  advancePurgeRun,
  claimable,
  getPurgeRun,
  latestPurgeRuns,
  POLL_ADVANCE_MS,
  resumeStalePurgeRuns,
  runScheduledPurge,
  STALE_MS,
  startPurgeRun,
  waitsOnJob,
} from '../src/lib/retention-purge';
import { sqliteD1 } from './d1-sqlite';

type JobStatus = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled' | 'gone' | 'busy';

/** A clock the test moves: the claim and the stuck-job timeout read it. */
function fakeClock(start = Date.now()) {
  const c = { t: start, now: () => new Date(c.t), tick: (ms: number) => void (c.t += ms) };
  return c;
}

/** api-videos' /internal/admin/retention/purge and /jobs/:id as the content step calls them. */
function fakeVideos(clock: ReturnType<typeof fakeClock>) {
  const calls: { method: string; path: string; actor: string | null; body: unknown }[] = [];
  const state = {
    status: 'running' as JobStatus,
    starts: 0,
    result: { purged: 4, started: 1, seasons: 2, failed: 0 } as Record<string, number>,
    lastError: null as string | null,
    updatedAt: null as string | null,
    /** When set, the creator-tiers step waits on it (a step in progress) */
    gate: null as Promise<void> | null,
    reached: null as (() => void) | null,
    /** When set, the next read of the job waits on it (a slow GET /jobs/:id) */
    jobGate: null as Promise<void> | null,
    jobReached: null as (() => void) | null,
    cancels: 0,
    cancelGuards: [] as (string | null)[],
  };
  const job = () => ({ id: 'job-1', kind: RETENTION_PURGE_JOB, status: state.status, result: state.result, lastError: state.lastError, updatedAt: state.updatedAt ?? clock.now().toISOString() });
  const fetcher = {
    async fetch(input: string, init: RequestInit = {}) {
      const path = new URL(input).pathname.replace('/internal/admin', '');
      calls.push({ method: init.method ?? 'GET', path, actor: new Headers(init.headers).get('X-Admin-Actor'), body: init.body ? JSON.parse(String(init.body)) : null });
      const ok = (result: unknown, status = 200) => new Response(JSON.stringify({ success: true, result }), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/retention/purge' && init.method === 'POST') {
        state.starts += 1;
        return ok({ job: job(), existing: false }, 202);
      }
      // The creator-tiers step: nothing due (it can be held mid-step)
      if (path === '/creator-tiers/purge') {
        if (state.gate) {
          const gate = state.gate;
          state.gate = null;
          state.reached?.();
          await gate;
        }
        return ok({ purged: [], failed: [] });
      }
      if (path === '/jobs/job-1/cancel' && init.method === 'POST') {
        // api-videos cancels only a job that has not moved since ifUpdatedBefore
        const before = (init.body ? JSON.parse(String(init.body)) : {}).ifUpdatedBefore as string | undefined;
        state.cancelGuards.push(before ?? null);
        if (!before || job().updatedAt >= before) return new Response(JSON.stringify({ success: false, code: 'job_moved', error: 'moved' }), { status: 409 });
        state.cancels += 1;
        state.status = 'cancelled';
        return ok(job());
      }
      if (path === '/jobs/job-1') {
        if (state.jobGate) {
          const gate = state.jobGate;
          state.jobGate = null;
          state.jobReached?.();
          await gate;
        }
        if (state.status === 'gone') return new Response(JSON.stringify({ success: false, code: 'not_found', error: 'No such job' }), { status: 404 });
        if (state.status === 'busy') return new Response('busy', { status: 503 });
        return ok(job());
      }
      return new Response(JSON.stringify({ success: false, code: 'not_found', error: path }), { status: 404 });
    },
  };
  /** Holds the next creator-tiers step until the returned release() is called; `reached` resolves once it is held. */
  const hold = () => {
    let release!: () => void;
    state.gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (state.reached = r));
    return { release, reached };
  };
  /** Holds the next read of the job until release(); `reached` resolves once the read is in flight. */
  const holdJob = () => {
    let release!: () => void;
    state.jobGate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (state.jobReached = r));
    return { release, reached };
  };
  return { fetcher, calls, state, hold, holdJob };
}

/**
 * Holds the first `n` reads whose SQL matches until all n have read: callers that both read before either writes
 * (a real race, not one left to the scheduler). Returns the restore.
 */
function readBarrier(db: { prepare(sql: string): unknown }, pattern: RegExp, n = 2): () => void {
  let seen = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const prepare = db.prepare.bind(db);
  const hold = async <T>(read: Promise<T>): Promise<T> => {
    const out = await read;
    seen += 1;
    if (seen >= n) open();
    await gate;
    return out;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrap = (stmt: any): any => ({ ...stmt, bind: (...v: unknown[]) => wrap(stmt.bind(...v)), first: () => hold(stmt.first()), all: () => hold(stmt.all()) });
  (db as { prepare: (sql: string) => unknown }).prepare = (sql: string) => (pattern.test(sql) ? wrap(prepare(sql)) : prepare(sql));
  return () => {
    (db as { prepare: unknown }).prepare = prepare;
    open();
  };
}

/** The status Worker's D1: records the statements and answers with changes per statement. */
function fakeStatusDb(opts: { down?: boolean } = {}) {
  const batches: string[][] = [];
  return {
    batches,
    prepare: (sql: string) => ({ sql, bind: (...binds: unknown[]) => ({ sql, binds }) }),
    async batch(statements: { sql: string }[]) {
      if (opts.down) throw new Error('status d1 down');
      batches.push(statements.map((s) => s.sql));
      return statements.map((_, i) => ({ meta: { changes: i + 1 } }));
    },
  };
}

function setup(opts: { statusDown?: boolean; noStatus?: boolean } = {}) {
  clearRetentionCache();
  const clock = fakeClock();
  const db = sqliteD1();
  const videos = fakeVideos(clock);
  const status = fakeStatusDb({ down: opts.statusDown });
  const env = {
    REPORTS_DB: db,
    theme_packages: { list: async () => ({ objects: [], truncated: false }), delete: async () => undefined },
    VIDEOS: videos.fetcher,
    INTERNAL_API_KEY: 'k',
    ...(opts.noStatus ? {} : { STATUS_DB: status }),
  };
  /** One advance at the clock's time, then the clock moves past the poll interval (as the card's next read would). */
  const advance = async (id: string, extra: { budgetMs?: number } = {}) => {
    const run = await advancePurgeRun(env as never, id, { clock: clock.now, ...extra });
    clock.tick(POLL_ADVANCE_MS + 1000);
    return run;
  };
  const start = (purge: 'restorable' | 'errors', trigger: 'manual' | 'schedule' = 'manual', actor: string | null = 'admin-1') => startPurgeRun(db as never, purge, trigger, actor, clock.now());
  return { db, env: env as never, videos, status, clock, advance, start };
}

describe('purge helpers (shared-types retention-purge.ts)', () => {
  it("counts the videos job's purged items and seasons; jobs it only started count when they are purged", () => {
    assert.deepEqual(contentStepResult({ due: 9, purged: 3, started: 2, seasons: 1, failed: 1 }), { purged: 4, failed: 1 });
    assert.deepEqual(contentStepResult(null), { purged: 0, failed: 0 });
    assert.deepEqual(contentStepResult({ purged: 'x' } as never), { purged: 0, failed: 0 });
  });

  it('deletes status incidents and webhooks with their children first, each with the due ranges', () => {
    const due = [{ from: null, before: '2026-11-09T00:00:00.000Z' }];
    const { incidents, webhooks } = statusRestorePurgeSql(due);
    assert.match(incidents[0].sql, /^DELETE FROM incident_updates WHERE incident_id IN \(SELECT id FROM incidents WHERE deleted_at IS NOT NULL AND /);
    assert.match(incidents[1].sql, /^DELETE FROM incidents WHERE deleted_at IS NOT NULL AND /);
    assert.match(webhooks[0].sql, /^DELETE FROM deliveries WHERE subscriber_id IN \(SELECT id FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL AND /);
    assert.match(webhooks[1].sql, /^DELETE FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL AND /);
    for (const s of [...incidents, ...webhooks]) assert.deepEqual(s.binds, incidents[0].binds);
  });

  it('an open-ended due range is bounded below, so an OR of ranges never walks the live (NULL) rows', () => {
    const { sql } = dueRangesSql('deleted_at', [
      { from: null, before: '2026-11-01T00:00:00.000Z' },
      { from: '2026-11-05T00:00:00.000Z', before: '2026-11-09T00:00:00.000Z' },
    ]);
    assert.equal(sql, '((deleted_at IS NOT NULL AND deleted_at < ?) OR (deleted_at >= ? AND deleted_at < ?))');
  });
});

describe('purge runs: start', () => {
  it('starts one run per purge; a second start returns the open one', async () => {
    const { start } = setup();
    const first = await start('restorable');
    assert.equal(first.existing, false);
    assert.equal(first.run.status, 'queued');
    assert.equal(first.run.stepsDone, 0);
    assert.equal(first.run.stepsTotal, RETENTION_PURGE_STEPS.restorable.length);
    assert.equal(first.run.actorId, 'admin-1');
    // Same purge while open: the same run, whoever asks (the schedule too)
    const again = await start('restorable', 'schedule', null);
    assert.equal(again.existing, true);
    assert.equal(again.run.id, first.run.id);
    // The other purge has its own run
    const errors = await start('errors');
    assert.equal(errors.existing, false);
    assert.notEqual(errors.run.id, first.run.id);
    assert.equal(errors.run.stepsTotal, 3);
  });

  it('refuses a second open run even when two starts race past the check', async () => {
    const { db, start } = setup();
    await start('errors');
    await assert.rejects(
      db.prepare("INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, steps, created_at, updated_at) VALUES ('x', 'errors', 'manual', 'running', 0, 3, '{}', 'now', 'now')").run(),
    );
  });

  it('a start that loses the race tries again once, and never fails for it', async () => {
    const { db } = setup();
    let refusals = 1;
    const flaky = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.includes('INSERT INTO retention_purge_runs')) return stmt;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              if (refusals-- > 0) throw new Error('UNIQUE constraint failed: retention_purge_runs.purge');
              return stmt.bind(...args).run();
            },
          }),
        };
      },
    };
    const started = await startPurgeRun(flaky as never, 'errors', 'manual', 'a');
    assert.equal(started.existing, false);
    assert.equal(started.run.status, 'queued');
    // Both tries refused, and the run that won finished already: it is the answer (not a 500) when it started
    // after this start began
    refusals = 2;
    await db.prepare("UPDATE retention_purge_runs SET status = 'succeeded'").run();
    const lost = await startPurgeRun(flaky as never, 'errors', 'manual', 'a', new Date(Date.parse(started.run.createdAt) - 1000));
    assert.equal(lost.existing, true);
    assert.equal(lost.run.id, started.run.id);
    // ...but an older finished run is not: that is an error, not a run to show
    refusals = 2;
    await assert.rejects(startPurgeRun(flaky as never, 'errors', 'manual', 'a', new Date(Date.parse(started.run.createdAt) + 60_000)), /UNIQUE/);
  });

  it('an insert that fails for any other reason is an error, never swallowed as a race', async () => {
    const { db } = setup();
    const broken = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.includes('INSERT INTO retention_purge_runs')) return stmt;
        return { bind: () => ({ run: async () => { throw new Error('D1_ERROR: Network connection lost'); } }) };
      },
    };
    await assert.rejects(startPurgeRun(broken as never, 'errors', 'manual', 'a'), /Network connection lost/);
  });

  it('two starts that both find no open run (a real race) make one run: the loser returns the winner', async () => {
    const { db } = setup();
    const release = readBarrier(db, /FROM retention_purge_runs WHERE purge = \? AND status IN/);
    let a, b;
    try {
      [a, b] = await Promise.all([startPurgeRun(db as never, 'errors', 'manual', 'a'), startPurgeRun(db as never, 'errors', 'schedule', null)]);
    } finally {
      release();
    }
    assert.equal(a.run.id, b.run.id);
    assert.deepEqual([a.existing, b.existing].sort(), [false, true]);
    assert.equal(((await db.prepare('SELECT COUNT(*) AS n FROM retention_purge_runs').first()) as { n: number }).n, 1);
  });

  it('drops finished runs older than 30 days when a new one starts', async () => {
    const { db } = setup();
    await db.prepare("INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, steps, created_at, updated_at) VALUES ('old', 'errors', 'schedule', 'succeeded', 3, 3, '{}', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')").run();
    await db.prepare("INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, steps, created_at, updated_at) VALUES ('recent', 'errors', 'schedule', 'succeeded', 3, 3, '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')").run();
    await startPurgeRun(db as never, 'errors', 'manual', 'a', new Date('2026-12-09T00:00:00.000Z'));
    assert.equal(await getPurgeRun(db as never, 'old'), null);
    assert.ok(await getPurgeRun(db as never, 'recent'));
  });
});

describe('purge runs: advance', () => {
  it('runs the errors purge step by step and records what each step removed', async () => {
    const { advance, start } = setup();
    const { run } = await start('errors');
    const done = await advance(run.id);
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.stepsDone, 3);
    assert.equal(done?.step, null);
    assert.equal(done?.error, null);
    assert.ok(done?.startedAt && done?.finishedAt);
    assert.equal(done?.finishedAt, done?.updatedAt);
    assert.deepEqual(Object.keys(done?.steps ?? {}), ['bundles', 'events', 'source-maps']);
    for (const r of Object.values(done?.steps ?? {})) assert.deepEqual([r?.failed, r?.code], [0, undefined]);
    // A finished run is left as it is
    assert.deepEqual(await advance(run.id), done);
  });

  it('the events step counts the stale groups it removed too', async () => {
    const { db, advance, start, clock } = setup();
    const old = new Date(clock.t - 100 * 86400_000).toISOString();
    for (const id of ['g1', 'g2']) {
      await db.prepare("INSERT INTO error_groups (id, fingerprint, environment, app, kind, message, first_seen, last_seen, updated_at) VALUES (?, ?, 'qa', 'web', 'error', 'Boom', ?, ?, ?)").bind(id, id, old, old, old).run();
    }
    const { run } = await start('errors');
    const done = await advance(run.id);
    assert.equal(done?.steps.events?.purged, 2);
  });

  it('waits on the videos job, then finishes with its counts', async () => {
    const { env, videos, status, advance, start } = setup();
    const { run } = await start('restorable');
    const waiting = await advance(run.id);
    assert.equal(waiting?.status, 'running');
    assert.equal(waiting?.step, 'content');
    assert.equal(waiting?.stepsDone, 5);
    assert.equal(waiting?.steps.content?.jobId, 'job-1');
    assert.ok(waiting?.steps.content?.jobSeenAt);
    // Status step: the incidents' and webhooks' own rows (statements 2 and 4 of the batch)
    assert.equal(waiting?.steps.status?.purged, 2 + 4);
    assert.equal(status.batches.length, 1);
    // The job was started as the admin who pressed the button, named by the run
    const startCall = videos.calls.find((c) => c.path === '/retention/purge');
    assert.deepEqual([startCall?.actor, startCall?.body], ['admin-1', { runId: run.id }]);

    // Still working: the run keeps waiting and does not start another job
    const still = await advance(run.id);
    assert.equal(still?.status, 'running');
    assert.equal(videos.state.starts, 1);

    videos.state.status = 'succeeded';
    const done = await advance(run.id);
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.stepsDone, 6);
    assert.equal(done?.steps.content?.purged, 4 + 2);
    assert.equal(videos.state.starts, 1);
    void env;
  });

  it('a failing step is recorded with its code and reason, the later steps still run, and the run ends failed', async () => {
    const { videos, advance, start } = setup({ statusDown: true });
    const { run } = await start('restorable', 'schedule', null);
    const waiting = await advance(run.id);
    assert.deepEqual([waiting?.steps.status?.code, waiting?.steps.status?.error], ['step_error', 'status d1 down']);
    // The content step after it still started its job
    assert.equal(waiting?.step, 'content');
    assert.equal(waiting?.status, 'running');
    videos.state.status = 'succeeded';
    const done = await advance(run.id);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.error, 'status: status d1 down');
    assert.equal(done?.steps.content?.purged, 6);
  });

  it('ends failed with every reason when the job fails, is gone or was cancelled', async () => {
    for (const [jobStatus, code, reason] of [
      ['failed', 'job_failed', 'content: boom'],
      ['gone', 'job_gone', 'content: The videos purge job is gone'],
      ['cancelled', 'job_cancelled', 'content: The videos purge job was cancelled'],
    ] as const) {
      const { videos, advance, start } = setup({ noStatus: true });
      const { run } = await start('restorable', 'schedule', null);
      await advance(run.id);
      videos.state.status = jobStatus;
      videos.state.lastError = 'boom';
      const done = await advance(run.id);
      assert.equal(done?.status, 'failed', jobStatus);
      assert.equal(done?.steps.status?.code, 'status_unavailable');
      assert.equal(done?.steps.content?.code, code, jobStatus);
      assert.equal(done?.error, `status: The status page database is not connected here; ${reason}`, jobStatus);
      // Scheduled runs start the job as the schedule
      assert.equal(videos.calls.find((c) => c.path === '/retention/purge')?.actor, 'retention-purge-schedule');
    }
  });

  it('a job that stops moving fails the content step after the stuck window, not before', async () => {
    const { videos, advance, start, clock } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    videos.state.updatedAt = clock.now().toISOString();
    clock.tick(RETENTION_PURGE_JOB_STUCK_MS - 60_000);
    assert.equal((await advance(run.id))?.status, 'running', 'inside the window: still waiting');
    clock.tick(2 * 60_000);
    assert.equal(videos.state.cancels, 0);
    const done = await advance(run.id);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.steps.content?.code, 'job_stuck');
    assert.equal(videos.state.cancels, 1, 'the stuck job is cancelled, so it never runs beside the next one');
    // Only while it has not moved for the stuck window: api-videos gets the bound
    // (advance() moved the clock on by POLL_ADVANCE_MS + 1 s after the read)
    assert.equal(videos.state.cancelGuards[0], new Date(clock.t - POLL_ADVANCE_MS - 1000 - RETENTION_PURGE_JOB_STUCK_MS).toISOString());
  });

  it('a transient error reading the job is waiting, until the job has not been seen for the stuck window', async () => {
    const { videos, advance, start, clock } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    videos.state.status = 'busy';
    const busy = await advance(run.id);
    assert.equal(busy?.status, 'running', 'one 503 does not fail the run');
    assert.equal(busy?.steps.content?.code, undefined);
    clock.tick(RETENTION_PURGE_JOB_STUCK_MS + 60_000);
    const stuck = await advance(run.id);
    assert.equal(stuck?.status, 'failed');
    assert.equal(stuck?.steps.content?.code, 'job_stuck');
    assert.equal(videos.calls.filter((c) => c.path === '/jobs/job-1/cancel').length, 0, 'a job that could not be read is never cancelled');
  });

  it('a stuck-job cancel leaves a job that moved since alone (api-videos refuses it)', async () => {
    const { videos, advance, start, clock } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    videos.state.updatedAt = clock.now().toISOString();
    clock.tick(RETENTION_PURGE_JOB_STUCK_MS + 60_000);
    // Revived just now by a Retry, though the read said otherwise: the guard refuses, the step still fails as stuck
    const revived = videos.state.updatedAt;
    videos.state.updatedAt = clock.now().toISOString();
    const original = videos.fetcher.fetch.bind(videos.fetcher);
    let first = true;
    videos.fetcher.fetch = async (input: string, init?: RequestInit) => {
      if (first && new URL(input).pathname.endsWith('/jobs/job-1')) {
        first = false;
        return new Response(JSON.stringify({ success: true, result: { id: 'job-1', kind: RETENTION_PURGE_JOB, status: 'running', result: null, lastError: null, updatedAt: revived } }), { status: 200 });
      }
      return original(input, init);
    };
    const done = await advance(run.id);
    assert.equal(done?.steps.content?.code, 'job_stuck');
    assert.equal(videos.state.cancels, 0, 'the job that moved was not cancelled');
    assert.equal(videos.state.cancelGuards.length, 1);
  });

  it('with no sighting of the job saved, the stuck window counts from the run as read, not from this claim', async () => {
    const { db, videos, advance, start, clock } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    // An older run's row: waiting on its job, last saved 50 minutes ago, no jobSeenAt
    const old = new Date(clock.t - 50 * 60_000).toISOString();
    await db.prepare("UPDATE retention_purge_runs SET steps = json_remove(steps, '$.content.jobSeenAt'), updated_at = ? WHERE id = ?").bind(old, run.id).run();
    videos.state.status = 'busy';
    const done = await advance(run.id);
    assert.equal(done?.steps.content?.code, 'job_stuck');
    assert.equal(done?.steps.content?.jobSeenAt, old);
  });

  it('counts items a step could not delete as a partial failure', async () => {
    const { videos, advance, start } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    videos.state.status = 'succeeded';
    videos.state.result = { purged: 1, started: 0, seasons: 0, failed: 2 };
    const done = await advance(run.id);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.error, 'content: 2 not deleted');
    assert.deepEqual([done?.steps.content?.purged, done?.steps.content?.failed, done?.steps.content?.code], [1, 2, 'not_deleted']);
  });

  it('stops starting steps once its budget is spent; the next advance goes on once the run is idle', async () => {
    const { advance, start, clock } = setup();
    const { run } = await start('errors');
    const first = await advance(run.id, { budgetMs: -1 });
    assert.equal(first?.status, 'running');
    assert.equal(first?.stepsDone, 1);
    assert.equal(first?.step, 'events');
    // Running and recent: another advancer would be stealing it
    assert.equal(claimable(first, clock.t), false);
    assert.deepEqual(await advance(run.id), first);
    clock.tick(STALE_MS);
    const second = await advance(run.id);
    assert.equal(second?.status, 'succeeded');
    assert.equal(second?.stepsDone, 3);
  });
});

describe('purge runs: two advancers', () => {
  it('two advancers that both read a queued run (a real race) claim it once', async () => {
    const { db, env, videos, start, clock } = setup();
    const { run } = await start('restorable');
    const release = readBarrier(db, /FROM retention_purge_runs WHERE id = \?$/);
    let a, b;
    try {
      [a, b] = await Promise.all([advancePurgeRun(env, run.id, { clock: clock.now }), advancePurgeRun(env, run.id, { clock: clock.now })]);
    } finally {
      release();
    }
    assert.equal(videos.calls.filter((c) => c.path === '/creator-tiers/purge').length, 1, 'one advancer ran the steps');
    assert.equal(videos.state.starts, 1, 'one videos job');
    // The winner ran to the videos job; the loser's claim found the run taken and returned it as it stood then
    const [winner, loser] = a?.step === 'content' ? [a, b] : [b, a];
    assert.equal(winner?.step, 'content');
    assert.deepEqual([loser?.status, loser?.stepsDone], ['running', 0]);
    assert.equal((await getPurgeRun(db as never, run.id))?.stepsDone, 5);
  });

  it('a read of the job that takes longer than 3 s is never doubled: only STALE_MS takes it over', async () => {
    const { db, env, videos, start, clock, advance } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    const held = videos.holdJob();
    const a = advancePurgeRun(env, run.id, { clock: clock.now });
    await held.reached;
    // A is reading the job; the card polls 5 s later
    clock.tick(5_000);
    const during = await getPurgeRun(db as never, run.id);
    assert.equal(during?.steps.content?.checking, true);
    assert.equal(waitsOnJob(during, clock.t), false);
    assert.equal(claimable(during, clock.t), false);
    const b = await advancePurgeRun(env, run.id, { clock: clock.now });
    assert.equal(b?.steps.content?.checking, true, 'B left it alone');
    assert.equal(videos.calls.filter((c) => c.path === '/jobs/job-1').length, 1, 'one read in flight');
    // A read that never comes back is taken over once the run is quiet for STALE_MS
    assert.equal(claimable(during, clock.t + STALE_MS), true);
    videos.state.status = 'succeeded';
    held.release();
    const done = await a;
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.steps.content?.checking, undefined, 'cleared by the save');
    assert.equal((await getPurgeRun(db as never, run.id))?.steps.content?.checking, undefined);
  });

  it('a run whose advancer stopped mid-read is taken again once stale, and finishes', async () => {
    const { db, env, videos, start, clock, advance } = setup();
    const { run } = await start('restorable');
    await advance(run.id);
    // The advancer died after its claim: checking left set
    await db.prepare("UPDATE retention_purge_runs SET steps = json_set(steps, '$.content.checking', json('true')), updated_at = ? WHERE id = ?").bind(clock.now().toISOString(), run.id).run();
    clock.tick(5_000);
    assert.equal((await advancePurgeRun(env, run.id, { clock: clock.now }))?.steps.content?.checking, true, 'not yet');
    clock.tick(STALE_MS);
    assert.equal(waitsOnJob(await getPurgeRun(db as never, run.id), clock.t), true);
    videos.state.status = 'succeeded';
    const done = await advancePurgeRun(env, run.id, { clock: clock.now });
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.steps.content?.checking, undefined);
  });

  it('an advancer never takes a run another one is running mid-step', async () => {
    const { db, env, videos, start, clock } = setup();
    const { run } = await start('restorable');
    const held = videos.hold();
    const a = advancePurgeRun(env, run.id, { clock: clock.now });
    await held.reached;
    // A is inside the creator-tiers step; B arrives a moment later
    clock.tick(5_000);
    const b = await advancePurgeRun(env, run.id, { clock: clock.now });
    assert.equal(b?.status, 'running');
    assert.equal(b?.step, 'creator-tiers');
    assert.equal(videos.calls.filter((c) => c.path === '/creator-tiers/purge').length, 1, 'B ran no step');
    held.release();
    const done = await a;
    assert.equal(done?.step, 'content');
    assert.equal(videos.state.starts, 1, 'one videos job');
    assert.equal((await getPurgeRun(db as never, run.id))?.stepsDone, 5);
  });

  it('an advancer whose run was taken over (it went quiet too long) stops at its next save and never overwrites', async () => {
    const { db, env, videos, start, clock } = setup();
    const { run } = await start('restorable');
    const held = videos.hold();
    const a = advancePurgeRun(env, run.id, { clock: clock.now });
    await held.reached;
    // A is stuck in its step past STALE_MS: the cron's advancer B takes the run and gets to the videos job
    clock.tick(STALE_MS + 1000);
    const b = await advancePurgeRun(env, run.id, { clock: clock.now });
    assert.equal(b?.step, 'content');
    assert.equal(b?.stepsDone, 5);
    const afterB = await getPurgeRun(db as never, run.id);
    held.release();
    const fromA = await a;
    // A's save was fenced out: it returns the run as B left it, and the row is untouched
    assert.deepEqual(fromA, afterB);
    assert.deepEqual(await getPurgeRun(db as never, run.id), afterB);
    assert.equal(videos.state.starts, 1);
  });

  it('the schedule and Purge now leave a run that is being worked on to its advancer', async () => {
    const { env, videos, start, clock } = setup();
    const { run } = await start('errors');
    const first = await advancePurgeRun(env, run.id, { clock: clock.now, budgetMs: -1 });
    assert.equal(first?.status, 'running');
    // runScheduledPurge finds the open run and does not advance it (it is not claimable now)
    const scheduled = await runScheduledPurge(env, 'errors', clock.now());
    assert.equal(scheduled?.id, run.id);
    assert.equal(scheduled?.stepsDone, 1);
    void videos;
  });
});

describe('purge runs: schedule and resume', () => {
  it('the schedule makes the same kind of run, with no actor', async () => {
    const { env, db } = setup();
    const run = await runScheduledPurge(env, 'errors');
    assert.equal(run?.trigger, 'schedule');
    assert.equal(run?.actorId, null);
    assert.equal(run?.status, 'succeeded');
    assert.equal((await latestPurgeRuns(db as never)).errors?.id, run?.id);
  });

  it('the schedule joins a queued run instead of starting another', async () => {
    const { env, start } = setup();
    const manual = await start('errors');
    const scheduled = await runScheduledPurge(env, 'errors');
    assert.equal(scheduled?.id, manual.run.id);
    assert.equal(scheduled?.trigger, 'manual');
    assert.equal(scheduled?.status, 'succeeded');
  });

  it('the 5-minute cron advances open runs that have not moved for two minutes', async () => {
    const { env, db } = setup();
    // A run started a moment from now (the cron's clock never runs behind the Worker's, so the times are ahead)
    const start = Date.now() + 60_000;
    const { run } = await startPurgeRun(db as never, 'errors', 'manual', 'a', new Date(start));
    assert.equal(await resumeStalePurgeRuns(env, new Date(start + STALE_MS - 1000)), 0);
    assert.equal(await resumeStalePurgeRuns(env, new Date(start + STALE_MS + 1000)), 1);
    assert.equal((await getPurgeRun(db as never, run.id))?.status, 'succeeded');
  });

  it('a tick run by hand for its hour (scheduledTime at the top of the hour, in the past) still claims and resumes', async () => {
    const { env, db, start } = setup();
    const topOfHour = new Date(Date.now() - 40 * 60_000);
    // A run that moved a moment ago (after the tick's time): judged on the Worker's clock, not 40 minutes back
    const { run } = await start('errors');
    const scheduled = await runScheduledPurge(env, 'errors', topOfHour);
    assert.equal(scheduled?.id, run.id);
    assert.equal(scheduled?.status, 'succeeded', 'the queued run was claimed and run');
    // A new run is never dated before the run it follows
    const next = await runScheduledPurge(env, 'errors', topOfHour);
    assert.ok(Date.parse(next!.createdAt) >= Date.parse(scheduled!.createdAt));
    assert.equal((await latestPurgeRuns(db as never)).errors?.id, next?.id);
    // A run left mid-way two minutes ago is resumed by a tick dated 40 minutes back
    const { run: mid } = await startPurgeRun(db as never, 'restorable', 'manual', 'a', new Date());
    await db.prepare("UPDATE retention_purge_runs SET status = 'running', updated_at = ? WHERE id = ?").bind(new Date(Date.now() - STALE_MS - 1000).toISOString(), mid.id).run();
    assert.equal(await resumeStalePurgeRuns(env, topOfHour), 1);
  });

  it("the schedule and the cron judge and advance on the time they were given, not the Worker's clock", async () => {
    const { env, db, start, clock } = setup();
    const { run } = await start('errors');
    await advancePurgeRun(env, run.id, { clock: clock.now, budgetMs: -1 });
    // Moved just now by the real clock; ten minutes later by the schedule's
    const later = new Date(Date.now() + 10 * 60_000);
    const scheduled = await runScheduledPurge(env, 'errors', later);
    assert.equal(scheduled?.status, 'succeeded');
    assert.ok(Date.parse(scheduled!.updatedAt) >= later.getTime(), 'saved on the clock seeded from now');
    const other = await start('restorable');
    await advancePurgeRun(env, other.run.id, { clock: clock.now, budgetMs: -1 });
    assert.equal(await resumeStalePurgeRuns(env, new Date(Date.now() + 10 * 60_000)), 1);
    const resumed = await getPurgeRun(db as never, other.run.id);
    assert.notEqual(resumed?.stepsDone, 1, 'the cron advanced it on its own time');
  });

  it('only a run waiting on the job is read again by the polling', () => {
    const base = { id: 'r', purge: 'restorable', trigger: 'manual', status: 'running', stepsDone: 5, stepsTotal: 6, step: 'content', steps: { content: { purged: 0, failed: 0, jobId: 'j' } }, error: null, actorId: 'a', createdAt: '2026-12-09T10:00:00.000Z', startedAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:00:00.000Z', finishedAt: null } as const;
    const later = Date.parse('2026-12-09T10:00:10.000Z');
    assert.equal(waitsOnJob(base as never, later), true);
    assert.equal(claimable(base as never, later), true);
    assert.equal(waitsOnJob(base as never, Date.parse('2026-12-09T10:00:01.000Z')), false, 'not more than every 3 s');
    assert.equal(waitsOnJob({ ...base, step: 'status' } as never, later), false);
    assert.equal(claimable({ ...base, step: 'status' } as never, later), false, 'a step in progress is not taken');
    assert.equal(waitsOnJob({ ...base, status: 'succeeded' } as never, later), false);
    assert.equal(waitsOnJob(null, later), false);
    const checking = { ...base, steps: { content: { ...base.steps.content, checking: true } } };
    assert.equal(waitsOnJob(checking as never, later), false, 'a read in flight is not read again');
    assert.equal(claimable(checking as never, later), false);
    assert.equal(claimable(checking as never, Date.parse('2026-12-09T10:00:00.000Z') + STALE_MS), true, 'until it is stale');
    // A read that never came back (its advancer stopped): the card's polling takes it once stale, not only the cron
    assert.equal(waitsOnJob(checking as never, Date.parse('2026-12-09T10:00:00.000Z') + STALE_MS - 1), false);
    assert.equal(waitsOnJob(checking as never, Date.parse('2026-12-09T10:00:00.000Z') + STALE_MS), true);
  });
});

describe('/api/retention/purges', () => {
  function app(roles: string[], env: unknown) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} };
    const hono = new Hono();
    hono.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'admin-1', roles } as never);
      await next();
    });
    hono.route('/api/retention', router);
    const req = (path: string, init?: RequestInit) => hono.request(path, init, env as never, ctx as never);
    return { req, settle: () => Promise.all(pending) };
  }
  const post = { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } };

  it('shows the latest runs to every admin; only super admins may run them', async () => {
    const { env } = setup();
    for (const [role, canRun] of [['moderator', false], ['admin', false], ['super_admin', true]] as const) {
      const res = await app([role], env).req('/api/retention/purges');
      assert.equal(res.status, 200, role);
      assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
      const body = (await res.json()) as any;
      assert.deepEqual(body.result, { canRun, runs: { restorable: null, errors: null } }, role);
    }
  });

  it('refuses Purge now without ops:manage, and an unknown purge', async () => {
    const { env, db } = setup();
    const admin = await app(['admin'], env).req('/api/retention/purges/errors', post);
    assert.equal(admin.status, 403);
    const unknown = await app(['super_admin'], env).req('/api/retention/purges/everything', post);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await latestPurgeRuns(db as never), { restorable: null, errors: null });
  });

  it('starts a run, audits it once, advances it after the response; a second press returns the open run', async () => {
    const { env, db } = setup();
    const a = app(['super_admin'], env);
    const res = await a.req('/api/retention/purges/restorable', post);
    assert.equal(res.status, 202);
    const body = (await res.json()) as any;
    assert.equal(body.result.existing, false);
    assert.equal(body.result.run.status, 'queued');
    assert.equal(body.result.run.actorId, 'admin-1');
    await a.settle();
    // Waiting on the videos job now: a second press is the same run, not audited again
    const again = (await (await a.req('/api/retention/purges/restorable', post)).json()) as any;
    assert.equal(again.result.existing, true);
    assert.equal(again.result.run.id, body.result.run.id);
    await a.settle();
    const audit = (await db.prepare('SELECT key, new_value, actor_id FROM site_settings_log WHERE key = ?').bind(RETENTION_PURGE_AUDIT_KEY).all<any>()).results;
    assert.equal(audit.length, 1);
    assert.deepEqual(JSON.parse(audit[0].new_value), { purge: 'restorable', runId: body.result.run.id });
    assert.equal(audit[0].actor_id, 'admin-1');
  });

  it('a second press while the run is mid-step does not start another advancer', async () => {
    const { env, videos } = setup();
    const a = app(['super_admin'], env);
    const held = videos.hold();
    await a.req('/api/retention/purges/restorable', post);
    await held.reached;
    const again = (await (await a.req('/api/retention/purges/restorable', post)).json()) as any;
    assert.equal(again.result.existing, true);
    held.release();
    await a.settle();
    assert.equal(videos.calls.filter((c) => c.path === '/creator-tiers/purge').length, 1);
    assert.equal(videos.state.starts, 1);
  });

  it("the card's polling moves a run on once its job is done", async () => {
    const { env, db, videos } = setup();
    const a = app(['super_admin'], env);
    const { result } = (await (await a.req('/api/retention/purges/restorable', post)).json()) as any;
    await a.settle();
    assert.equal((await getPurgeRun(db as never, result.run.id))?.step, 'content');
    videos.state.status = 'succeeded';
    // Old enough to be read again (POLL_ADVANCE_MS)
    await db.prepare('UPDATE retention_purge_runs SET updated_at = ? WHERE id = ?').bind(new Date(Date.now() - 60_000).toISOString(), result.run.id).run();
    const view = (await (await a.req('/api/retention/purges')).json()) as any;
    assert.equal(view.result.runs.restorable.status, 'succeeded');
    assert.equal(view.result.runs.restorable.stepsDone, 6);
  });

  it('raw step errors and the job id go to ops:read roles only; moderators get the codes', async () => {
    const { env } = setup({ statusDown: true });
    const a = app(['super_admin'], env);
    await a.req('/api/retention/purges/restorable', post);
    await a.settle();
    const admin = ((await (await app(['admin'], env).req('/api/retention/purges')).json()) as any).result.runs.restorable;
    assert.equal(admin.steps.status.error, 'status d1 down');
    assert.equal(admin.steps.content.jobId, 'job-1');
    const moderator = ((await (await app(['moderator'], env).req('/api/retention/purges')).json()) as any).result.runs.restorable;
    assert.deepEqual(moderator.steps.status, { purged: 0, failed: 0, code: 'step_error', error: 'hidden' });
    assert.equal(moderator.steps.content.jobId, undefined);
    assert.equal(moderator.steps.content.jobSeenAt, undefined);
  });
});
