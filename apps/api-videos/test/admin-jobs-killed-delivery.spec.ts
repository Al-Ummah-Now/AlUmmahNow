/**
 * Deliveries whose consumer is killed mid-step (CPU, memory or time limit): nothing after the claim runs, so no code
 * records the failure (production 2026-12-13: one duplicate scan sent again every ~40 minutes, dead-lettered each
 * time, for a day). Such a job ends failed once, with its reason and Retry; it is not sent again for ever.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	ADMIN_JOB_MAX_ATTEMPTS,
	CUT_OFF_REASON,
	MAX_STALLED_RESENDS,
	STALLED_AFTER_MS,
	STALLED_STOP_REASON,
	createJob,
	getJob,
	handleAdminJobBatch,
	retryJob,
	sweepStalledJobs,
	type JobHandler,
} from '../src/lib/admin/jobs';
import { jobReason, type AdminJob } from '@al-ummah/shared-types';
import { runDuplicateScanStep } from '../src/lib/duplicates/scan-job';
import { JobsQueue, MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const KIND = 'duplicates.scan' as const;
type Env = { SEARCH_DB: SqliteD1; ADMIN_JOBS_QUEUE: JobsQueue };

async function setup() {
	const env: Env = { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
	const job = await createJob(env as never, { kind: KIND, targetKind: 'duplicates', targetId: 'reconcile', actorId: 'duplicates-system' });
	const flagged: Array<[string, string]> = [];
	const onFailed = async (j: AdminJob, error: string) => void flagged.push([j.id, error]);
	const status = async () => (await getJob(env as never, job.id))!;
	const sweep = () => sweepStalledJobs(env as never, { now: Date.now() + STALLED_AFTER_MS + 60_000, onFailed });
	return { env, job, flagged, onFailed, status, sweep };
}

/** One delivery. 'killed': the handler was reached and the invocation ended there, with no ack, retry or record. */
async function deliver(env: Env, body: unknown, attempts: number, handler: JobHandler | 'kill', onFailed?: (job: AdminJob, error: string) => Promise<void>): Promise<'ack' | 'retry' | 'killed'> {
	let outcome: 'ack' | 'retry' | 'killed' = 'killed';
	let reached!: () => void;
	const killed = new Promise<void>((resolve) => { reached = resolve; });
	const run: JobHandler = handler === 'kill' ? () => (reached(), new Promise(() => undefined)) : handler;
	const batch = handleAdminJobBatch(
		{ messages: [{ body, attempts, ack: () => { outcome = 'ack'; }, retry: () => { outcome = 'retry'; } }] },
		env as never, { [KIND]: run }, onFailed,
		// Past every backoff
		() => Date.now() + 60 * 60 * 1000,
	);
	await Promise.race([batch, killed]);
	return outcome;
}

/** Every delivery the queue makes of one message; true when it ends in the dead-letter queue. */
async function deliverUntilDone(env: Env, body: unknown, handler: JobHandler | 'kill', onFailed: (job: AdminJob, error: string) => Promise<void>): Promise<boolean> {
	for (let attempts = 1; attempts <= ADMIN_JOB_MAX_ATTEMPTS; attempts++) {
		if ((await deliver(env, body, attempts, handler, onFailed)) === 'ack') return false;
	}
	return true;
}

describe('admin job deliveries killed mid-step', () => {
	it('a step that kills every delivery ends failed once, with the reason: no dead letter, no endless resend', async () => {
		const { env, job, flagged, onFailed, status, sweep } = await setup();
		let deadLetters = 0;
		let resent = 0;
		for (let cycle = 0; cycle < 6; cycle++) {
			for (const { body } of env.ADMIN_JOBS_QUEUE.sent.splice(0)) if (await deliverUntilDone(env, body, 'kill', onFailed)) deadLetters++;
			resent += (await sweep()).resent;
		}
		assert.deepEqual({ deadLetters, resent, status: (await status()).status }, { deadLetters: 0, resent: 0, status: 'failed' });
		assert.equal((await status()).lastError, CUT_OFF_REASON);
		assert.equal(jobReason(CUT_OFF_REASON), 'stalled', 'the jobs dashboard has a reason for it');
		assert.deepEqual(flagged, [[job.id, CUT_OFF_REASON]]);
	});

	it('a last delivery that is killed leaves the job to the watchdog, which stops it without sending it again', async () => {
		const { env, job, flagged, onFailed, status, sweep } = await setup();
		const { body } = env.ADMIN_JOBS_QUEUE.sent.shift()!;
		for (let attempts = 1; attempts < ADMIN_JOB_MAX_ATTEMPTS; attempts++) {
			assert.equal(await deliver(env, body, attempts, async () => { throw new Error('boom'); }, onFailed), 'retry');
		}
		assert.equal(await deliver(env, body, ADMIN_JOB_MAX_ATTEMPTS, 'kill', onFailed), 'killed');
		assert.equal((await status()).status, 'running');
		const run = await sweep();
		assert.deepEqual([run.resent, run.stopped], [0, 1]);
		assert.equal((await status()).status, 'failed');
		assert.deepEqual(flagged, [[job.id, CUT_OFF_REASON]]);
		assert.equal((await sweep()).checked, 0);
	});

	it('a job that keeps stalling on one step is sent again a bounded number of times; Retry starts the count over', async () => {
		const { env, job, flagged, onFailed, status, sweep } = await setup();
		const loseEveryRetry = async () => {
			let resent = 0;
			for (let cycle = 0; cycle < MAX_STALLED_RESENDS + 4; cycle++) {
				// The first delivery is killed and the queue loses the rest
				for (const { body } of env.ADMIN_JOBS_QUEUE.sent.splice(0)) await deliver(env, body, 1, 'kill', onFailed);
				resent += (await sweep()).resent;
			}
			return resent;
		};
		assert.equal(await loseEveryRetry(), MAX_STALLED_RESENDS);
		assert.equal((await status()).status, 'failed');
		assert.deepEqual(flagged, [[job.id, STALLED_STOP_REASON]]);
		await retryJob(env as never, job.id);
		assert.equal(await loseEveryRetry(), MAX_STALLED_RESENDS);
	});

	it('a finished step starts the count over: a long job may stall more often than the limit', async () => {
		const { env, onFailed, status, sweep } = await setup();
		for (let step = 1; step <= MAX_STALLED_RESENDS + 2; step++) {
			await deliver(env, env.ADMIN_JOBS_QUEUE.sent.shift()!.body, 1, 'kill', onFailed);
			assert.equal((await sweep()).resent, 1, `step ${step}`);
			assert.equal(await deliver(env, env.ADMIN_JOBS_QUEUE.sent.shift()!.body, 1, async () => ({ done: false, params: { step } })), 'ack');
		}
		assert.equal((await status()).status, 'queued');
	});

	it('a kind with no handler ends failed on the Errors page, not only on the job', async () => {
		const { env, job, flagged, onFailed, status } = await setup();
		let acked = false;
		await handleAdminJobBatch({ messages: [{ body: env.ADMIN_JOBS_QUEUE.sent.shift()!.body, attempts: 1, ack: () => { acked = true; }, retry() {} }] }, env as never, {}, onFailed);
		assert.ok(acked);
		assert.equal((await status()).status, 'failed');
		assert.deepEqual(flagged, [[job.id, `No handler for ${KIND}`]]);
	});
});

describe('duplicate scan over a video whose media kills the worker', () => {
	async function scanSetup() {
		const base = await setup();
		const { env } = base;
		const at = new Date().toISOString();
		const video = (id: string) => videoFixture({ id, channelId: 'ch', visibility: 'public', status: 'ready', isReady: true, duration: 60, uploadFingerprint: `fp-${id}` });
		for (const id of ['video-a', 'video-b']) {
			await env.SEARCH_DB.prepare("INSERT INTO content_ownership (kind, id, channel_id, updated_at) VALUES ('video', ?, 'ch', ?)").bind(id, at).run();
		}
		const media = { reached: (() => undefined) as () => void, reads: 0, killsVideoA: true };
		const scanEnv = Object.assign(env, {
			videos: new MemoryBucket({ 'video-a': video('video-a'), 'video-b': video('video-b') }),
			channels: new MemoryBucket({ ch: { id: 'ch', userId: 'creator' } }),
			// Reading video-a's original never returns while killsVideoA: the invocation is killed while it waits
			MEDIA_ORIGINALS: {
				get: (key: string) => (media.reads++, key.includes('video-a') && media.killsVideoA ? (media.reached(), new Promise(() => undefined)) : Promise.resolve(null)),
			},
		});
		await env.SEARCH_DB.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('duplicates', 1, 1, 'test', ?)").bind(at).run();
		const step = (attempts: number, body: unknown) => {
			const killed = new Promise<'killed'>((resolve) => { media.reached = () => resolve('killed'); });
			return Promise.race([killed, deliver(scanEnv, body, attempts, runDuplicateScanStep as never, base.onFailed)]);
		};
		const jobOf = (body: unknown) => (body as { payload: { jobId: string } }).payload.jobId;
		/**
		 * The reconciliation: video-a's first delivery is killed and the next reads on from its last slice; killed again
		 * at the same point, the delivery after that leaves its media out; then video-b.
		 */
		const reconcile = async () => {
			const first = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
			assert.equal(await step(1, first), 'killed');
			assert.equal(await step(2, first), 'ack');
			const again = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
			assert.equal(await step(1, again), 'killed');
			assert.equal(await step(2, again), 'ack');
			const others: unknown[] = [];
			for (let i = 0; i < 5 && env.ADMIN_JOBS_QUEUE.sent.length; i++) {
				const body = env.ADMIN_JOBS_QUEUE.sent.shift()!.body;
				if (jobOf(body) === base.job.id) assert.equal(await step(1, body), 'ack');
				else others.push(body);
			}
			return others;
		};
		const evidence = async () => {
			const { results } = await env.SEARCH_DB.prepare('SELECT video_id, fingerprint, evidence_json FROM duplicate_evidence ORDER BY video_id').all<{ video_id: string; fingerprint: string; evidence_json: string }>();
			return results.map((r) => [r.video_id, r.fingerprint, 'visualRevision' in JSON.parse(r.evidence_json)]);
		};
		return { ...base, media, step, jobOf, reconcile, evidence };
	}

	it('the next delivery indexes it without its media, and the scan reaches the other videos', async () => {
		const { status, media, reconcile, evidence } = await scanSetup();
		const others = await reconcile();
		assert.deepEqual([(await status()).status, (await status()).result?.processed], ['succeeded', 2]);
		assert.equal(media.reads, 3, "video-b's original was opened once, video-a's once more from its last slice");
		assert.deepEqual(await evidence(), [
			['video-a', 'fp-video-a', false], // not marked as read: its own job reads it
			['video-b', 'fp-video-b', true],
		]);
		assert.equal(others.length, 1, "video-a's media read is queued as a job of its own");
	});

	it("the video's own job reads the media again after a backoff and completes the evidence", async () => {
		const { env, media, step, jobOf, reconcile, evidence } = await scanSetup();
		const [body] = await reconcile();
		const own = (await getJob(env as never, jobOf(body)))!;
		assert.deepEqual([own.kind, own.targetId, own.params], [KIND, 'video-a', { videoId: 'video-a' }]);
		// Its first delivery is killed too; the next one does not leave the media out: it retries with backoff
		assert.equal(await step(1, body), 'killed');
		assert.equal(await step(2, body), 'retry');
		const retrying = (await getJob(env as never, own.id))!;
		assert.equal(retrying.status, 'retrying');
		assert.match(retrying.lastError ?? '', /cut off/);
		// The read completes on a later delivery
		media.killsVideoA = false;
		assert.equal(await step(3, body), 'ack');
		// One bounded read per delivery: the rest of its media in the next ones
		for (let next = env.ADMIN_JOBS_QUEUE.sent.shift(); next; next = env.ADMIN_JOBS_QUEUE.sent.shift()) {
			if (jobOf(next.body) === own.id) assert.equal(await step(1, next.body), 'ack');
		}
		assert.equal((await getJob(env as never, own.id))!.status, 'succeeded');
		assert.deepEqual(await evidence(), [
			['video-a', 'fp-video-a', true],
			['video-b', 'fp-video-b', true],
		]);
	});

	it('a media read that is cut off every time ends failed once, on the Errors page with Retry; the scan is not held up', async () => {
		const { env, flagged, step, jobOf, reconcile } = await scanSetup();
		const [body] = await reconcile();
		const outcomes: string[] = [];
		for (let attempts = 1; attempts <= ADMIN_JOB_MAX_ATTEMPTS; attempts++) {
			const outcome = await step(attempts, body);
			outcomes.push(outcome);
			if (outcome === 'ack') break;
		}
		assert.equal(outcomes.at(-1), 'ack', 'the last delivery records the failure instead of dead-lettering');
		const own = (await getJob(env as never, jobOf(body)))!;
		assert.equal(own.status, 'failed');
		assert.deepEqual(flagged.map(([id]) => id), [own.id]);
		// The same inputs never queue a second media job: the failed one keeps its Retry
		const again = await createJob(env as never, { id: own.id, kind: KIND, targetKind: 'duplicates', targetId: 'video-a', actorId: 'duplicates-system', params: { videoId: 'video-a' } });
		assert.equal(again.status, 'failed');
	});
});
