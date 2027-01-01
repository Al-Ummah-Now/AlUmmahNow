/** The run over waiting pictures: nothing starts without need or without a reservation, and the container always stops. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkPictures, ENOUGH, LONGEST_WAIT_MS, RUN_MAX_SECONDS, WORK_SECONDS, type PicturesHost, type Rest } from '../src/pictures';

function world(waiting: string[], over: Partial<PicturesHost> = {}) {
	const log: string[] = [];
	const w = { log, time: 100_000_000, oldest: 0, rest: undefined as Rest | undefined };
	const host: PicturesHost = {
		waiting: async () => ({ waiting: waiting.length, oldest: w.oldest }),
		rest: async () => w.rest,
		keepRest: async (rest) => void (w.rest = rest),
		release: async (rev) => void log.push(`release ${rev}`),
		next: async () => (waiting.length ? { rev: waiting.shift()!, bytes: new ArrayBuffer(1) } : null),
		save: async (rev, answer) => void log.push(`${rev} ${answer.result}`),
		reserve: async (_id, seconds) => (log.push(`reserve ${seconds}`), { granted: true }),
		settle: async (_id, seconds) => void log.push(`settle ${seconds}`),
		start: async () => void log.push('start'),
		check: async () => ((w.time += 2000), { result: 'none' }),
		stop: async () => void log.push('stop'),
		now: () => w.time,
		log: () => undefined,
		...over,
	};
	return { w, log, run: () => checkPictures(host) };
}

describe('the pictures that wait', () => {
	it('are checked one by one; then the container stops and its time is counted', async () => {
		const { log, run } = world(['a', 'b']);
		assert.deepEqual(await run(), { checked: 2, lost: 0 });
		assert.deepEqual(log, [`reserve ${RUN_MAX_SECONDS}`, 'start', 'a none', 'b none', 'stop', 'settle 4']);
	});

	it('none waits: nothing is reserved or started', async () => {
		const { log, run } = world([]);
		await run();
		assert.deepEqual(log, []);
	});

	it('the limit is reached: nothing starts, and no picture is taken', async () => {
		const { log, run } = world(['a'], { reserve: async () => ({ granted: false, reason: 'limit' }) });
		assert.deepEqual(await run(), { checked: 0, lost: 0, note: 'limit' });
		assert.deepEqual(log, []);
	});

	it('waits until there is enough to do, or somebody waited an hour', async () => {
		for (const [count, waited, runs] of [[1, LONGEST_WAIT_MS - 1, false], [1, LONGEST_WAIT_MS, true], [ENOUGH - 1, 0, false], [ENOUGH, 0, true]] as const) {
			const { w, log, run } = world(Array.from({ length: count }, (_, i) => `p${i}`));
			w.oldest = w.time - waited;
			await run();
			assert.equal(log.includes('start'), runs, `${count} after ${waited}`);
		}
	});

	it('those that wait are all gone: no container starts', async () => {
		const { log, run } = world(['a'], { next: async () => null });
		await run();
		assert.ok(!log.includes('start') && log.includes('settle 0'));
	});

	it('a container that does not start takes no try from the picture, and the next runs wait longer and longer', async () => {
		const { w, log, run } = world(['a', 'b', 'c', 'd'], { start: async () => Promise.reject(new Error('away')) });
		const waits: number[] = [];
		for (let i = 0; i < 3; i++) {
			await assert.rejects(run(), /away/);
			assert.deepEqual(log.slice(-3), [`release ${'abc'[i]}`, 'stop', 'settle 0']);
			waits.push((w.rest!.until - w.time) / 60_000);
			const before = log.length;
			assert.equal((await run()).note, 'rests after failed runs');
			assert.equal(log.length, before, 'nothing is reserved');
			w.time = w.rest!.until;
		}
		assert.deepEqual(waits, [30, 60, 120]);
	});

	it('a run that checks a picture ends the waiting', async () => {
		const { w, run } = world(['a']);
		w.rest = { failed: 4, until: w.time };
		await run();
		assert.equal(w.rest, undefined);
	});

	it('the API is away: stopped and counted', async () => {
		const { log, run } = world(['a'], { next: async () => Promise.reject(new Error('away')) });
		await assert.rejects(run(), /away/);
		assert.deepEqual(log.slice(-2), ['stop', 'settle 0']);
	});

	it('not stopped for sure: the whole reservation stays', async () => {
		const { log, run } = world(['a'], { stop: async () => Promise.reject(new Error('no answer')) });
		await assert.rejects(run());
		assert.ok(!log.some((line) => line.startsWith('settle')));
	});

	it('a slow picture ruins no other: each that follows a lost one gets a new container', async () => {
		let n = 0;
		const { log, run } = world(['slow', 'b', 'c'], { check: async () => (n++ ? { result: 'none' } : Promise.reject(new Error('timeout'))) });
		assert.deepEqual(await run(), { checked: 2, lost: 1 });
		assert.deepEqual(log.slice(1, -2), ['start', 'start', 'b none', 'c none']);
	});

	it('three lost in a row end the run, and the next one waits', async () => {
		const left = ['a', 'b', 'c', 'd'];
		const { w, run } = world(left, { check: async () => Promise.reject(new Error('x')) });
		assert.deepEqual(await run(), { checked: 0, lost: 3 });
		assert.deepEqual([left, w.rest?.failed], [['d'], 1]);
	});

	it('begins no picture after its time, within what is reserved', async () => {
		const { w, run } = world(Array.from({ length: 100 }, (_, i) => `p${i}`), { check: async () => ((w.time += 60_000), { result: 'none' }) });
		assert.equal((await run()).checked, WORK_SECONDS / 60);
		// A restart begun at the end (60 + 180 seconds), and ten minutes until a container ends by itself
		assert.ok(WORK_SECONDS + 240 + 600 <= RUN_MAX_SECONDS);
	});
});

it('a container that is started again by a request has no internet and does the pictures; only the measurement names its own', () => {
	const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
	assert.match(source, /override enableInternet = false;/);
	assert.match(source, /this\.envVars = \{ WORK: 'pictures', BLUR_YOUNG_GIRLS:/);
	assert.deepEqual(source.match(/enableInternet: true.*/g), ["enableInternet: true, envVars: { WORK: 'measure' } }),"]);
	assert.match(source, /if \(this\.ctx\.container\?\.running\) await this\.destroy\(\);/);
});
