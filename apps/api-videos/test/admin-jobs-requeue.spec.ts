/**
 * Re-queued admin jobs (Cloudflare account move, scripts/cf-move/requeue.ts): after the copy every unfinished job
 * gets one delivery carrying `ifUnmovedSince`, the row's updated_at as copied. The consumer claims the job only while
 * the row is unchanged, so a duplicate delivery (a resumed re-queue, a queue redelivery, two at once) never runs a
 * step twice and never forks the job's chain of deliveries.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleAdminJobBatch, createJob, getJob, type JobHandler, type JobMessage } from '../src/lib/admin/jobs';
import { SqliteD1 } from './search-sqlite-d1';
import { JobsQueue } from './helpers';

const KIND = 'discovery.rank' as const;

async function setup(handler: JobHandler) {
	const env = { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
	const job = await createJob(env as never, { kind: KIND, targetKind: 'video', targetId: 'discovery', actorId: 'system' });
	env.ADMIN_JOBS_QUEUE.sent.length = 0; // the copy's delivery stayed in the old account
	const row = await env.SEARCH_DB.prepare('SELECT run_id, updated_at FROM admin_jobs WHERE id = ?').bind(job.id).first<{ run_id: string; updated_at: string }>();
	const requeued = () => ({ id: crypto.randomUUID(), type: 240, payload: { jobId: job.id, runId: row!.run_id, ifUnmovedSince: row!.updated_at }, timestamp: Date.now() });
	const deliver = (bodies: unknown[]) => {
		const messages: JobMessage[] = bodies.map((body) => ({ body, attempts: 1, ack() {}, retry() {} }));
		return handleAdminJobBatch({ messages }, env as never, { [KIND]: handler });
	};
	return { env, job, requeued, deliver };
}

describe('re-queued admin jobs', () => {
	it('two copies of the delivery in one batch run the job once', async () => {
		let runs = 0;
		const { env, job, requeued, deliver } = await setup(async () => (runs++, { done: true }));
		await deliver([requeued(), requeued()]);
		assert.equal(runs, 1);
		assert.equal((await getJob(env as never, job.id))?.status, 'succeeded');
	});

	it('a copy arriving after the first moved the job on is dropped, so the chain does not fork', async () => {
		let runs = 0;
		const { env, job, requeued, deliver } = await setup(async (_env, j) => (runs++, (j.params.step ?? 0) === 0 ? { done: false, params: { step: 1 } } : { done: true }));
		const first = requeued();
		const second = requeued();
		await deliver([first]);
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 1, 'the next step is queued by the job itself');
		await deliver([second]);
		assert.equal(runs, 1, 'the stale copy ran nothing');
		await deliver(env.ADMIN_JOBS_QUEUE.sent.splice(0).map((m) => m.body));
		assert.equal(runs, 2);
		assert.equal((await getJob(env as never, job.id))?.status, 'succeeded');
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 0);
	});

	it('preserves the due time when sending the saved continuation fails', async () => {
		const env = { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
		const job = await createJob(env as never, { kind: KIND, targetKind: 'video', targetId: 'discovery', actorId: 'system' });
		const body = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
		let savedDue: string | null = null;
		env.ADMIN_JOBS_QUEUE.send = async () => {
			savedDue = (await getJob(env as never, job.id))!.nextRunAt;
			throw new Error('queue unavailable');
		};
		const steps: number[] = [];
		const handler: JobHandler = async (_env, current) => {
			const step = Number(current.params.step ?? 1);
			steps.push(step);
			return step === 1 ? { done: false, params: { step: 2 }, delaySeconds: 3600 } : { done: true };
		};
		const deliver = async (attempts: number, clock = Date.now) => {
			let retryDelay: number | undefined;
			const msg: JobMessage = { body, attempts, ack() {}, retry(options) { retryDelay = options?.delaySeconds; } };
			await handleAdminJobBatch({ messages: [msg] }, env as never, { [KIND]: handler }, undefined, clock);
			return retryDelay;
		};

		const delay = await deliver(1);
		assert.ok(savedDue);
		const due = Date.parse(savedDue);
		const waiting = (await getJob(env as never, job.id))!;
		assert.equal(waiting.status, 'retrying');
		assert.equal(waiting.params.step, 2);
		assert.equal(waiting.nextRunAt, savedDue);
		assert.ok(delay && delay <= 3600 && Date.now() + delay * 1000 >= due);
		assert.equal(await deliver(2, () => due - 30_000), 30);
		assert.deepEqual(steps, [1]);
		await deliver(3, () => due);
		assert.deepEqual(steps, [1, 2]);
		assert.equal((await getJob(env as never, job.id))!.status, 'succeeded');
	});

	it('two copies delivered at the same moment claim the job once', async () => {
		let runs = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { requeued, deliver } = await setup(async () => {
			runs++;
			await gate;
			return { done: true };
		});
		const both = Promise.all([deliver([requeued()]), deliver([requeued()])]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		release();
		await both;
		assert.equal(runs, 1);
	});

	it('a job finished on the new account before its delivery arrives is left alone', async () => {
		let runs = 0;
		const { env, job, requeued, deliver } = await setup(async () => (runs++, { done: true }));
		await env.SEARCH_DB.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = ?").bind(job.id).run();
		await deliver([requeued()]);
		assert.equal(runs, 0);
	});
});
