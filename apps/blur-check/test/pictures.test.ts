/** The run over waiting pictures: nothing starts without need or without a reservation, and the container always stops. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkPictures, RUN_MAX_SECONDS, WORK_SECONDS, type PicturesHost } from '../src/pictures';

function world(waiting: string[], over: Partial<PicturesHost> = {}) {
	const log: string[] = [];
	const w = { log, time: 1_000_000 };
	const host: PicturesHost = {
		waiting: async () => waiting.length,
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

	it('a container that does not start, or an API that is away, is stopped and counted', async () => {
		const away = async () => Promise.reject(new Error('away'));
		for (const over of [{ start: away }, { next: away }]) {
			const { log, run } = world(['a'], over);
			await assert.rejects(run(), /away/);
			assert.deepEqual(log.slice(-2), ['stop', 'settle 0']);
		}
	});

	it('not stopped for sure: the whole reservation stays', async () => {
		const { log, run } = world(['a'], { stop: async () => Promise.reject(new Error('no answer')) });
		await assert.rejects(run());
		assert.ok(!log.some((line) => line.startsWith('settle')));
	});

	it('one bad picture is passed over; three in a row end the run', async () => {
		let n = 0;
		const one = world(['a', 'b'], { check: async () => (n++ ? { result: 'none' } : Promise.reject(new Error('x'))) });
		assert.deepEqual(await one.run(), { checked: 1, lost: 1 });
		const left = ['a', 'b', 'c', 'd'];
		assert.deepEqual(await world(left, { check: async () => Promise.reject(new Error('x')) }).run(), { checked: 0, lost: 3 });
		assert.deepEqual(left, ['d']);
	});

	it('begins no picture after its time, within what is reserved', async () => {
		const { w, run } = world(Array.from({ length: 100 }, (_, i) => `p${i}`), { check: async () => ((w.time += 60_000), { result: 'none' }) });
		assert.equal((await run()).checked, WORK_SECONDS / 60);
		assert.ok(WORK_SECONDS + 180 + 120 + 360 <= RUN_MAX_SECONDS);
	});
});
