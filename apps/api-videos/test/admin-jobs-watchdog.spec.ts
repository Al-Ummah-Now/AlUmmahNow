/**
 * The stalled-job watchdog (#2458 review S3; lib/admin/jobs.ts sweepStalledJobs): an unfinished job whose row stopped
 * moving is sent again once (a delivery that runs only while the row is as it was), and stopped as failed with its
 * Errors page item if it still does not move. Real SQLite with the search migrations.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	STALLED_AFTER_MS,
	STALLED_STOP_REASON,
	STOP_AFTER_RESEND_MS,
	WATCHDOG_BATCH,
	createJob,
	getJob,
	handleAdminJobBatch,
	lastWatchdogRun,
	sweepStalledJobs,
	type JobMessage,
} from '../src/lib/admin/jobs';
import type { AdminJob } from '@al-ummah/shared-types';
import { JobsQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const KIND = 'discovery.rank' as const;

function setup() {
	const db = new SqliteD1();
	const env = { SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue() };
	return { db, env };
}

/** A job as it is when its row last moved `ago` ms before now (its delivery lost, or its consumer killed). */
async function stalledJob(env: ReturnType<typeof setup>['env'], ago: number, status = 'running', extra: Record<string, string | null> = {}) {
	const job = await createJob(env as never, { kind: KIND, targetKind: 'video', targetId: `discovery-${crypto.randomUUID()}`, actorId: 'system' });
	const at = new Date(Date.now() - ago).toISOString();
	const sets = Object.keys(extra).map((k) => `, ${k} = ?`).join('');
	env.SEARCH_DB.db.prepare(`UPDATE admin_jobs SET status = ?, updated_at = ?${sets} WHERE id = ?`).run(status, at, ...Object.values(extra), job.id);
	env.ADMIN_JOBS_QUEUE.sent.length = 0;
	return (await getJob(env as never, job.id))!;
}

const logEvents = (db: SqliteD1, id: string) => (db.db.prepare('SELECT event FROM admin_job_log WHERE job_id = ? ORDER BY id').all(id) as Array<{ event: string }>).map((r) => r.event);

describe('stalled-job watchdog', () => {
	it('sends a stalled job again once, as a delivery that runs only while the row is unchanged', async () => {
		const { db, env } = setup();
		const job = await stalledJob(env, STALLED_AFTER_MS + 60_000);
		const run = await sweepStalledJobs(env as never, { by: 'usr_admin' });
		assert.deepEqual({ checked: run.checked, resent: run.resent, stopped: run.stopped, more: run.more, by: run.by }, { checked: 1, resent: 1, stopped: 0, more: false, by: 'usr_admin' });
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 1);
		const body = env.ADMIN_JOBS_QUEUE.sent[0].body as { payload: { jobId: string; ifUnmovedSince: string } };
		assert.deepEqual([body.payload.jobId, body.payload.ifUnmovedSince], [job.id, job.updatedAt]);
		assert.equal(logEvents(db, job.id).at(-1), 'stalled');
		assert.deepEqual(await lastWatchdogRun(env as never), run, 'the run is kept for Operations › Jobs');

		// The next run, before the stop time: nothing more is sent
		assert.equal((await sweepStalledJobs(env as never)).resent, 0);
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 1);

		// The delivery runs the job (the row is still as it was), and it finishes
		let ran = 0;
		const messages: JobMessage[] = [{ body, attempts: 1, ack() {}, retry() {} }];
		await handleAdminJobBatch({ messages }, env as never, { [KIND]: async () => (ran++, { done: true }) });
		assert.equal(ran, 1);
		assert.equal((await getJob(env as never, job.id))!.status, 'succeeded');
	});

	it('a late original cannot claim the delayed step scheduled by the watchdog delivery', async () => {
		const { env } = setup();
		const job = await createJob(env as never, { kind: KIND, targetKind: 'video', targetId: 'discovery', actorId: 'system' });
		const original = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
		await sweepStalledJobs(env as never, { now: Date.now() + STALLED_AFTER_MS + 1000 });
		const resend = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
		let runs = 0;
		const deliver = (body: unknown, retry: () => void = () => assert.fail('unexpected retry'), clock = Date.now) =>
			handleAdminJobBatch({ messages: [{ body, attempts: 1, ack() {}, retry }] }, env as never, {
				[KIND]: async () => ++runs === 1 ? { done: false, params: { step: 2 }, delaySeconds: 3600 } : { done: true },
			}, undefined, clock);
		await deliver(resend);
		await deliver(original);
		assert.equal(runs, 1);
		assert.deepEqual(env.ADMIN_JOBS_QUEUE.sent.map((m) => m.delaySeconds), [3600]);
		const next = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
		let early = false;
		await deliver(next, () => { early = true; });
		assert.ok(early);
		assert.equal(runs, 1);
		const due = Date.parse((await getJob(env as never, job.id))!.nextRunAt!);
		await deliver(original, undefined, () => due);
		assert.equal(runs, 1, 'the stale original still cannot claim the next step when it becomes due');
		await deliver(next, undefined, () => due);
		assert.equal(runs, 2);
		assert.equal((await getJob(env as never, job.id))?.status, 'succeeded');
	});

	it('stops a job that still has not moved after it was sent again: failed, with why, and the Errors page item', async () => {
		const { db, env } = setup();
		const job = await stalledJob(env, STALLED_AFTER_MS + 60_000, 'queued');
		await sweepStalledJobs(env as never);
		const flagged: Array<[string, string]> = [];
		const later = Date.now() + STOP_AFTER_RESEND_MS + 60_000;
		const run = await sweepStalledJobs(env as never, { now: later, onFailed: async (j: AdminJob, error: string) => void flagged.push([j.id, error]) });
		assert.deepEqual([run.resent, run.stopped], [0, 1]);
		const stopped = (await getJob(env as never, job.id))!;
		assert.equal(stopped.status, 'failed');
		assert.equal(stopped.lastError, STALLED_STOP_REASON);
		assert.ok(stopped.finishedAt);
		assert.deepEqual(flagged, [[job.id, STALLED_STOP_REASON]]);
		assert.deepEqual(logEvents(db, job.id).slice(-2), ['stalled', 'failed']);
	});

	it('a job that moved after it was sent again starts over: sent again, not stopped', async () => {
		const { db, env } = setup();
		const job = await stalledJob(env, STALLED_AFTER_MS + 60_000);
		await sweepStalledJobs(env as never);
		// It moved (a step ran) and then stalled again, long after
		const moved = new Date(Date.now() + 1000).toISOString();
		db.db.prepare('UPDATE admin_jobs SET updated_at = ? WHERE id = ?').run(moved, job.id);
		const run = await sweepStalledJobs(env as never, { now: Date.parse(moved) + STOP_AFTER_RESEND_MS + 60_000 });
		assert.deepEqual([run.resent, run.stopped], [1, 0]);
	});

	it('leaves alone jobs that are moving, waiting for a delayed step, finished or cancelled', async () => {
		const { env } = setup();
		await stalledJob(env, STALLED_AFTER_MS - 60_000); // moved 29 minutes ago
		await stalledJob(env, 6 * 60 * 60 * 1000, 'queued', { next_run_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() }); // its next step is due in an hour
		await stalledJob(env, 6 * 60 * 60 * 1000, 'succeeded');
		await stalledJob(env, 6 * 60 * 60 * 1000, 'cancelled');
		await stalledJob(env, 6 * 60 * 60 * 1000, 'failed');
		const run = await sweepStalledJobs(env as never);
		assert.deepEqual([run.checked, run.resent, run.stopped], [0, 0, 0]);
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 0);
	});

	it('a retry that is overdue counts from its next_run_at', async () => {
		const { env } = setup();
		await stalledJob(env, 2 * STALLED_AFTER_MS, 'retrying', { next_run_at: new Date(Date.now() - STALLED_AFTER_MS - 60_000).toISOString() });
		assert.equal((await sweepStalledJobs(env as never)).resent, 1);
	});

	it('takes one batch per status, oldest first, and says more are waiting; reads only the status index', async () => {
		const { db, env } = setup();
		for (let i = 0; i < WATCHDOG_BATCH + 2; i++) await stalledJob(env, STALLED_AFTER_MS + 60_000 + i * 1000);
		db.trace = [];
		const run = await sweepStalledJobs(env as never);
		assert.deepEqual([run.checked, run.resent, run.more], [WATCHDOG_BATCH, WATCHDOG_BATCH, true]);
		const reads = db.trace.filter((q) => /FROM admin_jobs WHERE status = \?/.test(q.sql));
		assert.equal(reads.length, 3, 'one read per unfinished status');
		for (const read of reads) {
			const plan = db.plan(read).join(' | ');
			assert.match(plan, /SEARCH admin_jobs USING INDEX idx_admin_jobs_status \(status=\? AND updated_at<\?\)/);
			assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/);
		}
		const logReads = db.trace.filter((q) => /FROM admin_job_log WHERE job_id = \?/.test(q.sql));
		for (const read of logReads.slice(0, 1)) assert.match(db.plan(read).join(' | '), /idx_admin_job_log_job/);
		db.trace = null;
	});
});
