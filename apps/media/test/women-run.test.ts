/** The blurred version as its Durable Object makes it: what starts, what stops, what it may cost, and what is told. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { WOMEN_STOPPED, isWomenJobMessage, womenWorkOf, type WomenWork } from '@al-ummah/shared-types';
import { NO_INSTANCE, transcoderHost } from './fixtures/container-host';
import { WOMEN_MARGIN_SECONDS as MARGIN_SECONDS, womenMaxSeconds } from '@al-ummah/shared-types';
import { WomenRun, WOMEN_TRIES, type WomenAnswer, type WomenHost } from '../src/women-run';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const job = (jobId = 'women-job-1') => ({ kind: 'blur_women', videoId: VIDEO, jobId }) as const;
const WORK = { rev: 'bbbbbbbbbbbbbbbb', source: { rev: 'aaaaaaaaaaaaaaaa', access: 'priv' as const }, durationSeconds: 600, places: `priv/${VIDEO}/places/aaaaaaaaaaaaaaaa.json` };

function world() {
	const kv = new Map<string, unknown>();
	const w = {
		kv, log: [] as string[], plans: [] as { at: number; token: string }[], reports: [] as unknown[], now: 1_000_000,
		work: WORK as WomenWork | null, during: null as null | ((what: string) => Promise<void> | void), answer: null as WomenAnswer | null, up: false, left: 0,
		fail: {} as Partial<Record<'work' | 'wanted' | 'launch' | 'report' | 'stop', string>>,
		place: true, keep: true, wanted: true, asked: 0,
		grant: { granted: true, seconds: 1 } as Awaited<ReturnType<WomenHost['reserve']>>,
	};
	const may = async (what: keyof typeof w.fail) => { await w.during?.(what); if (w.fail[what]) throw new Error(w.fail[what]); };
	const run = new WomenRun({
		storage: { get: async (k: string) => structuredClone(kv.get(k)), put: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)), delete: async (k: string) => kv.delete(k) } as never,
		now: () => w.now,
		work: async () => { await may('work'); return w.work; },		wanted: async () => { await may('wanted'); w.asked += 1; return w.wanted; },
		reserve: async (tryId, seconds) => { w.log.push(`reserve ${tryId} ${seconds}`); return w.grant; },
		settle: async (tryId, seconds) => void w.log.push(`settle ${tryId} ${seconds}`),
		place: async () => w.place,
		keepPlace: async () => w.keep,
		leavePlace: async () => void (w.left += 1),
		launch: async ({ jobId, source, prefix }) => { w.log.push(`launch ${source} ${prefix}`); await may('launch'); w.up = true; w.answer = { jobId, status: 'running' }; },
		ask: async () => w.answer,
		running: () => w.up,
		stop: async () => { await may('stop'); w.up = false; w.log.push('stop'); },
		report: async (r) => { await may('report'); w.reports.push(r); w.log.push(`report ${r.jobId} ${r.type}${r.type === 'failed' ? `: ${r.error}${r.limit ? ' (limit)' : ''}${r.final ? ' (final)' : ''}` : ''}`); },
		later: async (seconds, token) => void w.plans.push({ at: w.now + seconds * 1000, token }),
	});
	/** The next planned step, at its time */
	const next = async () => {
		const plan = w.plans.sort((a, b) => a.at - b.at).shift();
		assert.ok(plan, 'a step is planned');
		w.now = Math.max(w.now, plan.at);
		await run.step(plan.token);
	};
	/** Every step that is due in the next so many seconds */
	const pass = async (seconds: number) => {
		const end = w.now + seconds * 1000;
		while (w.plans.some((p) => p.at <= end)) await next();
		w.now = end;
	};
	const count = (what: string) => w.log.filter((l) => l.startsWith(what)).length;
	return { w, run, next, pass, count };
}

/** Resolved from outside */
function signal() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve: () => resolve() };
}

describe('the job of the blurred version', () => {
	beforeEach(() => void mock.method(console, 'warn', () => {}));
	afterEach(() => mock.restoreAll());

	it('reserves, makes it, stops the container, pays what was used and tells', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		assert.deepEqual(w.log, [`reserve women:women-job-1:1 ${womenMaxSeconds(600) + MARGIN_SECONDS}`, `launch priv/${VIDEO}/aaaaaaaaaaaaaaaa priv/${VIDEO}/bbbbbbbbbbbbbbbb`]);
		await next();
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		await next();
		assert.deepEqual(w.log.slice(2), ['stop', 'settle women:women-job-1:1 40', 'report women-job-1 ready']);
		assert.equal(w.kv.size, 0);
		await next().catch(() => undefined);
		assert.equal(w.log.length, 5, 'a step that comes late does nothing');
	});

	it('does nothing when nobody wants it any more', async () => {
		const { w, run, pass } = world();
		w.work = null;
		await run.take(job());
		await pass(0);
		assert.deepEqual([w.log, w.kv.size], [[], 0]);
	});

	it('asks now and then whether it is still wanted, and stops when it is not; no answer says nothing', async () => {
		const { w, run, pass } = world();
		w.work = { ...WORK, durationSeconds: 6000 };
		await run.take(job());
		await pass(9 * 60);
		assert.equal(w.asked, 0);
		w.fail.wanted = 'away';
		await pass(3 * 60);
		assert.deepEqual([w.up, w.asked], [true, 0]);
		assert.ok(w.plans.every((p) => p.at - w.now <= 20_000), 'it is looked at as often as before');
		delete w.fail.wanted;
		await pass(10 * 60);
		assert.deepEqual([w.up, w.asked], [true, 1]);
		w.wanted = false;
		await pass(10 * 60);
		assert.deepEqual([w.up, w.asked, w.log.at(-1)], [false, 2, 'report women-job-1 failed: not wanted any more (limit)']);
	});

	it('an upload does not wait for the answer to whether it is still wanted, and neither does the next look', async (t) => {
		const { w, run, next, pass } = world();
		w.work = { ...WORK, durationSeconds: 6000 };
		await run.take(job());
		await pass(595);
		const asking = signal();
		w.during = (what) => {
			if (what !== 'wanted') return;
			asking.resolve();
			return new Promise<void>(() => undefined);
		};
		t.mock.timers.enable({ apis: ['setTimeout'] });
		let kept = 0;
		Object.defineProperty(w, 'keep', { get: () => { kept++; return true; } });
		const look = next();
		await asking.promise;
		await run.giveWay();
		await look;
		assert.deepEqual([w.up, w.reports, kept], [false, [], 0], 'it stopped for the upload, and begins again after it');
		// Alone it is left after its time, and not asked again at once
		const other = world();
		other.w.work = w.work;
		await other.run.take(job());
		await other.pass(595);
		const again = signal();
		let asked = 0;
		other.w.during = (what) => {
			if (what !== 'wanted') return;
			asked++;
			again.resolve();
			return new Promise<void>(() => undefined);
		};
		const slow = other.next();
		await again.promise;
		t.mock.timers.tick(15_000);
		await slow;
		await other.next();
		assert.deepEqual([other.w.up, asked], [true, 1]);
	});

	it('tries a failure again under a new reservation, and says so after the last', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		for (let i = 1; i <= WOMEN_TRIES; i++) {
			if (!w.up) await next();
			w.answer = { jobId: 'women-job-1', status: 'failed', error: 'ffmpeg exited with 1' };
			await next();
		}
		const names = w.log.filter((l) => l.startsWith('reserve')).map((l) => l.split(' ')[1]);
		assert.deepEqual(names, [1, 2].map((n) => `women:women-job-1:${n}`));
		assert.equal(w.log.filter((l) => l.startsWith('settle')).length, WOMEN_TRIES);
		assert.equal(w.log.at(-1), 'report women-job-1 failed: ffmpeg exited with 1');
	});

	it('does not try again what can never work', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		w.answer = { jobId: 'women-job-1', status: 'failed', error: 'no_rung', fatal: true };
		await next();
		assert.equal(w.log.at(-1), 'report women-job-1 failed: no_rung (final)');
	});

	it('starts nothing above the spending limit, and waits when the limit can not be read', async () => {
		const full = world();
		full.w.grant = { granted: false, reason: 'limit' };
		await full.run.take(job());
		await full.pass(0);
		assert.deepEqual(full.w.log.slice(1), ["report women-job-1 failed: the month's spending limit is reached (limit)"]);
		const unread = world();
		unread.w.grant = { granted: false, reason: 'unreadable' };
		await unread.run.take(job());
		await unread.pass(0);
		unread.w.grant = { granted: true, seconds: 1 };
		await unread.next();
		assert.equal(unread.w.up, true);
	});

	it('never runs longer than it reserved', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		const began = w.now;
		while (w.up) await next();
		assert.ok(w.now - began <= (womenMaxSeconds(600) + 20) * 1000);
		assert.match(w.log.find((l) => l.startsWith('settle'))!, /^settle women:women-job-1:1 \d+$/);
		assert.equal(w.log.at(-1), 'report women-job-1 failed: it took longer than it may (final)', 'another try would cost as much and end the same');
		assert.equal(w.kv.size, 0);
	});

	it('waits without an end and without a cost while uploads need the containers', async () => {
		const { w, run, pass, count } = world();
		w.place = false;
		await run.take(job());
		await pass(24 * 3600);
		assert.deepEqual(w.log, []);
		w.place = true;
		await pass(120);
		assert.equal(count('launch'), 1);
	});

	it('gives its container to an upload, and begins again later; that is no try', async () => {
		for (const how of ['told', 'asked'] as const) {
			const { w, run, pass, count } = world();
			await run.take(job());
			await pass(40);
			if (how === 'told') await run.giveWay();
			else { w.keep = false; await pass(20); w.keep = true; }
			assert.deepEqual([w.up, w.left, count('settle'), (w.kv.get('women') as { tries: number }).tries], [false, 1, 1, 0], how);
			await pass(120);
			assert.deepEqual([w.up, count('launch')], [true, 2], how);
		}
		const idle = world();
		await idle.run.giveWay();
		assert.deepEqual(idle.w.log, []);
	});

	/** A day in which an upload takes its container each time, most of the way through */
	async function stoppedDay({ w, run, next }: ReturnType<typeof world>, jobId = 'women-job-1') {
		await run.take(job(jobId));
		const starts: number[] = [];
		while (w.kv.has('women') || !starts.length) {
			assert.ok(starts.length < 10, 'it never ends');
			await next();
			if (!w.up) continue;
			starts.push(w.now);
			const until = w.now + (womenMaxSeconds(600) / 3) * 1000;
			while (w.up && w.now < until) await next();
			await run.giveWay();
		}
		return starts;
	}

	it('stopped for uploads again and again it waits longer each time, and is left for a day before it has cost more than twice its time', async () => {
		const it = world();
		const starts = await stoppedDay(it);
		const paid = it.w.log.filter((l) => l.startsWith('settle')).reduce((sum, l) => sum + Number(l.split(' ')[2]), 0);
		assert.ok(paid > womenMaxSeconds(600) && paid <= 2 * womenMaxSeconds(600), String(paid));
		const waits = starts.slice(1).map((at, i) => at - starts[i]!);
		assert.ok(waits.length >= 2 && waits.every((wait, i) => !i || wait > waits[i - 1]!), String(waits));
		assert.deepEqual([it.count('report'), it.w.log.at(-1)], [1, 'report women-job-1 failed: uploads needed its place again and again (limit)']);
	});

	it('is given up after three such days, and another job or a good end begins the count anew', async () => {
		const it = world();
		const last = () => it.w.log.at(-1);
		for (const jobId of ['women-job-1', 'women-job-1', 'women-job-2', 'women-job-2']) {
			await stoppedDay(it, jobId);
			assert.match(last()!, /\(limit\)$/);
		}
		await stoppedDay(it, 'women-job-2');
		assert.equal(last(), `report women-job-2 failed: ${WOMEN_STOPPED} (final)`);
		assert.equal(it.w.kv.size, 0);
		await stoppedDay(it, 'women-job-3');
		await it.run.take(job('women-job-3'));
		await it.pass(0);
		it.w.answer = { jobId: 'women-job-3', status: 'ready' };
		await it.pass(20);
		assert.deepEqual([last(), it.w.kv.size], ['report women-job-3 ready', 0]);
	});

	it('is looked at once more before it makes room: what was ready is not thrown away', async () => {
		for (const [answer, told] of [[{ status: 'ready' }, 'report women-job-1 ready'], [{ status: 'failed', error: 'x', fatal: true }, 'report women-job-1 failed: x (final)']] as const) {
			const { w, run, pass, count } = world();
			await run.take(job());
			await pass(0);
			w.answer = { jobId: 'women-job-1', ...answer };
			await run.giveWay();
			assert.deepEqual([w.up, w.left, count('settle'), count('report')], [false, 1, 1, 0], 'the upload does not wait until it is told');
			await pass(0);
			assert.equal(w.log.at(-1), told);
		}
	});

	it('an upload does not wait for a look that is under way', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		const ask = Object.getOwnPropertyDescriptor(run, 'host')!.value as { ask: () => Promise<unknown> };
		const real = ask.ask;
		ask.ask = () => { ask.ask = real; return new Promise(() => undefined); };
		const look = next();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const began = Date.now();
		await run.giveWay();
		await look;
		assert.ok(Date.now() - began < 1000 && !w.up);
	});

	it('a look that is cut short says nothing: what was ready is kept, also when its time or its place is over', async () => {
		for (const over of ['time', 'place'] as const) {
			const { w, run, next, pass } = world();
			await run.take(job());
			await pass(0);
			await pass(womenMaxSeconds(600) - 30);
			w.now += 60_000;
			if (over === 'place') w.keep = false;
			const host = Object.getOwnPropertyDescriptor(run, 'host')!.value as { ask: () => Promise<unknown> };
			const real = host.ask;
			host.ask = () => { host.ask = real; w.answer = { jobId: 'women-job-1', status: 'ready' }; return new Promise(() => undefined); };
			const look = next();
			await new Promise((resolve) => setTimeout(resolve, 5));
			await run.giveWay();
			await look;
			await pass(0);
			assert.equal(w.log.at(-1), 'report women-job-1 ready', over);
		}
	});

	it('a container that is gone, or says nothing, when its time is over is an ordinary failed try', async () => {
		for (const how of ['gone', 'silent'] as const) {
			const { w, run, next, pass } = world();
			await run.take(job());
			await pass(0);
			await pass(womenMaxSeconds(600) - 30);
			assert.equal(w.up, true);
			w.now += 60_000;
			if (how === 'gone') w.up = false;
			else w.answer = null;
			await next();
			assert.deepEqual([w.up, w.reports, (w.kv.get('women') as { tries: number }).tries], [false, [], 1], how);
		}
	});

	it('gives its place back however it ends', async () => {
		for (const end of ['ready', 'failed', 'limit'] as const) {
			const { w, run, pass } = world();
			if (end === 'limit') w.grant = { granted: false, reason: 'limit' };
			await run.take(job());
			await pass(0);
			if (w.answer) w.answer = { ...w.answer, status: end };
			await pass(20);
			assert.equal(w.left, 1, end);
		}
	});

	it('says that it is under way when it is sent again', async () => {
		const { w, run, pass } = world();
		await run.take(job());
		await pass(0);
		await run.take(job());
		assert.deepEqual(w.reports, [{ videoId: VIDEO, jobId: 'women-job-1', type: 'working' }]);
	});

	it('counts a start without a container as no try, and has one look planned however often it waits', async () => {
		const { w, run, pass, count } = world();
		w.fail.launch = NO_INSTANCE;
		await run.take(job());
		await pass(0);
		for (let i = 2; i <= WOMEN_TRIES + 5; i++) {
			await pass(120);
			assert.equal(count('launch'), i, 'one start each two minutes');
		}
		assert.equal(count('report'), 0);
		delete w.fail.launch;
		await pass(120);
		assert.equal(w.up, true);
		// The looks of the starts before are over: the one that runs is not looked at more often for them
		assert.ok(w.plans.length <= 2, `${w.plans.length} planned`);
	});

	it('keeps how it ended until api-videos took it, and does not make it again', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		w.fail.report = 'HTTP 500';
		await next();
		await next();
		delete w.fail.report;
		await next();
		assert.equal(w.log.filter((l) => l.startsWith('launch')).length, 1);
		assert.equal(w.log.at(-1), 'report women-job-1 ready');
	});

	it('a container that can not be stopped is looked at again, not forgotten', async () => {
		const { w, run, next, pass } = world();
		await run.take(job());
		await pass(0);
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		w.fail.stop = 'reset';
		await next();
		assert.equal(w.up, true);
		delete w.fail.stop;
		await next();
		assert.equal(w.log.at(-1), 'report women-job-1 ready');
	});

	it('a newer job takes the place of the one that runs, which is paid once and told with its folder', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		await run.take(job('women-job-2'));
		await pass(0);
		assert.deepEqual(w.reports, [{ videoId: VIDEO, jobId: 'women-job-1', rev: WORK.rev, type: 'failed', error: 'a newer job took its place' }]);
		assert.deepEqual([w.up, count('settle women:women-job-1:1'), count('launch')], [true, 1, 2]);
		w.answer = { jobId: 'women-job-2', status: 'ready' };
		await pass(60);
		assert.deepEqual(w.log.filter((l) => l.startsWith('report')).slice(1), ['report women-job-2 ready']);
		assert.deepEqual([w.kv.size, w.plans.length, count('settle')], [0, 0, 2]);
	});

	it('a job that nobody wants any more is stopped, paid for what it used, and its files go', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(40);
		await run.drop('women-job-0');
		assert.equal(w.up, true, 'another one');
		await run.drop('women-job-1');
		assert.deepEqual([w.up, w.log.slice(-3)], [false, ['stop', 'settle women:women-job-1:1 40', 'report women-job-1 failed: not wanted any more (limit)']]);
		assert.equal((w.reports.at(-1) as { rev?: string }).rev, WORK.rev);
		await pass(3600);
		assert.deepEqual([w.kv.size, count('reserve')], [0, 1]);
		// One that did not begin yet
		await run.take(job('women-job-2'));
		await run.drop('women-job-2');
		await pass(3600);
		assert.deepEqual([w.kv.size, count('reserve')], [0, 1]);
	});

	it('one that ended already is still told as it ended, and one that can not be stopped is asked for again', async () => {
		const ended = world();
		await ended.run.take(job());
		await ended.pass(0);
		ended.w.answer = { jobId: 'women-job-1', status: 'ready' };
		ended.w.fail.report = 'away';
		await ended.next();
		await ended.run.drop('women-job-1');
		delete ended.w.fail.report;
		await ended.pass(3600);
		assert.equal(ended.w.log.at(-1), 'report women-job-1 ready');
		const stuck = world();
		await stuck.run.take(job());
		await stuck.pass(0);
		stuck.w.fail.stop = 'away';
		await assert.rejects(stuck.run.drop('women-job-1'), /away/);
		assert.equal(stuck.w.up, true);
		delete stuck.w.fail.stop;
		await stuck.run.drop('women-job-1');
		assert.deepEqual([stuck.w.up, stuck.w.kv.size], [false, 0]);
	});

	it('a newer job that comes in the middle of a step, or while the one before is told, is made too', async () => {
		for (const when of ['work', 'launch', 'stop', 'report']) {
			const { w, run, pass, count } = world();
			await run.take(job());
			w.during = async (what) => {
				if (what !== when) return;
				w.during = null;
				await run.take(job('women-job-2'));
			};
			await pass(0);
			w.answer = w.answer && { ...w.answer, status: 'ready' };
			await pass(20);
			for (let i = 0; i < 5; i++) { w.answer = w.answer && { ...w.answer, status: 'ready' }; await pass(20); }
			assert.equal(w.log.at(-1), 'report women-job-2 ready', when);
			assert.equal(count('settle'), count('launch'), `${when}: each start is paid once`);
			assert.equal(w.kv.size, 0, when);
		}
	});

	it('a newer job nobody wants leaves the one that runs alone', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		w.work = null;
		await run.take(job('women-job-2'));
		await pass(0);
		assert.deepEqual([w.up, count('stop')], [true, 0]);
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		await pass(20);
		assert.equal(w.log.at(-1), 'report women-job-1 ready');
	});

	it('takes up a newer job later when api-videos is away', async () => {
		const { w, run, pass } = world();
		w.fail.work = 'HTTP 503';
		await run.take(job());
		await pass(0);
		assert.equal(w.up, false);
		delete w.fail.work;
		await pass(120);
		assert.equal(w.up, true);
	});

	it('the same job sent twice is made once, and does not shorten the wait after a failure', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		await run.take(job());
		await pass(0);
		assert.equal(count('launch'), 1);
		w.answer = { jobId: 'women-job-1', status: 'failed', error: 'x' };
		await pass(20);
		assert.equal(w.up, false);
		await run.take(job());
		await pass(290);
		assert.equal(count('launch'), 1);
		await pass(20);
		assert.equal(count('launch'), 2);
	});

	it('the same job sent again brings back a chain that was lost', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		w.plans.length = 0;
		await pass(60);
		await run.take(job());
		assert.equal(w.plans.length, 0, 'not while its step may still come');
		await pass(600);
		await run.take(job());
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		await pass(0);
		assert.deepEqual([w.log.at(-1), count('launch')], ['report women-job-1 ready', 1]);
	});

	it('does not take the answer of another job for its own', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		for (const status of ['ready', 'failed']) {
			w.answer = { jobId: 'women-job-0', status, fatal: true };
			await pass(20);
			assert.deepEqual([w.up, count('report')], [true, 0], status);
		}
	});

	it('gives a try up after two minutes without an answer, not after one missed look', async () => {
		const { w, run, pass } = world();
		await run.take(job());
		await pass(0);
		w.answer = null;
		await pass(100);
		assert.equal(w.up, true);
		w.answer = { jobId: 'women-job-1', status: 'running' };
		await pass(20);
		w.answer = null;
		await pass(100);
		assert.equal(w.up, true, 'an answer begins the count anew');
		await pass(20);
		assert.equal(w.up, false);
		assert.equal((w.kv.get('women') as { tries: number }).tries, 1);
	});

	it('sees at the next look that its container stopped', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		w.up = false;
		await pass(20);
		assert.equal(count('settle women:women-job-1:1 20'), 1);
		await pass(300);
		assert.equal(count('launch'), 2);
	});

	it('tells the folder of an earlier try when nobody wants the next one', async () => {
		const { w, run, pass } = world();
		await run.take(job());
		await pass(0);
		w.answer = { jobId: 'women-job-1', status: 'failed', error: 'x' };
		await pass(20);
		w.work = null;
		await pass(300);
		assert.deepEqual(w.reports, [{ videoId: VIDEO, jobId: 'women-job-1', rev: WORK.rev, type: 'failed', error: 'not wanted any more', limit: true }]);
		assert.equal(w.kv.size, 0);
	});

	it('stops telling when nobody takes it for hours: the sweep of api-videos begins again', async () => {
		const { w, run, pass, count } = world();
		await run.take(job());
		await pass(0);
		w.answer = { jobId: 'women-job-1', status: 'ready' };
		w.fail.report = 'HTTP 400';
		await pass(4 * 3600);
		assert.deepEqual([w.kv.size, w.plans.length, count('launch')], [0, 0, 1]);
	});
});

it('the real object makes it: only the named folders, the limit asked first, its container gone at the end', async () => {
	const asked: { path: string; body?: unknown }[] = [];
	const reports: { path: string; body: unknown }[] = [];
	const spent: unknown[] = [];
	const places: unknown[] = [];
	let status = 'running';
	const tracks = [{ id: 'orig', language: 'ar', label: 'Arabic', kind: 'original', isDefault: true }, { id: 'trk12345', language: 'en', label: 'English', kind: 'dub', isDefault: false }];
	const host = await transcoderHost(
		{ capacity: true, answer: async (req) => {
			const path = new URL(req.url).pathname;
			if (path !== '/women') return Response.json({});
			if (req.method === 'POST') { asked.push({ path, body: await req.json() }); return Response.json({ status }, { status: 202 }); }
			return Response.json({ jobId: 'women-job-1', status, audio: true });
		} },
		`women:${VIDEO}`,
		{
			TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: (name: string) => ({
				reserveBlur: async (...args: unknown[]) => { spent.push([name, 'reserve', ...args]); return { granted: true, seconds: 1 }; },
				settleBlur: async (...args: unknown[]) => void spent.push([name, 'settle', args[0]]),
				acquireSpare: async (...args: unknown[]) => { places.push(['acquire', name, ...args.slice(1, 3)]); return true; },
				releaseHelper: async (_id: string, jobId: string) => void places.push(['release', name, jobId]),
			}) },
			VIDEOS: { fetch: async (req: Request) => {
				const path = new URL(req.url).pathname;
				if (path.endsWith('/work')) return Response.json({ success: true, work: { ...WORK, audio: { of: 'master_a7.m3u8', tracks } } });
				reports.push({ path, body: await req.json() });
				return Response.json({ success: true });
			} },
		},
	);
	await host.object.makeWomen(job());
	await host.runNext('womenStep');
	await host.runNext('womenStep');
	assert.deepEqual(asked, [{ path: '/women', body: { jobId: 'women-job-1', prefix: `priv/${VIDEO}/bbbbbbbbbbbbbbbb`, durationSeconds: 600, tracks } }]);
	assert.equal(host.container.running, true);
	host.reset();
	status = 'ready';
	await host.runNext('womenStep');
	assert.deepEqual(reports, [{ path: '/internal/media/women', body: { videoId: VIDEO, jobId: 'women-job-1', rev: WORK.rev, type: 'ready', audio: true } }]);
	assert.equal(host.container.running, false);
	assert.deepEqual(spent, [['blur-budget', 'reserve', 'women:women-job-1:1', 'women', womenMaxSeconds(600) + MARGIN_SECONDS, `women-of:${VIDEO}`], ['blur-budget', 'settle', 'women:women-job-1:1']]);
	assert.deepEqual(places, [['acquire', 'global', VIDEO, 'women-job-1'], ['release', 'global', 'women-job-1']]);
});

it('reads only whole messages', () => {
	assert.equal(isWomenJobMessage(job()), true);
	for (const bad of [null, {}, { ...job(), kind: 'mp4' }, { ...job(), videoId: '../x' }, { ...job(), jobId: 'a/b' }]) assert.equal(isWomenJobMessage(bad), false);
	assert.deepEqual(womenWorkOf(WORK), WORK);
	for (const bad of [null, {}, { ...WORK, rev: '../x' }, { ...WORK, rev: WORK.source.rev }, { ...WORK, source: { ...WORK.source, access: 'public' } }, { ...WORK, durationSeconds: '9' }, { ...WORK, durationSeconds: 0 }, { ...WORK, places: undefined }, { ...WORK, places: `priv/${VIDEO}/aaaaaaaaaaaaaaaa/thumb.jpg` }, { ...WORK, places: 'priv/../places/x.json' }]) assert.equal(womenWorkOf(bad), null);
});
