/** The check of videos: money first, one at a time, always an end, and the making of the blurred version is paid for before the check starts. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { beginVideo, LEAST_A_SECOND, MOST_A_SECOND, NoFile, START_SECONDS, tickVideo, type Next, type VideoAnswer, type VideosHost, type VideosState } from '../src/videos';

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
		wanted: async () => true,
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
		// A long one is not kept running for hours only to be told
		const long = world([video(1, 400)], { tell: async () => { throw new Error('away'); } });
		await beginVideo(long.host);
		long.w.answer = { state: 'women' };
		await long.pass(65);
		assert.ok(long.w.log.includes('settle video:j1 3660'), `${long.w.log}`);
	});

	it('a start that fails is no try of the video, and the next ones wait longer and longer', async () => {
		const { w, host } = world([video(1), video(1), video(1)], { start: async () => { throw new Error('no instance'); } });
		await beginVideo(host);
		assert.deepEqual(w.log.slice(2), ['stop', 'settle video:j1 0', 'release j1']);
		assert.equal(w.kept?.run, undefined);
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

	it('one without a file costs nothing and holds up nobody; one whose file can not be handed over is a failed try', async () => {
		const gone = world([video(1), video(2)], { wanted: async (job) => job !== 'j1' });
		await beginVideo(gone.host);
		assert.deepEqual(gone.w.log.filter((l) => !l.startsWith('next')), ['tell j1 failed 0', `reserve video:j2 ${reserved(60)}`, 'start j2']);
		const { w, host, pass } = world([video(1), video(2)], { start: async ({ jobId }) => { if (jobId === 'j1') throw new NoFile('broke off'); } });
		await beginVideo(host);
		assert.deepEqual(w.log.slice(2), ['stop', 'settle video:j1 0', 'tell j1 failed 0'], 'not released: it would be the next one again');
		w.time += 31 * 60_000;
		await beginVideo(host);
		w.answer = { state: 'none' };
		await pass();
		assert.ok(w.log.includes('tell j2 none 60'));
	});

	it('api-videos away before the start: the video waits on, and it is asked again in ten minutes', async () => {
		const { w, host } = world([video(1), video(1)], { wanted: async () => { throw new Error('away'); } });
		await beginVideo(host);
		assert.deepEqual(w.log, [`next ${max}`, 'release j1']);
		w.time += 9 * 60_000;
		await beginVideo(host);
		assert.equal(w.log.length, 2);
		w.time += 60_000;
		await beginVideo(host);
		assert.equal(w.log.length, 4);
	});

	it('files that can not be handed over, one after the other, do not make the rests longer', async () => {
		const { w, host } = world(Array.from({ length: 6 }, (_, i) => video(i)), { start: async () => { throw new NoFile('broke off'); } });
		for (let i = 0; i < 6; i++) {
			await beginVideo(host);
			assert.deepEqual(w.kept, { rest: { failed: 0, until: w.time + 30 * 60_000 } });
			w.time += 31 * 60_000;
		}
		assert.equal(w.log.filter((l) => l.startsWith('tell')).length, 6);
	});

	it('a video whose file can never be asked for is a failed try at the third time, when the next one can be asked for', async () => {
		const waiting = [video(1)];
		const { w, host } = world(waiting, { wanted: async (job) => { if (job === 'j1') throw new Error('500'); return true; }, release: async (job) => void (w.log.push(`release ${job}`), waiting.unshift(video(Number(job.slice(1))))) });
		waiting.push(video(2));
		for (let i = 0; i < 2; i++) {
			await beginVideo(host);
			assert.equal(w.log.at(-1), 'release j1');
			w.time += 10 * 60_000;
		}
		w.log.length = 0;
		await beginVideo(host);
		assert.deepEqual(w.log.filter((l) => !l.startsWith('next')), ['tell j1 failed 0', `reserve video:j2 ${reserved(60)}`, 'start j2']);
		assert.equal(w.kept?.unasked, undefined);
		// The next one has no file, and the one after it is begun
		const three = world([video(1), video(2), video(3)], { wanted: async (job) => { if (job === 'j1') throw new Error('500'); return job === 'j3'; } });
		three.w.kept = { unasked: { videoId: 'v1', times: 2 } };
		await beginVideo(three.host);
		assert.deepEqual(three.w.log.filter((l) => !l.startsWith('next')), ['tell j1 failed 0', 'tell j2 failed 0', `reserve video:j3 ${reserved(60)}`, 'start j3']);
	});

	it('api-videos away for hours uses up no try, also when only one video waits', async () => {
		for (const many of [1, 2, 3]) {
			const waiting = Array.from({ length: many }, (_, i) => video(i + 1));
			const { w, host } = world(waiting, { wanted: async () => { throw new Error('away'); }, release: async (job) => void (w.log.push(`release ${job}`), waiting.unshift(video(Number(job.slice(1))))) });
			for (let i = 0; i < 20; i++) {
				await beginVideo(host);
				w.time += 10 * 60_000;
			}
			assert.ok(!w.log.some((l) => /^(tell|reserve)/.test(l)) && waiting.length === many, `${many}: ${w.log}`);
		}
	});

	it('a video can be given back or told of only when api-videos answers: otherwise it rests, and no other is taken', async () => {
		const away = async () => { throw new Error('away'); };
		for (const over of [{ reserve: async () => ({ granted: false, reason: 'limit' }), release: away }, { wanted: async () => false, tell: away }, { start: async () => { throw new NoFile('x'); }, tell: away }] as Partial<VideosHost>[]) {
			const { w, host } = world([video(1), video(2)], over);
			await beginVideo(host);
			assert.ok(w.kept?.rest && w.kept.rest.until > w.time && !w.kept.run);
			await beginVideo(host);
			assert.equal(w.log.filter((l) => l.startsWith('next')).length, 1);
			assert.ok(over.release || w.log.includes('release j1'));
		}
	});

	it('a limit that could not be read makes it wait for ten minutes, not for hours', async () => {
		const { w, host } = world([video(1), video(2)], { reserve: async () => ({ granted: false, reason: 'unreadable' }) });
		await beginVideo(host);
		assert.equal(w.kept?.rest?.until, w.time + 10 * 60_000);
	});

	it('stops when the video is not wanted any more, which is asked every five minutes', async () => {
		let wanted = true;
		let asked = 0;
		const { w, host, pass } = world([video(1)], { wanted: async (_job, file) => (file || asked++, wanted) });
		await beginVideo(host);
		await pass(14);
		assert.deepEqual([asked, w.log.includes('stop')], [2, false]);
		wanted = false;
		await pass();
		assert.deepEqual(w.log.slice(3, 7), ['tell j1 dropped 900', 'unhold v1', 'stop', 'settle video:j1 900']);
		const away = world([video(1)], { wanted: async (_job, file) => { if (file) return true; throw new Error('away'); } });
		await beginVideo(away.host);
		await away.pass(20);
		assert.ok(!away.w.log.includes('stop'), 'no answer is no no');
	});

	it('one that a restart loses in the middle of the start had no try, but only twice in a row', async () => {
		for (const answer of [{ state: 'ready' }, null] as const) {
			let reset = true;
			const { w, host, pass } = world([video(1), video(1), video(1)], { start: () => (reset ? new Promise(() => undefined) : Promise.resolve()) });
			w.answer = answer;
			for (const ends of ['release j1', 'release j1', 'tell j1 failed 60']) {
				w.log.length = 0;
				// The object dies in it, and the next one finds what was stored
				void beginVideo(host);
				await new Promise((resolve) => setTimeout(resolve, 5));
				await pass();
				assert.ok(w.log.includes(ends) && w.log.includes('stop') && w.log.includes('settle video:j1 60'), `${w.log}`);
				w.time += 3 * 3600_000;
			}
			reset = false;
		}
		// Another video's losses are not its own
		const other = world([video(1)], { start: () => new Promise(() => undefined) });
		other.w.kept = { lost: { videoId: 'v2', times: 2 } };
		other.w.answer = null;
		void beginVideo(other.host);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await other.pass();
		assert.ok(other.w.log.includes('release j1'));
		// Later in the check it is a try: it was paid for
		const { w, host, pass } = world([video(1)]);
		await beginVideo(host);
		await pass();
		w.answer = { state: 'ready' };
		await pass();
		assert.ok(w.log.includes('tell j1 failed 120'));
	});

	it('a restart between two steps of the end pays once, keeps the money once, and tells nobody twice', async () => {
		const steps = ['hold', 'tell', 'stop', 'settle'] as const;
		for (const dies of steps) {
			let armed = true;
			const { w, host } = world([video(1)]);
			const real = host[dies] as (...args: unknown[]) => Promise<unknown>;
			// It was done, and the object died before it heard so
			(host as unknown as Record<string, unknown>)[dies] = async (...args: unknown[]) => { const done = await real(...args); if (armed) { armed = false; await new Promise(() => undefined); } return done; };
			await beginVideo(host);
			w.answer = { state: 'women' };
			w.time += 60_000;
			void tickVideo(host);
			await new Promise((resolve) => setTimeout(resolve, 5));
			w.time += 60_000;
			await tickVideo(host);
			const count = (what: string) => w.log.filter((l) => l.startsWith(what)).length;
			assert.deepEqual([count('settle'), count('unhold'), w.kept], [1, 0, {}], dies);
			assert.equal(count('tell'), dies === 'tell' ? 2 : 1, dies);
			assert.ok(dies === 'hold' ? count('hold') === 2 && count('tell') === 1 : count('hold') === 1, `${dies}: told again it may be used already`);
		}
	});

	it('an amount that could not be settled stays counted, and the next one begins all the same', async () => {
		const { w, host, pass } = world([video(1), video(2)], { settle: async () => { throw new Error('away'); } });
		await beginVideo(host);
		w.answer = { state: 'none' };
		await pass();
		assert.ok(w.log.includes('start j2'));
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
