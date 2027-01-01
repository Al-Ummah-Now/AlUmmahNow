/** The fully blurred version as its Durable Object makes it: what starts, what stops, what it may cost, and what is told. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { isVeilJobMessage, veilWorkOf } from '@al-ummah/shared-types';
import { NO_INSTANCE, transcoderHost } from './fixtures/container-host';
import { VeilRun, VEIL_TRIES, veilMaxSeconds, type VeilAnswer, type VeilHost } from '../src/veil-run';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const job = (jobId = 'veil-job-1') => ({ kind: 'blur_veil', videoId: VIDEO, jobId }) as const;
const WORK = { rev: 'bbbbbbbbbbbbbbbb', source: { rev: 'aaaaaaaaaaaaaaaa', access: 'priv' as const }, durationSeconds: 600 };

function world() {
	const kv = new Map<string, unknown>();
	const w = {
		kv, log: [] as string[], plans: [] as { at: number; jobId: string }[], now: 1_000_000,
		work: WORK as typeof WORK | null, answer: null as VeilAnswer | null, up: false,
		fail: {} as Partial<Record<'work' | 'launch' | 'report' | 'stop', string>>,
		grant: { granted: true, seconds: 1 } as Awaited<ReturnType<VeilHost['reserve']>>,
	};
	const may = (what: keyof typeof w.fail) => { if (w.fail[what]) throw new Error(w.fail[what]); };
	const run = new VeilRun({
		storage: { get: async (k: string) => structuredClone(kv.get(k)), put: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)), delete: async (k: string) => kv.delete(k) } as never,
		now: () => w.now,
		work: async () => { may('work'); return w.work; },
		reserve: async (tryId, seconds) => { w.log.push(`reserve ${tryId} ${seconds}`); return w.grant; },
		settle: async (tryId, seconds) => void w.log.push(`settle ${tryId} ${seconds}`),
		launch: async ({ source, prefix }) => { w.log.push(`launch ${source} ${prefix}`); may('launch'); w.up = true; w.answer = { jobId: (kv.get('veil') as { jobId: string }).jobId, status: 'running' }; },
		ask: async () => w.answer,
		running: () => w.up,
		stop: async () => { may('stop'); w.up = false; w.log.push('stop'); },
		report: async (r) => { may('report'); w.log.push(`report ${r.jobId} ${r.type}${r.type === 'failed' ? `: ${r.error}${r.limit ? ' (limit)' : ''}` : ''}`); },
		later: async (seconds, jobId) => void w.plans.push({ at: w.now + seconds * 1000, jobId }),
	});
	/** The next planned step, at its time */
	const next = async () => {
		const plan = w.plans.sort((a, b) => a.at - b.at).shift();
		assert.ok(plan, 'a step is planned');
		w.now = Math.max(w.now, plan.at);
		await run.step(plan.jobId);
	};
	return { w, run, next };
}

describe('the job of the fully blurred version', () => {
	beforeEach(() => void mock.method(console, 'warn', () => {}));
	afterEach(() => mock.restoreAll());

	it('reserves, makes it, stops the container, pays what was used and tells', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		assert.deepEqual(w.log, [`reserve veil:veil-job-1:1 ${veilMaxSeconds(600)}`, `launch priv/${VIDEO}/aaaaaaaaaaaaaaaa priv/${VIDEO}/bbbbbbbbbbbbbbbb`]);
		await next();
		w.answer = { jobId: 'veil-job-1', status: 'ready' };
		await next();
		assert.deepEqual(w.log.slice(2), ['stop', 'settle veil:veil-job-1:1 40', 'report veil-job-1 ready']);
		assert.equal(w.kv.size, 0);
		await next().catch(() => undefined);
		assert.equal(w.log.length, 5, 'a step that comes late does nothing');
	});

	it('does nothing when nobody wants it any more', async () => {
		const { w, run, next } = world();
		w.work = null;
		await run.take(job());
		await next();
		assert.deepEqual([w.log, w.kv.size], [[], 0]);
	});

	it('tries a failure again under a new reservation, and says so after the last', async () => {
		const { w, run, next } = world();
		await run.take(job());
		for (let i = 1; i <= VEIL_TRIES; i++) {
			await next();
			w.answer = { jobId: 'veil-job-1', status: 'failed', error: 'ffmpeg exited with 1' };
			await next();
		}
		const names = w.log.filter((l) => l.startsWith('reserve')).map((l) => l.split(' ')[1]);
		assert.deepEqual(names, [1, 2, 3].map((n) => `veil:veil-job-1:${n}`));
		assert.equal(w.log.filter((l) => l.startsWith('settle')).length, VEIL_TRIES);
		assert.equal(w.log.at(-1), 'report veil-job-1 failed: ffmpeg exited with 1');
	});

	it('does not try again what can never work', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		w.answer = { jobId: 'veil-job-1', status: 'failed', error: 'no_rung', fatal: true };
		await next();
		assert.equal(w.log.at(-1), 'report veil-job-1 failed: no_rung');
	});

	it('starts nothing above the spending limit, and waits when the limit can not be read', async () => {
		const full = world();
		full.w.grant = { granted: false, reason: 'limit' };
		await full.run.take(job());
		await full.next();
		assert.deepEqual(full.w.log.slice(1), ["report veil-job-1 failed: the month's spending limit is reached (limit)"]);
		const unread = world();
		unread.w.grant = { granted: false, reason: 'unreadable' };
		await unread.run.take(job());
		await unread.next();
		unread.w.grant = { granted: true, seconds: 1 };
		await unread.next();
		assert.equal(unread.w.up, true);
	});

	it('never runs longer than it reserved', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		const began = w.now;
		while (w.up) await next();
		assert.ok(w.now - began <= (veilMaxSeconds(600) + 20) * 1000);
		assert.match(w.log.find((l) => l.startsWith('settle'))!, /^settle veil:veil-job-1:1 \d+$/);
	});

	it('counts a start without a container as no try, and pays nothing worth naming', async () => {
		const { w, run, next } = world();
		w.fail.launch = NO_INSTANCE;
		await run.take(job());
		for (let i = 0; i < VEIL_TRIES + 2; i++) { w.plans = w.plans.slice(-1); await next(); }
		assert.equal(w.log.some((l) => l.startsWith('report')), false);
		delete w.fail.launch;
		w.plans = w.plans.slice(-1);
		await next();
		assert.equal(w.up, true);
	});

	it('keeps how it ended until api-videos took it, and does not make it again', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		w.answer = { jobId: 'veil-job-1', status: 'ready' };
		w.fail.report = 'HTTP 500';
		await next();
		await next();
		delete w.fail.report;
		await next();
		assert.equal(w.log.filter((l) => l.startsWith('launch')).length, 1);
		assert.equal(w.log.at(-1), 'report veil-job-1 ready');
	});

	it('a container that can not be stopped is looked at again, not forgotten', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		w.answer = { jobId: 'veil-job-1', status: 'ready' };
		w.fail.stop = 'reset';
		await next();
		assert.equal(w.up, true);
		delete w.fail.stop;
		await next();
		assert.equal(w.log.at(-1), 'report veil-job-1 ready');
	});

	it('a newer job takes the place of the one that runs', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		await run.take(job('veil-job-2'));
		assert.equal(w.up, false);
		while (!w.up) await next();
		w.answer = { jobId: 'veil-job-2', status: 'ready' };
		while (w.up) await next();
		assert.deepEqual(w.log.filter((l) => l.startsWith('report')), ['report veil-job-2 ready']);
	});

	it('the same job sent twice is made once', async () => {
		const { w, run, next } = world();
		await run.take(job());
		await next();
		await run.take(job());
		await next();
		assert.equal(w.log.filter((l) => l.startsWith('launch')).length, 1);
	});
});

it('the real object makes it: only the named folders, the limit asked first, its container gone at the end', async () => {
	const asked: { path: string; body?: unknown }[] = [];
	const reports: { path: string; body: unknown }[] = [];
	const spent: unknown[] = [];
	let status = 'running';
	const host = await transcoderHost(
		{ capacity: true, answer: async (req) => {
			const path = new URL(req.url).pathname;
			if (path !== '/veil') return Response.json({});
			if (req.method === 'POST') { asked.push({ path, body: await req.json() }); return Response.json({ status }, { status: 202 }); }
			return Response.json({ jobId: 'veil-job-1', status });
		} },
		`veil:${VIDEO}`,
		{
			TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: (name: string) => ({
				reserveBlur: async (...args: unknown[]) => { spent.push([name, 'reserve', ...args]); return { granted: true, seconds: 1 }; },
				settleBlur: async (...args: unknown[]) => void spent.push([name, 'settle', args[0]]),
			}) },
			VIDEOS: { fetch: async (req: Request) => {
				const path = new URL(req.url).pathname;
				if (path.endsWith('/work')) return Response.json({ success: true, work: WORK });
				reports.push({ path, body: await req.json() });
				return Response.json({ success: true });
			} },
		},
	);
	await host.object.makeVeil(job());
	await host.runNext('veilStep');
	assert.deepEqual(asked, [{ path: '/veil', body: { jobId: 'veil-job-1', prefix: `priv/${VIDEO}/bbbbbbbbbbbbbbbb` } }]);
	assert.equal(host.container.running, true);
	host.reset();
	status = 'ready';
	await host.runNext('veilStep');
	assert.deepEqual(reports, [{ path: '/internal/media/veil', body: { videoId: VIDEO, jobId: 'veil-job-1', rev: WORK.rev, type: 'ready' } }]);
	assert.equal(host.container.running, false);
	assert.deepEqual(spent, [['blur-budget', 'reserve', 'veil:veil-job-1:1', 'veil', veilMaxSeconds(600)], ['blur-budget', 'settle', 'veil:veil-job-1:1']]);
});

it('reads only whole messages', () => {
	assert.equal(isVeilJobMessage(job()), true);
	for (const bad of [null, {}, { ...job(), kind: 'mp4' }, { ...job(), videoId: '../x' }, { ...job(), jobId: 'a/b' }]) assert.equal(isVeilJobMessage(bad), false);
	assert.deepEqual(veilWorkOf(WORK), WORK);
	for (const bad of [null, {}, { ...WORK, rev: '../x' }, { ...WORK, rev: WORK.source.rev }, { ...WORK, source: { ...WORK.source, access: 'public' } }, { ...WORK, durationSeconds: '9' }]) assert.equal(veilWorkOf(bad), null);
});
