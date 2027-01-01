/** The measurement on our servers: once per id, never without a reservation, never without an end. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { begin, MEASURE_MAX_SECONDS, MEASURE_TRIES, tick, type ContainerAnswer, type Host, type Measurement } from '../src/measure';

function world(over: Partial<Host> = {}) {
	const w = { kept: undefined as Measurement | undefined, log: [] as string[], answer: { state: 'running' } as ContainerAnswer, time: 1_000_000 };
	const host: Host = {
		load: async () => structuredClone(w.kept),
		save: async (m) => void (w.kept = structuredClone(m)),
		reserve: async (id, s) => (w.log.push(`reserve ${id} ${s}`), { granted: true }),
		settle: async (id, s) => void w.log.push(`settle ${id} ${s}`),
		start: async () => void w.log.push(w.kept?.running ? 'start' : 'start before it was kept'),
		ask: async () => w.answer,
		stop: async () => void w.log.push('stop'),
		again: async () => void w.log.push('again'),
		now: () => w.time,
		...over,
	};
	const pass = async (seconds: number) => { w.time += seconds * 1000; await tick(host); };
	return { w, host, pass };
}

describe('the measurement', () => {
	it('reserves, starts, asks each minute, stops and settles what it used; then never again for this id', async () => {
		const { w, host, pass } = world();
		await begin(host, 'a');
		await begin(host, 'a');
		await pass(60);
		w.answer = { state: 'done', result: { ok: 1 } };
		await pass(60);
		assert.deepEqual(w.log, [`reserve measure:a:1 ${MEASURE_MAX_SECONDS}`, 'again', 'start', 'again', 'stop', 'settle measure:a:1 120']);
		assert.deepEqual([w.kept?.result, w.kept?.seconds, w.kept?.running], [{ ok: 1 }, 120, undefined]);
		await begin(host, 'a');
		await pass(60);
		assert.equal(w.log.length, 6);
		await begin(host, 'b');
		assert.equal(w.kept?.id, 'b');
	});

	it('starts nothing without an id or a reservation, and a refusal uses no try', async () => {
		const { w, host } = world({ reserve: async () => ({ granted: false, reason: 'limit' }) });
		await begin(host, '');
		await begin(host, undefined);
		assert.equal(await host.load(), undefined);
		await begin(host, 'a');
		const kept = await host.load();
		assert.deepEqual([w.log, kept?.tries, kept?.note], [[], 0, 'not started: limit']);
	});

	it('is stopped at the reserved time, when it is silent, and when it fails; two tries at most', async () => {
		for (const [answer, minutes, note] of [[{ state: 'running' }, 180, /too long/], [null, 5, /no answer/], [{ state: 'failed', error: 'x' }, 1, /failed: x/]] as [ContainerAnswer, number, RegExp][]) {
			const { w, host, pass } = world();
			w.answer = answer;
			for (let i = 1; i <= MEASURE_TRIES + 2; i++) {
				await begin(host, 'a');
				for (let m = 0; m < minutes; m++) await pass(60);
				assert.equal(w.kept?.running, undefined);
				assert.match(w.kept!.note!, note);
			}
			assert.equal(w.log.filter((l) => l === 'start').length, MEASURE_TRIES);
			assert.equal(w.log.filter((l) => l === 'stop').length, MEASURE_TRIES);
			assert.ok(w.kept!.seconds <= MEASURE_TRIES * MEASURE_MAX_SECONDS);
		}
	});

	it('a start that fails is stopped and settled; a stop that fails is tried again and stays counted', async () => {
		const failed = world({ start: async () => { throw new Error('no instance'); } });
		await begin(failed.host, 'a');
		assert.deepEqual(failed.w.log.slice(-2), ['stop', 'settle measure:a:1 0']);
		assert.match(failed.w.kept!.note!, /no instance/);
		let broken = true;
		const stuck = world({ stop: async () => { if (broken) throw new Error('away'); } });
		await begin(stuck.host, 'a');
		stuck.w.answer = { state: 'done', result: 1 };
		await stuck.pass(60);
		assert.ok(stuck.w.kept?.running);
		assert.equal(stuck.w.log.at(-1), 'again');
		broken = false;
		await stuck.pass(60);
		assert.deepEqual([stuck.w.kept?.running, stuck.w.log.at(-1)], [undefined, 'settle measure:a:1 120']);
	});
});
