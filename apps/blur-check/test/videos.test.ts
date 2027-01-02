/** The check of videos: money first, one at a time, always an end, and the making of the blurred version is paid for before the check starts. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { beginVideo, LEAST_A_SECOND, MOST_A_SECOND, START_SECONDS, tickVideo, type Next, type VideoAnswer, type VideosHost, type VideosState } from '../src/videos';

const LONGEST = 20_000;
const video = (n: number, seconds = 60): Next => ({ videoId: `v${n}`, jobId: `j${n}`, seconds, makeSeconds: 420 });
const reserved = (seconds: number) => Math.min(LONGEST, START_SECONDS + seconds * MOST_A_SECOND) + 120 + 420;

function world(waiting: Next[], over: Partial<VideosHost> = {}) {
	const w = { kept: undefined as VideosState | undefined, log: [] as string[], answer: { state: 'running' } as VideoAnswer, time: 1e12, making: true, due: [] as number[] };
	const say = (text: string) => void w.log.push(text);
	const host: VideosHost = {
		load: async () => structuredClone(w.kept),
		save: async (s) => void (w.kept = structuredClone(s)),
		longest: async () => LONGEST,
		next: async (max) => (say(`next ${max}`), waiting.shift() ?? null),
		release: async (job) => say(`release ${job}`),
		tell: async (job, r, used) => (say(`tell ${job} ${r.result} ${used}`), { making: w.making && r.result === 'women' }),
		reserve: async (id, s) => (say(`reserve ${id} ${s}`), { granted: true }),
		settle: async (id, s) => say(`settle ${id} ${s}`),
		hold: async (id, s) => say(`hold ${id} ${s}`),
		unhold: async (id) => say(`unhold ${id}`),
		start: async ({ jobId }) => say(w.kept?.run ? `start ${jobId}` : 'start before it was kept'),
		ask: async () => w.answer,
		places: async () => new ArrayBuffer(2),
		stop: async () => say('stop'),
		again: async (s) => void w.due.push(w.time + s * 1000),
		now: () => w.time,
		log: () => undefined,
		...over,
	};
	/** A minute, and the look that was planned for it */
	const pass = async (minutes = 1) => { for (let i = 0; i < minutes; i++) { w.time += 60_000; await tickVideo(host); } };
	return { w, host, pass };
}
const max = Math.floor((LONGEST - START_SECONDS) / LEAST_A_SECOND);

describe('the check of a video', () => {
	it('reserves it together with its blurred version, and keeps that part when women were found; then the next begins', async () => {
		const { w, host, pass } = world([video(1), video(2)]);
		await beginVideo(host);
		await beginVideo(host);
		await pass();
		w.answer = { state: 'women' };
		await pass();
		assert.deepEqual(w.log, [`next ${max}`, `reserve video:j1 ${reserved(60)}`, 'start j1', 'hold v1 420', 'tell j1 women 120', 'stop', 'settle video:j1 120', `next ${max}`, `reserve video:j2 ${reserved(60)}`, 'start j2']);
		w.log.length = 0;
		w.answer = { state: 'none' };
		await pass();
		assert.deepEqual(w.log, ['tell j2 none 60', 'unhold v2', 'stop', 'settle video:j2 60', `next ${max}`]);
		assert.deepEqual(w.kept, {});
	});

	it('gives the money back when no version is made of it', async () => {
		const { w, host, pass } = world([video(1)]);
		w.making = false;
		await beginVideo(host);
		w.answer = { state: 'women' };
		await pass();
		assert.deepEqual(w.log.slice(3, 6), ['hold v1 420', 'tell j1 women 60', 'unhold v1']);
	});

	it('never reserves more than one video may cost, and asks for none that can not fit', async () => {
		const { w, host } = world([video(1, max)]);
		await beginVideo(host);
		assert.deepEqual(w.log.slice(0, 2), [`next ${max}`, `reserve video:j1 ${LONGEST + 120 + 420}`]);
		for (const longest of [0, START_SECONDS]) {
			const none = world([video(1)], { longest: async () => longest });
			await beginVideo(none.host);
			assert.deepEqual(none.w.log, []);
		}
	});

	it('without money nothing starts, the video waits on, and it is not asked again at once', async () => {
		const { w, host } = world([video(1), video(2)], { reserve: async () => ({ granted: false, reason: 'limit' }) });
		await beginVideo(host);
		w.time += 5 * 3600 * 1000;
		await beginVideo(host);
		assert.deepEqual(w.log, [`next ${max}`, 'release j1']);
		w.time += 2 * 3600 * 1000;
		await beginVideo(host);
		assert.equal(w.log.length, 4);
	});

	it('is stopped when its time is over, and after five minutes without an answer', async () => {
		for (const [answer, minutes, told] of [[{ state: 'running' }, Math.ceil((START_SECONDS + 60 * MOST_A_SECOND) / 60), 'long'], [null, 5, 'failed']] as const) {
			const { w, host, pass } = world([video(1)]);
			await beginVideo(host);
			w.answer = answer;
			await pass(minutes - 1);
			assert.ok(!w.log.includes('stop'));
			await pass();
			assert.deepEqual(w.log.slice(3, 7), [`tell j1 ${told} ${minutes * 60}`, 'unhold v1', 'stop', `settle video:j1 ${minutes * 60}`]);
		}
	});

	it('tells the answer again while nobody takes it, and never runs past its time for that', async () => {
		let away = 3;
		const { w, host, pass } = world([video(1)], { tell: async () => { if (away-- > 0) throw new Error('away'); return { making: true }; } });
		await beginVideo(host);
		w.answer = { state: 'women' };
		await pass(3);
		assert.ok(!w.log.includes('stop') && w.kept?.run?.tells === 3);
		await pass();
		assert.ok(w.log.includes('stop') && !w.log.includes('unhold v1'));
		const never = world([video(1)], { tell: async () => { throw new Error('away'); } });
		await beginVideo(never.host);
		never.w.answer = { state: 'women' };
		await never.pass(70);
		assert.ok(never.w.log.includes(`settle video:j1 ${START_SECONDS + 60 * MOST_A_SECOND}`), 'when its time is over');
		assert.deepEqual([never.w.kept, never.w.log.filter((l) => l === 'stop').length, never.w.log.includes('unhold v1')], [{}, 1, true]);
	});

	it('a start that fails is no try of the video, and the next ones wait longer and longer', async () => {
		const { w, host } = world([video(1), video(1), video(1)], { start: async () => { throw new Error('no instance'); } });
		await beginVideo(host);
		assert.deepEqual(w.log.slice(2), ['stop', 'settle video:j1 0', 'release j1']);
		assert.equal(w.kept?.rest?.until, w.time + 30 * 60_000);
		w.time += 31 * 60_000;
		await beginVideo(host);
		assert.equal(w.kept?.rest?.until, w.time + 60 * 60_000);
	});

	it('a container that can not be stopped stays counted, and is stopped later', async () => {
		let stuck = true;
		const { w, host, pass } = world([video(1)], { stop: async () => { if (stuck) throw new Error('away'); } });
		await beginVideo(host);
		w.answer = { state: 'women' };
		await pass();
		assert.ok(w.kept?.run && !w.log.some((l) => l.startsWith('settle')));
		stuck = false;
		await pass();
		assert.deepEqual([w.kept, w.log.filter((l) => l.startsWith('settle'))], [{}, ['settle video:j1 120']]);
		assert.equal(w.log.filter((l) => /^(tell|unhold)/.test(l)).join(), 'tell j1 women 60', 'told once, and the money for its version stays kept');
	});

	it('an old look does nothing, and a run whose look was lost is found by the cron', async () => {
		const { w, host } = world([video(1)]);
		await beginVideo(host);
		w.time += 30_000;
		await tickVideo(host);
		assert.equal(w.due.length, 1);
		w.time += 3600_000;
		await beginVideo(host);
		assert.equal(w.due.length, 2);
	});
});
