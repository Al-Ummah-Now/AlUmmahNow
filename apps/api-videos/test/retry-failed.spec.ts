/**
 * "Retry all failed" on the admin Jobs page: one queued 'jobs.retry-failed' job retries, in steps, the failed jobs the
 * page's filters show, only of the kinds admin-api allowed, each through the per-job retryJob.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createJob, getJob, handleAdminJobBatch, type JobMessage } from '../src/lib/admin/jobs';
import { countRetryableFailed, retryFailedProgress, runRetryFailedStep, startRetryFailed, RETRY_FAILED_STEP } from '../src/lib/admin/retryFailed';
import { SqliteD1 } from './search-sqlite-d1';
import { JobsQueue } from './helpers';

function makeEnv() {
	return { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
}

type Env = ReturnType<typeof makeEnv>;

async function failed(env: Env, kind: string, targetId: string, targetKind = 'video', at?: string): Promise<string> {
	const job = await createJob(env as never, { kind: kind as never, targetKind: targetKind as never, targetId, actorId: 'usr_admin' });
	await env.SEARCH_DB.prepare("UPDATE admin_jobs SET status = 'failed', last_error = 'boom', updated_at = ?, created_at = ? WHERE id = ?")
		.bind(at ?? '2026-11-30T00:00:00.000Z', at ?? '2026-11-30T00:00:00.000Z', job.id)
		.run();
	return job.id;
}

const status = async (env: Env, id: string) => (await getJob(env as never, id))?.status;

describe('retry all failed jobs', () => {
	it('counts only failed jobs of the allowed kinds and the filter', async () => {
		const env = makeEnv();
		await failed(env, 'video.move', 'v1');
		await failed(env, 'video.move', 'v2');
		await failed(env, 'csam.contain', 'v3');
		await failed(env, 'channel.sync-holds', 'c1', 'channel');
		const all = ['video.move', 'channel.sync-holds'];
		assert.equal(await countRetryableFailed(env as never, { kinds: all }), 3, 'csam.contain is not an allowed kind');
		assert.equal(await countRetryableFailed(env as never, { kinds: all, kind: 'video.move' as never }), 2);
		assert.equal(await countRetryableFailed(env as never, { kinds: all, targetKind: 'video', targetId: 'v1' }), 1);
		assert.equal(await countRetryableFailed(env as never, { kinds: all, kind: 'csam.contain' as never }), 0, 'a kind filter never widens the allowed kinds');
		assert.equal(await countRetryableFailed(env as never, { kinds: [] }), 0);
	});

	it('retries each allowed job through retryJob and leaves the rest failed', async () => {
		const env = makeEnv();
		const a = await failed(env, 'video.move', 'v1');
		const b = await failed(env, 'video.move', 'v2');
		const csam = await failed(env, 'csam.contain', 'v3');
		const bulk = await startRetryFailed(env as never, { requestId: 'req-00000001', kinds: ['video.move'], actorId: 'usr_admin' });
		const outcome = await runRetryFailedStep(env as never, bulk);
		assert.equal(outcome.done, true);
		assert.equal(await status(env, a), 'queued');
		assert.equal(await status(env, b), 'queued');
		assert.equal(await status(env, csam), 'failed');
		const after = await getJob(env as never, a);
		assert.equal(after?.lastError, null);
		assert.equal(after?.attempts, 0, 'a fresh retry budget');
	});

	it('honours the kind and target filters', async () => {
		const env = makeEnv();
		const v1 = await failed(env, 'video.move', 'v1');
		const v2 = await failed(env, 'video.move', 'v2');
		const c1 = await failed(env, 'channel.sync-holds', 'c1', 'channel');
		const bulk = await startRetryFailed(env as never, { requestId: 'req-00000002', kinds: ['video.move', 'channel.sync-holds'], kind: 'video.move' as never, targetKind: 'video', targetId: 'v2', actorId: 'usr_admin' });
		await runRetryFailedStep(env as never, bulk);
		assert.equal(await status(env, v1), 'failed');
		assert.equal(await status(env, v2), 'queued');
		assert.equal(await status(env, c1), 'failed');
	});

	it('the same request id twice (a double click) makes one job', async () => {
		const env = makeEnv();
		await failed(env, 'video.move', 'v1');
		const first = await startRetryFailed(env as never, { requestId: 'req-00000003', kinds: ['video.move'], actorId: 'usr_admin' });
		const sentAfterFirst = env.ADMIN_JOBS_QUEUE.sent.length;
		const second = await startRetryFailed(env as never, { requestId: 'req-00000003', kinds: ['video.move'], actorId: 'usr_admin' });
		assert.equal(second.id, first.id);
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, sentAfterFirst, 'no second delivery');
		const { results } = await env.SEARCH_DB.prepare("SELECT id FROM admin_jobs WHERE kind = 'jobs.retry-failed'").all<{ id: string }>();
		assert.equal(results.length, 1);
	});

	it('only covers jobs that had failed when it was asked for', async () => {
		const env = makeEnv();
		const old = await failed(env, 'video.move', 'v1');
		const bulk = await startRetryFailed(env as never, { requestId: 'req-00000004', kinds: ['video.move'], actorId: 'usr_admin' });
		const later = await failed(env, 'video.move', 'v2', 'video', '2099-01-01T00:00:00.000Z');
		await runRetryFailedStep(env as never, bulk);
		assert.equal(await status(env, old), 'queued');
		assert.equal(await status(env, later), 'failed');
	});

	it('works in queued steps and reports progress', async () => {
		const env = makeEnv();
		const ids: string[] = [];
		for (let i = 0; i < RETRY_FAILED_STEP + 3; i++) {
			ids.push(await failed(env, 'video.move', `v${i}`, 'video', `2026-11-30T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`));
		}
		const bulk = await startRetryFailed(env as never, { requestId: 'req-00000005', kinds: ['video.move'], actorId: 'usr_admin' });
		// Run the bulk job through the real consumer: its first step queues the next
		const handlers = { 'jobs.retry-failed': (e: unknown, job: never) => runRetryFailedStep(e as never, job) };
		const deliver = (bodies: unknown[]) => handleAdminJobBatch({ messages: bodies.map((body) => ({ body, attempts: 1, ack() {}, retry() {} }) as JobMessage) }, env as never, handlers as never);
		const ours = () => env.ADMIN_JOBS_QUEUE.sent.splice(0).map((m) => m.body).filter((b) => (b as { payload?: { jobId?: string } }).payload?.jobId === bulk.id);
		await deliver(ours());
		assert.equal((await getJob(env as never, bulk.id))?.status !== 'succeeded', true, 'one step is not the whole run');
		await deliver(ours());
		assert.equal(await status(env, bulk.id), 'succeeded', JSON.stringify(await getJob(env as never, bulk.id)));
		for (const id of ids) assert.equal(await status(env, id), 'queued', id);
		await env.SEARCH_DB.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = ?").bind(ids[0]).run();
		await env.SEARCH_DB.prepare("UPDATE admin_jobs SET status = 'failed' WHERE id = ?").bind(ids[1]).run();
		const progress = await retryFailedProgress(env as never, bulk.id);
		assert.deepEqual({ queued: progress?.queued, succeeded: progress?.succeeded, failed: progress?.failed, pending: progress?.pending }, { queued: ids.length, succeeded: 1, failed: 1, pending: ids.length - 2 });
	});

	it('progress is only for bulk retries', async () => {
		const env = makeEnv();
		const other = await failed(env, 'video.move', 'v1');
		assert.equal(await retryFailedProgress(env as never, other), null);
		assert.equal(await retryFailedProgress(env as never, 'retry-failed_missing'), null);
	});
});
