/** Long videos on several containers, as the Durable Objects run them: who helps, who stops, and what may still write. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { LONG_VIDEOS_KEY, TRANSCODE_LIMIT_KEY } from '@al-ummah/shared-types';
import { fastTimers, NO_INSTANCE, transcoderFleet, type Platform } from './fixtures/container-host';
import { clearLongVideosCache } from '../src/long-videos';
import { clearTranscodeLimitCache } from '../src/slot-state';
import { workPrefix } from '../src/jobs';
import { HELPER_FAILURES_MAX, HELPER_SILENT_MS, SPLIT_LEASE_MS } from '../src/split';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const JOB = '10000000-0000-4000-8000-000000000001';
const message = { kind: 'transcode', reason: 'upload', videoId: VIDEO, jobId: JOB, rev: 'abcdef012345', access: 'pub', queuedAt: '2026-12-27T10:00:00.000Z' } as const;
const RESULT = { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 7_000, source: {}, timings: {}, thumbnail: 'thumb.jpg' };
const KEY = 'a'.repeat(32);
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

interface Asked { jobs: Record<string, unknown>[]; windows: Record<string, unknown>[] }

async function fleet(o: { max?: number; machines?: number; enabled?: boolean; capacity?: (name: string) => boolean } = {}) {
	const asked: Asked = { jobs: [], windows: [] };
	const states = new Map<string, { status: string; jobId?: string }>();
	const all = await transcoderFleet((name): Platform => ({
		get capacity() {
			return o.capacity?.(name) ?? true;
		},
		async answer(req) {
			const path = new URL(req.url).pathname;
			if (path === '/jobs' || path === '/windows') {
				const body = (await req.json()) as { jobId: string };
				asked[path === '/jobs' ? 'jobs' : 'windows'].push({ name, ...body });
				states.set(name, { status: 'transcoding', jobId: body.jobId });
				return Response.json({}, { status: 202 });
			}
			return Response.json(states.get(name) ?? { status: 'idle' });
		},
	}));
	all.settings[TRANSCODE_LIMIT_KEY] = { min: 1, max: o.max ?? 10 };
	if (o.machines || o.enabled === false) all.settings[LONG_VIDEOS_KEY] = { enabled: o.enabled ?? true, maxMachines: o.machines ?? 8 };
	const main = await all.host(VIDEO);
	return { ...all, main, asked, states };
}

/** The job starts and its container opens the table with `windows` windows of a minute. */
async function begun(o: Parameters<typeof fleet>[0] & { windows?: number } = {}) {
	const f = await fleet(o);
	assert.equal((await f.slots.acquire(VIDEO, JOB, { min: 1, max: o.max ?? 10 })).granted, true);
	assert.equal(await f.main.object.startJob(message), 'started');
	const { Transcoder } = await import('../src/transcoder');
	const post = async (params: object, op: string, body: object = {}) => {
		const res = await Transcoder.handlers.split(new Request(`http://split.internal/${op}`, { method: 'POST', body: JSON.stringify(body) }), f.main.env, { params } as never);
		return { status: res.status, body: (await res.json()) as any };
	};
	const attempt = async () => ({ videoId: VIDEO, jobId: JOB, by: 'main', token: String((await f.main.job()).attemptStartedAt) });
	const mainAsks = async (op: string, body?: object) => post(await attempt(), op, body);
	const table = () => f.main.env.TRANSCODER.get(f.main.env.TRANSCODER.idFromName(VIDEO));
	const open = async () => {
		const answer = await mainAsks('open', { key: KEY, seconds: Array.from({ length: o.windows ?? 30 }, () => 60), spec: { source: { size: 1 } } });
		await settle();
		return answer;
	};
	assert.equal((await open()).status, 200);
	const helpers = () => [...f.hosts.keys()].filter((name) => name.startsWith('split:')).sort();
	const startAll = async () => {
		for (const name of helpers()) await fastTimers(async () => (await f.host(name)).runNext('helpStart'));
	};
	const orderOf = async (name: string) => (await f.host(name)).kv.get('help') as { by: string; token: string } | undefined;
	const helperAsks = async (name: string, op: string, body?: object, order?: { by: string; token: string }) => {
		const { by, token } = (order ?? (await orderOf(name)))!;
		return post({ videoId: VIDEO, jobId: JOB, by, token }, op, body);
	};
	const working = () => helpers().filter((name) => f.hosts.get(name)!.container.running);
	const view = async () => (await f.main.object.troubleshootState()).job.split;
	return { ...f, mainAsks, open, helpers, startAll, helperAsks, orderOf, working, view, table, attempt, post };
}

beforeEach(() => {
	mock.method(console, 'warn', () => {});
	mock.method(console, 'error', () => {});
	clearLongVideosCache();
	clearTranscodeLimitCache();
});
afterEach(() => mock.restoreAll());

describe('helpers of a long encode', () => {
	it('start as many as are free and of use, and each gets what it needs and nothing else', async () => {
		const f = await begun({ max: 4 });
		assert.equal(f.asked.jobs[0]!.split, true);
		await f.startAll();
		assert.deepEqual(f.helpers(), ['h1', 'h2', 'h3'].map((by) => `split:${VIDEO}:${by}`), 'four machines in all');
		assert.deepEqual(f.asked.windows.map((w) => [w.jobId, w.key, w.spec]), Array.from({ length: 3 }, () => [JOB, KEY, { source: { size: 1 } }]));
		assert.deepEqual(await f.view(), { done: 0, total: 30, machines: 4, secondsLeft: null });
		// The first window is the main container's, and no window is given twice
		const claims = [await f.mainAsks('claim'), ...await Promise.all(f.helpers().map((name) => f.helperAsks(name, 'claim')))].map((a) => a.body.window);
		assert.deepEqual(claims.sort(), [0, 1, 2, 3]);
		assert.equal((await f.helperAsks(f.helpers()[0]!, 'lost', { window: 0 })).status, 400, 'only the joiner says that');
	});

	it('are never more than the setting allows, and none when it is off, when the job is on its last attempt, or for a few windows', async () => {
		assert.equal((await begun({ machines: 3 })).helpers().length, 2);
		clearLongVideosCache();
		assert.equal((await begun({ windows: 3 })).helpers().length, 0);
		clearLongVideosCache();
		const off = await fleet({ enabled: false });
		await off.main.object.startJob(message);
		assert.equal(off.asked.jobs[0]!.split, undefined);
		clearLongVideosCache();
		clearTranscodeLimitCache();
		const one = await fleet({ max: 1 });
		await one.main.object.startJob(message);
		assert.equal(one.asked.jobs[0]!.split, undefined);
	});

	it('give their place to a short video at once, and none starts while one waits', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		assert.equal(f.working().length, 2);
		await f.helperAsks(f.helpers()[1]!, 'claim');
		// Two more videos arrive. min is 1: they wait for the autoscaling step, never for the long video
		const range = { min: 3, max: 3 };
		assert.equal((await f.slots.acquire('short-1', 'j1', range)).granted, true);
		await settle();
		assert.equal(f.working().length, 1);
		assert.equal((await f.slots.acquire('short-2', 'j2', range)).granted, true);
		await settle();
		assert.equal(f.working().length, 0);
		assert.equal((await f.view()).machines, 1);
		const { window } = (await f.mainAsks('claim')).body;
		assert.equal(window, 0);
		assert.equal((await f.mainAsks('claim')).body.window, 1, 'the window the helper had is free again');
		await f.main.runNext('watchdog');
		assert.equal(f.working().length, 0, 'nothing is free');
		await f.slots.release('short-1', 'j1');
		await f.main.runNext('watchdog');
		await f.startAll();
		assert.equal(f.working().length, 1, 'a free machine helps again');
	});

	it('a helper that stops loses its own window only, and another takes its place', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		const [a, b] = f.helpers() as [string, string];
		const lost = (await f.helperAsks(a, 'claim')).body;
		const kept = (await f.helperAsks(b, 'claim')).body;
		const old = (await f.orderOf(a))!;
		f.hosts.get(a)!.container.end('The container was stopped: exit code: 137');
		await settle();
		if (await f.orderOf(a)) await f.hosts.get(a)!.object.onStop({ exitCode: 137 });
		assert.equal((await f.view()).machines, 2);
		assert.deepEqual((await f.helperAsks(b, 'tick', { mine: [{ ...kept, at: 5 }] })).body, { ok: [true] });
		assert.equal((await f.helperAsks(a, 'done', lost, old)).status, 409, 'the old container is not listened to any more');
		await f.main.runNext('watchdog');
		await f.startAll();
		assert.equal(f.working().length, 2);
		assert.equal((await f.helperAsks(a, 'claim')).body.window, lost.window);
		assert.equal((await f.helperAsks(a, 'claim', {}, old)).status, 409);
	});

	it('that always break are not started for ever', async () => {
		const f = await begun({ max: 3 });
		for (let n = 0; n < 6; n++) {
			await f.startAll();
			for (const name of f.working()) await f.helperAsks(name, 'left', { error: 'ffmpeg exited 1' });
			await settle();
			await f.main.runNext('watchdog');
		}
		assert.ok(f.asked.windows.length >= HELPER_FAILURES_MAX && f.asked.windows.length <= HELPER_FAILURES_MAX + 1, `${f.asked.windows.length} starts`);
		assert.equal((await f.main.job()).status, 'running');
	});

	it('that find no container leave the job as it was', async () => {
		const f = await begun({ max: 3, capacity: (name) => name === VIDEO });
		await f.startAll();
		assert.equal(f.asked.windows.length, 0);
		assert.equal((await f.view()).machines, 1);
		assert.equal((await f.slots.snapshot()).inUse, 1);
		assert.equal((await f.main.job()).status, 'running');
		assert.ok(NO_INSTANCE);
	});

	it('that say nothing for long are given up', async () => {
		const f = await begun({ max: 2 });
		await f.startAll();
		const taken = (await f.helperAsks(f.helpers()[0]!, 'claim')).body;
		const later = Date.now() + HELPER_SILENT_MS + 1000;
		mock.method(Date, 'now', () => later);
		assert.ok(HELPER_SILENT_MS > SPLIT_LEASE_MS);
		f.states.set(VIDEO, { status: 'transcoding', jobId: JOB });
		await f.main.runNext('watchdog');
		assert.equal((await f.mainAsks('claim')).body.window, 0);
		assert.equal((await f.mainAsks('claim')).body.window, taken.window);
	});

	it('stop when the switch is turned off, and the job goes on alone', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		f.settings[LONG_VIDEOS_KEY] = { enabled: false, maxMachines: 8 };
		clearLongVideosCache();
		await f.main.runNext('watchdog');
		assert.equal(f.working().length, 0);
		assert.equal((await f.mainAsks('claim')).body.window, 0);
	});

	it('go when a job needs their place even if nobody told them', async () => {
		const f = await begun({ max: 2 });
		await f.startAll();
		const [name] = f.helpers() as [string];
		await f.slots.releaseHelper(`id:${name}`, JOB);
		await (await f.host(name)).runNext('helpWatch');
		assert.equal(f.working().length, 0);
	});
});

describe('what ends a long encode', () => {
	const ends: Record<string, (f: Awaited<ReturnType<typeof begun>>) => Promise<unknown>> = {
		cancelled: (f) => f.main.object.cancelJob(message),
		'replaced by a newer job': (f) => f.main.object.startJob({ ...message, jobId: JOB.replace('1', '2'), rev: 'fedcba543210' }),
		'failed for good': (f) => f.main.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'source_changed', fatal: true }),
		ready: (f) => f.main.object.onContainerEvent({ type: 'ready', jobId: JOB, result: RESULT }),
		'joined': (f) => f.mainAsks('close'),
	};
	for (const [how, end] of Object.entries(ends)) {
		it(`${how}: its helpers stop, give their places back, and can write nothing more to it`, async () => {
			const f = await begun({ max: 3 });
			await f.startAll();
			const orders = new Map(await Promise.all(f.helpers().map(async (name) => [name, (await f.orderOf(name))!] as const)));
			const { take, window } = (await f.helperAsks(f.helpers()[0]!, 'claim')).body;
			const old = await f.attempt();
			await fastTimers(() => end(f));
			await settle();
			assert.equal(f.working().length, 0);
			for (const [name, order] of orders) {
				assert.equal(await f.orderOf(name), undefined);
				assert.equal((await f.helperAsks(name, 'claim', {}, order)).status, 409);
				assert.equal((await f.helperAsks(name, 'done', { window, take }, order)).status, 409);
			}
			if (how !== 'joined') assert.equal((await f.post(old, 'open', { key: KEY, seconds: [60], spec: {} })).status, 409);
			assert.deepEqual(await f.slots.acquireHelpers(VIDEO, JOB, ['x'], { min: 1, max: 1 }), [], 'none is kept');
			const left = [...f.main.MEDIA_PRIVATE.objects.keys()].filter((k) => k.startsWith(workPrefix(message)));
			assert.deepEqual(left, []);
		});
	}

	it('the time of every container is in what the video costs', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		const later = Date.now() + 100_000;
		mock.method(Date, 'now', () => later);
		await f.mainAsks('close');
		await f.main.object.onContainerEvent({ type: 'ready', jobId: JOB, result: RESULT });
		const { containerSeconds } = f.main.events.filter((e: { type: string }) => e.type === 'ready').at(-1);
		assert.ok(containerSeconds >= 299 && containerSeconds <= 303, `${containerSeconds}`);
	});
});

describe('a long encode over a release', () => {
	it('keeps its table when the objects are reset, and its helpers when the main container is replaced', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		const [a] = f.helpers() as [string];
		const first = (await f.helperAsks(a, 'claim')).body;
		f.main.reset();
		f.hosts.get(a)!.reset();
		assert.deepEqual((await f.helperAsks(a, 'done', first)).body, { ok: true });
		const old = await f.attempt();
		const mains = (await f.mainAsks('claim')).body;

		await f.main.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'container_restarted', saved: 1 });
		assert.equal((await f.main.job()).status, 'waiting_retry');
		assert.equal(f.working().length, 2, 'they go on meanwhile');
		assert.equal((await f.helperAsks(a, 'claim')).body.window, 2);
		await fastTimers(() => f.main.runNext('retry'));
		assert.equal((await f.post(old, 'done', mains)).status, 409, 'the container before cannot say anything any more');
		await f.open();
		assert.equal((await f.view()).done, 1);
		assert.equal((await f.view()).machines, 3);
		assert.equal((await f.mainAsks('claim')).body.window, 0);
		assert.equal((await f.mainAsks('claim')).body.window, 3);
	});

	it('another version of the encoder starts the windows again, with helpers of its own', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		const old = (await f.orderOf(f.helpers()[0]!))!;
		await f.mainAsks('open', { key: 'b'.repeat(32), seconds: Array.from({ length: 30 }, () => 60), spec: { source: { size: 1 } } });
		await settle();
		await f.main.runNext('watchdog');
		await f.startAll();
		assert.equal((await f.helperAsks(f.helpers()[0]!, 'claim', {}, old)).status, 409);
		assert.ok(f.working().length > 0);
		assert.ok(f.asked.windows.slice(2).every((w) => w.key === 'b'.repeat(32)));
	});

	it('the last attempt is one container and one pass', async () => {
		const f = await begun({ max: 3 });
		await f.startAll();
		for (let n = 0; n < 2; n++) {
			await f.main.object.onContainerEvent({ type: 'failed', jobId: JOB, error: 'ffmpeg exited 1' });
			await fastTimers(() => f.main.runNext('retry'));
		}
		assert.deepEqual(f.asked.jobs.map((j) => [j.attempt, j.split, j.onePass]), [[1, true, undefined], [2, true, undefined], [3, undefined, true]]);
		assert.equal(f.working().length, 0);
	});
});
