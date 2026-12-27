/** The Worker's side of a resumed encode: what is kept between attempts, who may touch it, and when it goes. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fastTimers, transcoderHost, type Platform } from './fixtures/container-host';
import { INFRA_RETRY_LIMIT, MAX_ATTEMPTS, workKey, workPrefix } from '../src/jobs';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const JOB = '10000000-0000-4000-8000-000000000001';
const message = { kind: 'transcode', reason: 'upload', videoId: VIDEO, jobId: JOB, rev: 'abcdef012345', access: 'pub', queuedAt: '2026-12-27T10:00:00.000Z' } as const;
const WORK = workPrefix(message);
const ROLLOUT = 'The container was stopped: Runtime signalled the container to exit due to a new version rollout: 143';
const RESULT = { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 7_000, source: {}, timings: {}, thumbnail: 'thumb.jpg' };

async function running() {
	let jobId: string | undefined;
	const platform: Platform = {
		capacity: true,
		async answer(req) {
			if (new URL(req.url).pathname === '/jobs') {
				jobId = ((await req.json()) as { jobId: string }).jobId;
				return Response.json({}, { status: 202 });
			}
			return Response.json({ status: 'transcoding', jobId });
		},
	};
	const host = await transcoderHost(platform);
	assert.equal(await host.object.startJob(message), 'started');
	const { Transcoder } = await import('../src/transcoder');
	const work = (method: string, name: string, body?: string) =>
		Transcoder.handlers.work(new Request(`http://work.internal/${name}`, { method, ...(body ? { body, headers: { 'content-length': String(body.length) } } : {}) }), host.env, { params: { prefix: WORK } } as never);
	/** The container saved windows up to `n` and says so */
	const save = async (n: number) => {
		await host.MEDIA_PRIVATE.put(`${WORK}w${n - 1}-360p.mp4`, 'x');
		await host.MEDIA_PRIVATE.put(`${WORK}w${n - 1}.json`, '{}');
		await host.object.onContainerEvent({ type: 'progress', jobId: JOB, progress: n / 30, saved: n });
	};
	const kept = () => [...host.MEDIA_PRIVATE.objects.keys()].filter((k) => k.startsWith('transcode-work/'));
	return { host, work, save, kept };
}

beforeEach(() => {
	mock.method(console, 'warn', () => {});
	mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

describe('an encode interrupted again and again', () => {
	it('finishes, on its first attempt, however many releases there are while each one leaves it further', async () => {
		const { host, save, kept } = await running();
		const releases = 3 * (INFRA_RETRY_LIMIT + MAX_ATTEMPTS);
		for (let n = 1; n <= releases; n++) {
			await save(n);
			// Told to stop: it says so. Every third time it is gone without a word
			if (n % 3) await host.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'container_restarted', saved: n });
			else {
				host.container.end(ROLLOUT);
				await new Promise((r) => setTimeout(r, 5));
				const job = await host.job();
				if (job.status === 'running') await host.object.finishFailed(job, 'container_restarted', false);
			}
			const job = await host.job();
			assert.equal(job.status, 'waiting_retry', `release ${n}: ${job.error}`);
			assert.equal(kept().length, 2 * n, 'the finished windows are still there');
			await fastTimers(() => host.runNext('retry'));
			assert.equal((await host.job()).status, 'running');
			assert.equal((await host.job()).attempt, 1);
		}
		await host.object.onContainerEvent({ type: 'ready', jobId: JOB, result: RESULT });
		assert.equal((await host.job()).status, 'ready');
		assert.deepEqual(kept(), [], 'and gone when the video is ready');
	});

	it('a stop that never leaves it further still ends', async () => {
		const { host, save, kept } = await running();
		await save(1);
		let stops = 0;
		while ((await host.job()).status === 'running') {
			assert.ok(++stops < 30);
			await host.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'container_restarted', saved: 1 });
			if ((await host.job()).status === 'waiting_retry') await fastTimers(() => host.runNext('retry'));
		}
		assert.equal((await host.job()).status, 'failed');
		assert.deepEqual(kept(), []);
	});

	it('an encoder that always breaks at the same place still ends, after the usual attempts', async () => {
		const { host, save, kept } = await running();
		await save(4);
		const attempts: number[] = [];
		while ((await host.job()).status === 'running') {
			attempts.push((await host.job()).attempt);
			assert.ok(attempts.length < 10);
			await host.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'ffmpeg exited 1', saved: 4 });
			if ((await host.job()).status === 'waiting_retry') await fastTimers(() => host.runNext('retry'));
		}
		assert.deepEqual(attempts, [1, 1, 2, 3]);
		assert.equal((await host.job()).status, 'failed');
		assert.deepEqual(kept(), []);
	});
});

describe('saved work', () => {
	it('is written and read back only under its own job', async () => {
		const { host, work } = await running();
		assert.ok(!/^(pub|priv)\//.test(WORK), 'the edge serves only pub/ and priv/');
		assert.equal((await work('PUT', 'w0.json', '{"key":"k"}')).status, 201);
		assert.equal(await (await work('GET', 'w0.json')).text(), '{"key":"k"}');
		assert.deepEqual([...host.MEDIA_PRIVATE.objects.keys()], [`${WORK}w0.json`]);
		assert.equal((await work('GET', 'w1.json')).status, 404);
		assert.equal((await work('DELETE', 'w0.json')).status, 405);
		for (const name of ['..%2Fw0.json', 'x/w0.json', 'master.m3u8', 'w0-360p.mp4.json', '']) assert.equal((await work('GET', name)).status, 403, name);
		for (const name of ['source.json', 'audio.json', 'audio.mp4', 'w12.json', 'w12-1080p.mp4']) assert.equal(workKey(WORK, name), WORK + name);
	});

	it('goes when the job is cancelled, and when a newer job takes its place', async () => {
		for (const end of ['cancel', 'supersede']) {
			const { host, save, kept } = await running();
			await save(1);
			assert.equal(kept().length, 2);
			if (end === 'cancel') assert.equal(await host.object.cancelJob(message), 'cancelled');
			else assert.equal(await host.object.startJob({ ...message, jobId: '10000000-0000-4000-8000-000000000002', rev: 'bbcdef012345' }), 'superseded');
			assert.deepEqual(kept(), [], end);
		}
	});
});
