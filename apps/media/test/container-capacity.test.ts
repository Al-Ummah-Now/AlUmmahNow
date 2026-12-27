/** Cloudflare has no container to give: every job waits for one and is never lost or thrown away over it. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fastTimers, transcoderHost, unhandledDuring, type Platform } from './fixtures/container-host';
import { audioQueueAction } from '../src/audio';
import { STUDIO_CAPACITY_WAIT_MS } from '../src/studio-render';
import { studioExportSpecKey } from '@al-ummah/shared-types';
import { CAPACITY_RETRY_LIMIT, isInfraFailure, mp4QueueAction, onFailure, START_MAX_DELIVERIES } from '../src/jobs';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const JOB = '10000000-0000-4000-8000-000000000001';
const message = { kind: 'transcode', reason: 'upload', videoId: VIDEO, jobId: JOB, rev: 'abcdef012345', access: 'pub', queuedAt: '2026-12-27T10:00:00.000Z' } as const;
const FULL = 'launch: There is no container instance that can be provided to this Durable Object, try again later';

/** A container that takes the job and keeps running it. */
function platform(): Platform & { jobId?: string } {
	const p: Platform & { jobId?: string } = {
		capacity: true,
		async answer(req) {
			const path = new URL(req.url).pathname;
			if (path === '/jobs') {
				p.jobId = ((await req.json()) as { jobId: string }).jobId;
				return Response.json({}, { status: 202 });
			}
			if (path === '/status') return Response.json(p.jobId ? { status: 'running', jobId: p.jobId } : { status: 'idle' });
			return new Response('?', { status: 404 });
		},
	};
	return p;
}

/** A job that ran, whose container the platform then took away. */
async function interrupted() {
	const p = platform();
	const host = await transcoderHost(p);
	assert.equal(await host.object.startJob(message), 'started');
	p.jobId = undefined;
	host.container.end('The container was stopped: Runtime signalled the container to exit due to a new version rollout: 143');
	await new Promise((r) => setTimeout(r, 5));
	return { p, host };
}

/** The same, once it was noticed: the job waits for its next start. */
async function waiting() {
	const { p, host } = await interrupted();
	await host.object.finishFailed(await host.job(), 'container_restarted', false);
	assert.equal((await host.job()).status, 'waiting_retry');
	return { p, host };
}

beforeEach(() => {
	mock.method(console, 'warn', () => {});
	mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

describe('no container instance', () => {
	it('a retry in the alarm finds none: nothing unhandled, the job waits and keeps its attempt', async () => {
		const { p, host } = await waiting();
		p.capacity = false;
		assert.deepEqual(await unhandledDuring(() => fastTimers(() => host.runNext('retry'))), []);
		const job = await host.job();
		assert.equal(job.status, 'waiting_retry');
		assert.equal(job.retryKeepsAttempt, true);
		assert.equal(job.attempt, 1);
	});

	it('capacity back after an hour of refusals: the job runs, still on its first attempt', async () => {
		const { p, host } = await waiting();
		p.capacity = false;
		for (let i = 0; i < 12; i++) await fastTimers(() => host.runNext('retry'));
		assert.equal((await host.job()).status, 'waiting_retry');
		p.capacity = true;
		await fastTimers(() => host.runNext('retry'));
		const job = await host.job();
		assert.deepEqual([job.status, job.attempt, job.capacityWaits], ['running', 1, undefined]);
	});

	it('none for too long: the job ends as failed and is reported once, so the admin can run it again', async () => {
		const { p, host } = await waiting();
		p.capacity = false;
		for (let i = 0; i <= CAPACITY_RETRY_LIMIT; i++) await fastTimers(() => host.runNext('retry'), 2000);
		assert.equal((await host.job()).status, 'failed');
		const final = host.events.filter((e) => e.type === 'failed' && e.final);
		assert.equal(final.length, 1);
		assert.match(final[0].error, /no container instance/i);
	});

	it('waits longer each time, about two hours in all, without counting as an attempt or a platform failure', () => {
		const job: any = { attempt: 1, infraRetries: 2 };
		let seconds = 0;
		for (let n = 0; n < CAPACITY_RETRY_LIMIT; n++) {
			const next = onFailure({ ...job, capacityWaits: n }, FULL, false);
			assert.ok(next.retry && next.keepsAttempt && next.cause === 'capacity');
			seconds += next.delaySeconds;
		}
		assert.ok(seconds > 1.5 * 3600 && seconds < 3 * 3600, `${seconds} s`);
		assert.deepEqual(onFailure({ ...job, capacityWaits: CAPACITY_RETRY_LIMIT }, FULL, false), { retry: false });
	});

	it('the other container jobs wait out all their deliveries, then are reported', () => {
		const full = { outcome: 'failed', error: FULL.slice(8), fatal: false } as const;
		for (const action of [mp4QueueAction, audioQueueAction]) {
			for (let n = 1; n < START_MAX_DELIVERIES; n++) assert.equal(action(full, n).ack, false, `delivery ${n}`);
			assert.deepEqual(action(full, START_MAX_DELIVERIES), { ack: true, giveUp: true });
			// FFmpeg's own "too many" is a failed job, not a busy platform
			assert.deepEqual(action({ outcome: 'failed', error: 'Too many packets buffered for output stream 0:1' }, 6), { ack: true, giveUp: true });
		}
	});

	it('a Studio export waits two hours for one, then fails and is raised with the admin', async () => {
		const p = platform();
		p.capacity = false;
		const host = await transcoderHost(p);
		const job = { kind: 'studio_export', videoId: VIDEO, exportId: '20000000-0000-4000-8000-000000000001' } as const;
		const spec = { width: 1280, height: 720, fps: 30, durationMs: 1000, titles: [], decor: { template: 'bar', side: 'start', accent: '#112233', logo: false } };
		await host.MEDIA_PRIVATE.put(studioExportSpecKey(job.videoId, job.exportId), JSON.stringify(spec));
		const render = () => fastTimers(() => host.object.renderStudioExport(job));
		assert.equal(await render(), 'capacity_full');
		await host.object.ctx.storage.put('studioCapacitySince', Date.now() - STUDIO_CAPACITY_WAIT_MS);
		assert.equal(await render(), 'capacity_gave_up');
	});
});

describe('a container that is gone', () => {
	it('the watchdog does not start an empty one to ask about the job', async () => {
		const { host } = await interrupted();
		const starts = host.container.starts;
		await host.runNext('watchdog');
		assert.equal(host.container.starts, starts);
		const job = await host.job();
		assert.deepEqual([job.status, job.error, job.retryKeepsAttempt], ['waiting_retry', 'container_restarted', true]);
	});

	it('gone while a deploy replaced the object too: the platform did it, so no attempt is used', async () => {
		const p = platform();
		const host = await transcoderHost(p);
		await host.object.startJob(message);
		const job = await host.job();
		await host.env.TRANSCODER.get().ctx.storage.put('job', { ...job, attemptStartedAt: Date.now() - 7_262_000 });
		host.container.running = false;
		host.reset();
		await host.object.alarm();
		assert.deepEqual([(await host.job()).status, (await host.job()).retryKeepsAttempt], ['waiting_retry', true]);
	});

	it('a start cut off by a release is the platform\'s failure', () => {
		assert.equal(isInfraFailure('launch: Runtime signalled the container to exit due to a new version rollout: 143'), true);
		assert.equal(isInfraFailure('launch: Container exited before we could determine the container health, exit code: 143'), true);
		assert.equal(isInfraFailure('container_stopped', 137), false);
		assert.equal(isInfraFailure('launch: container refused the job: HTTP 400'), false);
	});
});
