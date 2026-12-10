/**
 * Retention purges with a record (#1432, lib/retention-purge.ts): one run per purge for the schedule and
 * "Purge now", idempotent starts, step-by-step progress, a failing step that is recorded and does not stop the
 * others, the videos step waiting on its admin job, the 5-minute resume, and the /api/retention/purges routes
 * (super admins only, audited). Real migrations on node:sqlite, a fake api-videos and a fake STATUS_DB.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { clearRetentionCache, contentStepResult, statusRestorePurgeSql, RETENTION_PURGE_AUDIT_KEY, RETENTION_PURGE_JOB, RETENTION_PURGE_STEPS } from '@al-ummah/shared-types';
import router from '../src/routers/retention.router';
import { advancePurgeRun, getPurgeRun, latestPurgeRuns, resumeStalePurgeRuns, runScheduledPurge, STALE_MS, startPurgeRun, waitsOnJob } from '../src/lib/retention-purge';
import { sqliteD1 } from './d1-sqlite';

type JobStatus = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled' | 'gone';

/** api-videos' /internal/admin/retention/purge and /jobs/:id as the content step calls them. */
function fakeVideos() {
  const calls: { method: string; path: string; actor: string | null }[] = [];
  const state = { status: 'running' as JobStatus, starts: 0, result: { purged: 4, started: 1, seasons: 2, failed: 0 } as Record<string, number>, lastError: null as string | null };
  const job = () => ({ id: 'job-1', kind: RETENTION_PURGE_JOB, status: state.status, result: state.result, lastError: state.lastError });
  const fetcher = {
    async fetch(input: string, init: RequestInit = {}) {
      const path = new URL(input).pathname.replace('/internal/admin', '');
      calls.push({ method: init.method ?? 'GET', path, actor: new Headers(init.headers).get('X-Admin-Actor') });
      const ok = (result: unknown, status = 200) => new Response(JSON.stringify({ success: true, result }), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/retention/purge' && init.method === 'POST') {
        state.starts += 1;
        return ok({ job: job(), existing: false }, 202);
      }
      // The creator-tiers step: nothing due
      if (path === '/creator-tiers/purge') return ok({ purged: [], failed: [] });
      if (path === '/jobs/job-1') {
        if (state.status === 'gone') return new Response(JSON.stringify({ success: false, code: 'not_found', error: 'No such job' }), { status: 404 });
        return ok(job());
      }
      return new Response(JSON.stringify({ success: false, code: 'not_found', error: path }), { status: 404 });
    },
  };
  return { fetcher, calls, state };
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
  const db = sqliteD1();
  const videos = fakeVideos();
  const status = fakeStatusDb({ down: opts.statusDown });
  const env = {
    REPORTS_DB: db,
    theme_packages: { list: async () => ({ objects: [], truncated: false }), delete: async () => undefined },
    VIDEOS: videos.fetcher,
    INTERNAL_API_KEY: 'k',
    ...(opts.noStatus ? {} : { STATUS_DB: status }),
  };
  return { db, env: env as never, videos, status };
}

describe('purge helpers (shared-types retention-purge.ts)', () => {
  it("counts the videos job's purged, started and seasons as removed, and its failures", () => {
    assert.deepEqual(contentStepResult({ due: 9, purged: 3, started: 2, seasons: 1, failed: 1 }), { purged: 6, failed: 1 });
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
});

describe('purge runs: start', () => {
  it('starts one run per purge; a second start returns the open one', async () => {
    const { db } = setup();
    const first = await startPurgeRun(db as never, 'restorable', 'manual', 'admin-1');
    assert.equal(first.existing, false);
    assert.equal(first.run.status, 'queued');
    assert.equal(first.run.stepsDone, 0);
    assert.equal(first.run.stepsTotal, RETENTION_PURGE_STEPS.restorable.length);
    assert.equal(first.run.actorId, 'admin-1');
    // Same purge while open: the same run, whoever asks (the schedule too)
    const again = await startPurgeRun(db as never, 'restorable', 'schedule', null);
    assert.equal(again.existing, true);
    assert.equal(again.run.id, first.run.id);
    // The other purge has its own run
    const errors = await startPurgeRun(db as never, 'errors', 'manual', 'admin-1');
    assert.equal(errors.existing, false);
    assert.notEqual(errors.run.id, first.run.id);
    assert.equal(errors.run.stepsTotal, 3);
  });

  it('refuses a second open run even when two starts race past the check', async () => {
    const { db } = setup();
    await startPurgeRun(db as never, 'errors', 'manual', 'a');
    await assert.rejects(
      db.prepare("INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, steps, created_at, updated_at) VALUES ('x', 'errors', 'manual', 'running', 0, 3, '{}', 'now', 'now')").run(),
    );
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
    const { db, env } = setup();
    const { run } = await startPurgeRun(db as never, 'errors', 'manual', 'admin-1');
    const done = await advancePurgeRun(env, run.id);
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.stepsDone, 3);
    assert.equal(done?.step, null);
    assert.equal(done?.error, null);
    assert.ok(done?.startedAt && done?.finishedAt);
    assert.deepEqual(Object.keys(done?.steps ?? {}), ['bundles', 'events', 'source-maps']);
    for (const r of Object.values(done?.steps ?? {})) assert.equal(r?.failed, 0);
    // A finished run is left as it is
    assert.deepEqual(await advancePurgeRun(env, run.id), done);
  });

  it('waits on the videos job, then finishes with its counts', async () => {
    const { db, env, videos, status } = setup();
    const { run } = await startPurgeRun(db as never, 'restorable', 'manual', 'admin-1');
    const waiting = await advancePurgeRun(env, run.id);
    assert.equal(waiting?.status, 'running');
    assert.equal(waiting?.step, 'content');
    assert.equal(waiting?.stepsDone, 5);
    assert.equal(waiting?.steps.content?.jobId, 'job-1');
    // Status step: the incidents' and webhooks' own rows (statements 2 and 4 of the batch)
    assert.equal(waiting?.steps.status?.purged, 2 + 4);
    assert.equal(status.batches.length, 1);
    // The job was started as the admin who pressed the button
    assert.deepEqual(videos.calls.filter((c) => c.path === '/retention/purge').map((c) => c.actor), ['admin-1']);

    // Still working: the run keeps waiting and does not start another job
    const still = await advancePurgeRun(env, run.id);
    assert.equal(still?.status, 'running');
    assert.equal(videos.state.starts, 1);

    videos.state.status = 'succeeded';
    const done = await advancePurgeRun(env, run.id);
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.stepsDone, 6);
    assert.deepEqual(done?.steps.content, { purged: 4 + 1 + 2, failed: 0, jobId: 'job-1' });
    assert.equal(videos.state.starts, 1);
  });

  it('a failing step is recorded with its reason, the later steps still run, and the run ends failed', async () => {
    const { db, env, videos } = setup({ statusDown: true });
    const { run } = await startPurgeRun(db as never, 'restorable', 'schedule', null);
    const waiting = await advancePurgeRun(env, run.id);
    assert.equal(waiting?.steps.status?.error, 'status d1 down');
    // The content step after it still started its job
    assert.equal(waiting?.step, 'content');
    assert.equal(waiting?.status, 'running');
    videos.state.status = 'succeeded';
    const done = await advancePurgeRun(env, run.id);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.error, 'status: status d1 down');
    assert.equal(done?.steps.content?.purged, 7);
  });

  it('ends failed with every reason when the job fails or is gone', async () => {
    for (const [jobStatus, reason] of [
      ['failed', 'content: boom'],
      ['gone', 'content: The videos purge job is gone'],
      ['cancelled', 'content: The videos purge job was cancelled'],
    ] as const) {
      const { db, env, videos } = setup({ noStatus: true });
      const { run } = await startPurgeRun(db as never, 'restorable', 'schedule', null);
      await advancePurgeRun(env, run.id);
      videos.state.status = jobStatus;
      videos.state.lastError = 'boom';
      const done = await advancePurgeRun(env, run.id);
      assert.equal(done?.status, 'failed', jobStatus);
      assert.equal(done?.error, `status: The status page database is not connected here; ${reason}`, jobStatus);
      // Scheduled runs start the job as the schedule
      assert.equal(videos.calls.find((c) => c.path === '/retention/purge')?.actor, 'retention-purge-schedule');
    }
  });

  it('counts items a step could not delete as a failure', async () => {
    const { db, env, videos } = setup();
    const { run } = await startPurgeRun(db as never, 'restorable', 'manual', 'a');
    await advancePurgeRun(env, run.id);
    videos.state.status = 'succeeded';
    videos.state.result = { purged: 1, started: 0, seasons: 0, failed: 2 };
    const done = await advancePurgeRun(env, run.id);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.error, 'content: 2 not deleted');
    assert.deepEqual(done?.steps.content, { purged: 1, failed: 2, jobId: 'job-1' });
  });

  it('two advancers never run the same steps (the claim compares updated_at)', async () => {
    const { db, env, videos } = setup();
    const { run } = await startPurgeRun(db as never, 'restorable', 'manual', 'a');
    const [a, b] = await Promise.all([advancePurgeRun(env, run.id), advancePurgeRun(env, run.id)]);
    assert.ok(a && b);
    assert.equal(videos.state.starts, 1, 'one videos job');
  });

  it('stops starting steps once its budget is spent and goes on next time', async () => {
    const { db, env } = setup();
    const { run } = await startPurgeRun(db as never, 'errors', 'manual', 'a');
    const first = await advancePurgeRun(env, run.id, { budgetMs: -1 });
    assert.equal(first?.status, 'running');
    assert.equal(first?.stepsDone, 1);
    assert.equal(first?.step, 'events');
    const second = await advancePurgeRun(env, run.id);
    assert.equal(second?.status, 'succeeded');
    assert.equal(second?.stepsDone, 3);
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

  it('the schedule joins a run that is already open instead of starting another', async () => {
    const { env, db } = setup();
    const manual = await startPurgeRun(db as never, 'errors', 'manual', 'admin-1');
    const scheduled = await runScheduledPurge(env, 'errors');
    assert.equal(scheduled?.id, manual.run.id);
    assert.equal(scheduled?.trigger, 'manual');
  });

  it('the 5-minute cron advances open runs that have not moved for two minutes', async () => {
    const { env, db } = setup();
    const { run } = await startPurgeRun(db as never, 'errors', 'manual', 'a', new Date('2026-12-09T10:00:00.000Z'));
    assert.equal(await resumeStalePurgeRuns(env, new Date(Date.parse('2026-12-09T10:00:00.000Z') + STALE_MS - 1000)), 0);
    assert.equal(await resumeStalePurgeRuns(env, new Date(Date.parse('2026-12-09T10:00:00.000Z') + STALE_MS + 1000)), 1);
    assert.equal((await getPurgeRun(db as never, run.id))?.status, 'succeeded');
  });

  it('only a run waiting on the job is read again by the polling', () => {
    const base = { id: 'r', purge: 'restorable', trigger: 'manual', status: 'running', stepsDone: 5, stepsTotal: 6, step: 'content', steps: { content: { purged: 0, failed: 0, jobId: 'j' } }, error: null, actorId: 'a', createdAt: '2026-12-09T10:00:00.000Z', startedAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:00:00.000Z', finishedAt: null } as const;
    const later = Date.parse('2026-12-09T10:00:10.000Z');
    assert.equal(waitsOnJob(base as never, later), true);
    assert.equal(waitsOnJob(base as never, Date.parse('2026-12-09T10:00:01.000Z')), false, 'not more than every 3 s');
    assert.equal(waitsOnJob({ ...base, step: 'status' } as never, later), false);
    assert.equal(waitsOnJob({ ...base, status: 'succeeded' } as never, later), false);
    assert.equal(waitsOnJob(null, later), false);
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
    assert.deepEqual((await latestPurgeRuns(db as never)), { restorable: null, errors: null });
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

  it("the card's polling moves a run on once its job is done", async () => {
    const { env, db, videos } = setup();
    const a = app(['super_admin'], env);
    const { result } = (await (await a.req('/api/retention/purges/restorable', post)).json()) as any;
    await a.settle();
    assert.equal((await getPurgeRun(db as never, result.run.id))?.step, 'content');
    videos.state.status = 'succeeded';
    // Old enough to be read again (POLL_ADVANCE_MS)
    await db.prepare('UPDATE retention_purge_runs SET updated_at = ? WHERE id = ?').bind('2026-01-01T00:00:00.000Z', result.run.id).run();
    const view = (await (await a.req('/api/retention/purges')).json()) as any;
    assert.equal(view.result.runs.restorable.status, 'succeeded');
    assert.equal(view.result.runs.restorable.stepsDone, 6);
  });
});
