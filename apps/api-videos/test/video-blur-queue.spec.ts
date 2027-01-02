/** The queue of checks: which video is next, what becomes of its answer, and that none is paid for without need or for ever. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, isWomenJobMessage, WOMEN_MARGIN_SECONDS, WOMEN_STOPPED, WOMEN_TOO_LONG, womenHold, womenMaxSeconds, writeFeatureSwitch } from '@al-ummah/shared-types';
import { readFileSync } from 'node:fs';
import { createBlurVideosInternalRouter } from '../src/endpoints/media/blurVideosInternal';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { CHECK_LOST_MS, CHECK_TRIES, checksOverview, FIRST, nextVideo, recheckVideos, releaseVideo, saveCheck, stillWanted, videoToCheck } from '../src/lib/media/video-blur-queue';
import { checkFirst, applyVersionReport, orderVersion, sweepVersions } from '../src/lib/media/video-blur-make';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2027-01-20T12:00:00Z');
const DAY = 24 * 3600 * 1000;
const MAX = 7000;
const id = (n: number) => `912859ed-e618-4d04-8438-87${String(n).padStart(10, '0')}`;
const rung = (name: string, width: number, height: number) => ({ name, width, height, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 });
const RESULT = { rungs: [rung('360p', 640, 360), rung('720p', 1280, 720), rung('1080p', 1920, 1080)], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' };
const WOMEN = { result: 'women' as const, places: { tracks: [{ at: [0], box: [[0, 0, 1, 1]], blur: [true] }] } };

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(on = true) {
	const env = {
		videos: new MemoryBucket(), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		queue: new MemoryQueue(), channels: new MemoryBucket(), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	const read = env.MEDIA_PRIVATE.get.bind(env.MEDIA_PRIVATE);
	env.MEDIA_PRIVATE.get = async (key: string) => { const o = await read(key); return o && { ...o, body: await o.text() }; };
	const turn = async (enabled: boolean, expectedVersion: number) => {
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled, expectedVersion, actorId: 'usr_admin1', currentStored: !enabled });
		forgetFeatureSwitches();
		forgetBlurWomen();
		await blurWomenOn(env);
	};
	if (on) await turn(true, 0);
	const add = async (n: number, { daysOld = 100, views = 0, seconds = 60, visible = 1, status = 'ready', record = {} as Record<string, unknown> } = {}) => {
		const rev = `aaaaaaaa${String(n).padStart(8, '0')}`;
		await env.videos.put(id(n), JSON.stringify({
			id: id(n), userId: 'u', channelId: 'c', title: `t${n}`, visibility: 'public', isPublic: true, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } },
			r2: { status: 'ready', jobId: `encode-${n}`, rev, access: 'pub', attempts: 1, queuedAt: 'x', readyAt: 'x', result: { ...RESULT, durationSeconds: seconds } }, ...record,
		}));
		await env.SEARCH_DB.prepare('INSERT INTO search_videos (id, visible, views, created_at, payload) VALUES (?, ?, ?, ?, ?)').bind(id(n), visible, views, NOW - daysOld * DAY, JSON.stringify({ id: id(n), title: `t${n}` })).run();
		await env.SEARCH_DB.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at, duration_seconds) VALUES (?, ?, ?, 'pub', 'x', 'x', ?)").bind(id(n), `encode-${n}`, status, seconds).run();
		return rev;
	};
	const change = async (n: number, how: (v: any) => void) => {
		const v = JSON.parse(env.videos.store.get(id(n)));
		how(v);
		await env.videos.put(id(n), JSON.stringify(v));
	};
	const get = (n: number) => JSON.parse(env.videos.store.get(id(n)));
	const row = (n: number) => env.SEARCH_DB.prepare('SELECT * FROM video_blur WHERE video_id = ?').bind(id(n)).first() as Promise<any>;
	const jobs = () => env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).filter(isWomenJobMessage);
	return { env, add, change, get, row, jobs, turn };
}

describe('the queue of checks', () => {
	it('a check that ran out of its time is asked for again once per encode; one that was only too long, and all together, as often as somebody asks', async () => {
		const s = await setup();
		await s.add(1);
		const again = () => recheckVideos(s.env, id(1), NOW);
		const runsOut = async () => saveCheck(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, { result: 'long' }, 900, NOW);
		await runsOut();
		assert.deepEqual([await again(), await again()], [1, 0]);
		await runsOut();
		assert.deepEqual([await again(), (await s.row(1)).state], [0, 'long']);
		// A failed check in between gives no other one
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed'").run();
		assert.equal(await again(), 1);
		await runsOut();
		assert.equal(await again(), 0);
		assert.equal(await recheckVideos(s.env, null, NOW), 1, 'who raised the limit has all of them looked at');
		await runsOut();
		// Another encode of the same file
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-1b'").run();
		await nextVideo(s.env, MAX, NOW);
		assert.deepEqual([await again(), await again()], [1, 0]);
		// The ask for one that was only too long is not the one that its check has later
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET again_job = NULL, error = NULL, state = 'long'").run();
		assert.equal(await again(), 1);
		await runsOut();
		assert.deepEqual([await again(), await again()], [1, 0]);
		await s.add(2, { seconds: MAX + 1 });
		for (let i = 0; i < 2; i++) {
			await s.env.SEARCH_DB.prepare('DELETE FROM video_blur WHERE video_id = ?').bind(id(1)).run();
			await nextVideo(s.env, MAX, NOW);
			while (await nextVideo(s.env, MAX, NOW));
			assert.deepEqual([(await s.row(2)).state, await recheckVideos(s.env, id(2), NOW)], ['long', 1], 'nothing is paid for its length');
		}
	});
	it('new videos first, the newest before, then the most watched; what the team waits for before all', async () => {
		const s = await setup();
		await s.add(1, { views: 5 });
		await s.add(2, { views: 500 });
		await s.add(3, { daysOld: 6 });
		await s.add(4, { daysOld: 1 });
		await s.add(5, { views: 1 });
		await s.add(6, { daysOld: 0, visible: 0 });
		await s.add(7, { daysOld: 0, status: 'transcoding' });
		await s.env.SEARCH_DB.prepare("INSERT INTO video_blur (video_id, source, state, rank, created_at, updated_at) VALUES (?, '0', 'waiting', 1, 0, 0)").bind(id(5)).run();
		assert.equal((await checksOverview(s.env, NOW)).waiting, 5);
		const order = [];
		for (let one; (one = await nextVideo(s.env, MAX, NOW)); ) order.push(one.videoId);
		assert.deepEqual(order, [5, 4, 3, 2, 1].map(id));
		assert.equal((await checksOverview(s.env, NOW)).checking, 5);
		await s.env.SEARCH_DB.prepare("INSERT INTO video_blur (video_id, source, state, rank, created_at, updated_at) VALUES (?, '0', 'waiting', 1, 0, 0)").bind(id(6)).run();
		assert.equal((await nextVideo(s.env, MAX, NOW))?.videoId, id(6), 'also one that is not public');
	});

	it('what is asked for first is found by an index, not by reading every video', async () => {
		const s = await setup();
		for (const [i, index] of ['idx_video_blur_rank', 'idx_search_videos_created'].entries()) {
			const { results } = await s.env.SEARCH_DB.prepare(`EXPLAIN QUERY PLAN ${FIRST[i]}`).bind(NOW, NOW - DAY).all();
			const plan = results.map((r: { detail: string }) => r.detail).join('; ');
			assert.match(plan, new RegExp(`^SEARCH \\w+ USING INDEX ${index}`), plan);
			assert.doesNotMatch(plan, /SCAN/);
		}
	});

	it('does nothing while the switch is off', async () => {
		const s = await setup(false);
		await s.add(1);
		assert.equal(await nextVideo(s.env, MAX, NOW), null);
		assert.equal(await s.row(1), null);
	});

	it('no woman: that is its answer, and it is not asked again, also after a new encode of the same file', async () => {
		const s = await setup();
		const rev = await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		assert.equal(one.makeSeconds, womenMaxSeconds(60) + WOMEN_MARGIN_SECONDS);
		assert.deepEqual(await saveCheck(s.env, one.jobId, { result: 'none' }, 33.2, NOW), { saved: true, making: false });
		assert.deepEqual([s.get(1).womenBlur, (await s.row(1)).used_seconds], [{ of: rev, result: 'none' }, 34]);
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-again'").run();
		assert.equal(await nextVideo(s.env, MAX, NOW + 100 * DAY), null);
		assert.equal((await checksOverview(s.env, NOW)).waiting, 0);
		// Another file is another video
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-other'").run();
		await s.change(1, (v) => { v.uploadRound = 1; });
		assert.equal((await nextVideo(s.env, MAX, NOW))?.videoId, id(1));
		assert.equal((await s.row(1)).checked_at, null);
	});

	it('women: the answer is on the record at once, and the version is ordered; until then it plays as it is', async () => {
		const s = await setup();
		const rev = await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: true, making: true });
		assert.deepEqual([s.get(1).womenBlur, s.jobs().length, (await s.row(1)).state], [{ of: rev, result: 'women' }, 1, 'making']);
		assert.deepEqual(JSON.parse(s.env.MEDIA_PRIVATE.store.get((await s.row(1)).places)), WOMEN.places);
		const seen = await checksOverview(s.env, NOW);
		assert.deepEqual([seen.checked, seen.making, seen.blurred], [1, 1, 0]);
		// Told twice, as the reply was lost: nothing more is ordered, and the money for it is still needed
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: false, making: true });
		assert.equal(s.jobs().length, 1);
	});

	it('an answer whose places could not be stored is taken when it is told again; an order that could not be sent is kept', async () => {
		const s = await setup();
		await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		const [put, send] = [s.env.MEDIA_PRIVATE.put, s.env.TRANSCODE_QUEUE.send];
		const away = async () => { throw new Error('away'); };
		s.env.MEDIA_PRIVATE.put = away;
		await assert.rejects(saveCheck(s.env, one.jobId, WOMEN, 60, NOW));
		assert.equal((await s.row(1)).state, 'checking');
		s.env.MEDIA_PRIVATE.put = put;
		s.env.TRANSCODE_QUEUE.send = away;
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: true, making: true });
		const row = await s.row(1);
		assert.deepEqual([row.state, row.used_seconds, row.checked_at, row.next_at], ['making', 60, NOW, NOW]);
		s.env.TRANSCODE_QUEUE.send = send;
		assert.equal((await sweepVersions(s.env, NOW)).sent, 1);
		assert.equal(s.jobs().length, 1);
		// With another file the places of this one are worth nothing
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed'").run();
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-other'").run();
		await s.change(1, (v) => { v.uploadRound = 1; });
		assert.ok(await nextVideo(s.env, MAX, NOW));
		assert.deepEqual([(await s.row(1)).places, (await s.row(1)).rev, s.env.MEDIA_PRIVATE.store.has(row.places)], [null, null, false]);
	});

	it('a version that was given up is listed with its reason, and is made again without another check', async () => {
		const s = await setup();
		for (const [n, error] of [[1, WOMEN_STOPPED], [2, WOMEN_TOO_LONG], [3, 'ffmpeg exited with 1']] as const) {
			await s.add(n);
			await saveCheck(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, WOMEN, 60, NOW);
			await applyVersionReport(s.env, { videoId: id(n), jobId: s.jobs().at(-1)!.jobId, type: 'failed', error, final: true }, NOW);
		}
		assert.deepEqual((await checksOverview(s.env, NOW)).failures.map((f) => [f.videoId, f.error, f.women]), [[id(1), WOMEN_STOPPED, true], [id(2), WOMEN_TOO_LONG, true], [id(3), 'ffmpeg exited with 1', true]]);
		assert.equal(await recheckVideos(s.env, null, NOW), 2, 'the one that took too long would end the same');
		assert.deepEqual([(await s.row(1)).state, (await s.row(2)).state, (await s.row(3)).state, s.jobs().length], ['making', 'failed', 'making', 5]);
		assert.equal(await recheckVideos(s.env, id(2), NOW), 1, 'but somebody may ask for it');
		assert.equal(await nextVideo(s.env, MAX, NOW), null);
	});

	it('a person said that nobody is to be blurred: no version is made', async () => {
		const s = await setup();
		const rev = await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		await s.env.SEARCH_DB.prepare("INSERT INTO blur_cases (id, kind, subject, of_rev, source, status, decision, decisions, target_json, apply, version, created_at, updated_at) VALUES ('c1', 'video', ?, ?, '0', 'decided', 'show', 1, ?, 'done', 2, 0, 0)").bind(id(1), rev, JSON.stringify({ video: 'none' })).run();
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: true, making: false });
		assert.deepEqual([s.get(1).womenBlur.result, s.jobs().length], ['none', 0]);
	});

	it('a check that fails or gets lost is paid for twice at most', async () => {
		const s = await setup();
		await s.add(1);
		let now = NOW;
		for (let i = 1; i <= CHECK_TRIES; i++) {
			const one = (await nextVideo(s.env, MAX, now))!;
			assert.equal(await nextVideo(s.env, MAX, now + CHECK_LOST_MS - 1), null);
			await saveCheck(s.env, one.jobId, { result: 'failed', reason: 'x' }, 10, now);
			assert.equal(s.get(1).womenBlur, undefined);
			assert.equal((await s.row(1)).next_at, now + DAY);
			now += DAY;
		}
		assert.deepEqual([await nextVideo(s.env, MAX, now + 100 * DAY), (await s.row(1)).state, (await s.row(1)).used_seconds], [null, 'failed', 20]);
		assert.deepEqual((await checksOverview(s.env, now)).failures, [{ videoId: id(1), title: 't1', error: 'x', women: false }]);
		assert.equal(await recheckVideos(s.env, null, now), 1);
		for (let i = 1; i <= CHECK_TRIES; i++) assert.ok(await nextVideo(s.env, MAX, (now += CHECK_LOST_MS)));
		assert.equal(await nextVideo(s.env, MAX, now + CHECK_LOST_MS), null);
		assert.equal((await s.row(1)).state, 'failed');
	});

	it('one that was given out but not looked at had no try', async () => {
		const s = await setup();
		await s.add(1);
		for (let i = 0; i < 5; i++) assert.equal(await releaseVideo(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, NOW), true);
		assert.equal((await s.row(1)).tries, 0);
	});

	it('one that is too long is not checked but listed, and does not hold up the others', async () => {
		const s = await setup();
		await s.add(1, { views: 10, seconds: MAX + 1 });
		await s.add(2);
		await s.add(3);
		assert.equal((await nextVideo(s.env, MAX, NOW))?.videoId, id(2));
		// Or it turns out to be: a crowd takes ten times as long as one speaker
		await saveCheck(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, { result: 'long' }, 900, NOW);
		const { long, longCount } = await checksOverview(s.env, NOW);
		assert.deepEqual([long.map((l) => [l.videoId, l.title, l.seconds]), longCount], [[[id(1), 't1', MAX + 1], [id(3), 't3', 60]], 2]);
		assert.equal(await nextVideo(s.env, MAX, NOW), null);
		assert.equal(await recheckVideos(s.env, id(1), NOW), 1);
		assert.equal((await nextVideo(s.env, 2 * MAX, NOW))?.videoId, id(1));
	});

	it('one in the trash is left alone, one that changed meanwhile begins again', async () => {
		const s = await setup();
		await s.add(1, { views: 9, record: { isDeleted: true } });
		await s.add(2);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		assert.equal(one.videoId, id(2));
		await s.change(2, (v) => { v.uploadRound = 1; });
		assert.equal(await videoToCheck(s.env, one.jobId), null);
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: false, making: false });
		assert.deepEqual([s.get(2).womenBlur, s.jobs().length], [undefined, 0]);
		assert.equal((await nextVideo(s.env, MAX, NOW))?.videoId, id(2), 'at once');
		assert.equal((await s.row(2)).tries, 1, 'it is another file');
	});

	it('what is found while the switch was turned off is not kept', async () => {
		const s = await setup();
		await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		await s.turn(false, 1);
		assert.equal(await videoToCheck(s.env, one.jobId), null);
		assert.deepEqual(await saveCheck(s.env, one.jobId, WOMEN, 60, NOW), { saved: false, making: false });
		assert.equal(s.get(1).womenBlur, undefined);
	});

	it('says while a check runs whether it is still wanted', async () => {
		const changes: Record<string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>> = {
			deleted: (s) => s.change(1, (v) => { v.isDeleted = true; }),
			gone: (s) => s.env.videos.delete(id(1)),
			replaced: (s) => s.change(1, (v) => { v.uploadRound = 1; }),
			'taken down': (s) => s.env.SEARCH_DB.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', 'video', ?, 'running', 'admin', 'x', 'x')").bind(id(1)).run(),
			'the switch': (s) => s.turn(false, 1),
			'another check': (s) => s.env.SEARCH_DB.prepare("UPDATE video_blur SET job_id = 'other'").run(),
		};
		for (const [what, change] of Object.entries(changes)) {
			const s = await setup();
			const rev = await s.add(1);
			const { jobId } = (await nextVideo(s.env, MAX, NOW))!;
			assert.deepEqual([await stillWanted(s.env, jobId, false), await stillWanted(s.env, jobId, true)], [true, false], 'its file is not there');
			const get = s.env.MEDIA.get.bind(s.env.MEDIA);
			s.env.MEDIA.get = async (key: string) => { const o = await get(key); return o && { ...o, size: 1, body: new Response('x').body }; };
			await s.env.MEDIA.put(`pub/${id(1)}/${rev}/720p/stream.mp4`, 'x');
			assert.equal(await stillWanted(s.env, jobId, true), true);
			await change(s);
			assert.deepEqual([await stillWanted(s.env, jobId, false), await videoToCheck(s.env, jobId)], [false, null], what);
		}
	});

	it('a check that was not wanted any more was a try, and is made again in a day', async () => {
		const s = await setup();
		await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		assert.deepEqual(await saveCheck(s.env, one.jobId, { result: 'dropped' }, 300, NOW), { saved: false, making: false });
		assert.deepEqual([(await s.row(1)).tries, (await s.row(1)).next_at, (await s.row(1)).used_seconds, s.get(1).womenBlur], [1, NOW + DAY, 300, undefined]);
	});

	it('of two that ask at once each gets another video, and an order only takes the place of its own check', async () => {
		const s = await setup();
		await s.add(1, { views: 2 });
		await s.add(2, { views: 1 });
		// Both read the list before either claims
		const both = await Promise.all([nextVideo(s.env, MAX, NOW), nextVideo(s.env, MAX, NOW)]);
		assert.deepEqual(both.map((one) => one?.videoId).sort(), [id(1), id(2)]);
		const one = both.find((b) => b?.videoId === id(1))!;
		// Meanwhile the row was given to another check
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET job_id = 'other' WHERE video_id = ?").bind(id(1)).run();
		assert.equal(await orderVersion(s.env, id(1), WOMEN.places, NOW, { check: { jobId: one.jobId, usedSeconds: 1 } }), false);
		assert.deepEqual([(await s.row(1)).state, (await s.row(1)).job_id, s.jobs().length, [...s.env.MEDIA_PRIVATE.store.keys()]], ['checking', 'other', 0, []]);
	});

	it('what the team waits for keeps its order when one is given back', async () => {
		const s = await setup();
		for (const n of [1, 2]) {
			await s.add(n);
			await s.env.SEARCH_DB.prepare("INSERT INTO video_blur (video_id, source, state, rank, created_at, updated_at) VALUES (?, '0', 'waiting', 1, ?, 0)").bind(id(n), n).run();
		}
		for (let i = 1; i < 4; i++) {
			const one = (await nextVideo(s.env, MAX, NOW + i))!;
			assert.equal(one.videoId, id(1));
			await releaseVideo(s.env, one.jobId, NOW + i);
		}
	});

	it('another file forgets what was decided about the one before; what was checked is not checked again by asking', async () => {
		const s = await setup();
		await s.add(1);
		await saveCheck(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, { result: 'none' }, 1, NOW);
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed'").run();
		assert.equal(await recheckVideos(s.env, id(1), NOW), 0);
		assert.equal((await s.row(1)).state, 'failed');
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET decided_json = '{}'").run();
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-other'").run();
		await s.change(1, (v) => { v.uploadRound = 1; });
		assert.ok(await nextVideo(s.env, MAX, NOW));
		assert.equal((await s.row(1)).decided_json, null);
	});

	it('whoever waits for one that is given up, or has come again with another file, is not in the way of others', async () => {
		const s = await setup();
		await s.add(1, { seconds: 90_000 });
		await checkFirst(s.env, id(1), NOW);
		assert.equal(await nextVideo(s.env, MAX, NOW), null);
		assert.deepEqual([(await s.row(1)).state, (await s.row(1)).rank], ['long', 0]);
		// As an older row still has it
		for (const state of ['failed', 'long']) {
			await s.env.SEARCH_DB.prepare('UPDATE video_blur SET state = ?, rank = 1, tries = 2').bind(state).run();
			await checkFirst(s.env, id(1), NOW);
			assert.deepEqual([(await s.row(1)).state, (await s.row(1)).tries], ['waiting', 0], state);
		}
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', rank = 1, tries = 2, next_at = 0").run();
		assert.equal(await nextVideo(s.env, 1e6, NOW), null);
		assert.deepEqual([(await s.row(1)).state, (await s.row(1)).rank], ['failed', 0]);
	});

	it('after a new file the team can have it checked first, also when the one before was done or waits for its version', async () => {
		for (const answer of [{ result: 'none' } as const, WOMEN]) {
			const s = await setup();
			await s.add(1);
			await saveCheck(s.env, (await nextVideo(s.env, MAX, NOW))!.jobId, answer, 1, NOW);
			await s.add(2, { daysOld: 0 });
			await s.change(1, (v) => { v.uploadRound = 1; delete v.womenBlur; });
			await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-other' WHERE video_id = ?").bind(id(1)).run();
			await checkFirst(s.env, id(1), NOW);
			const next = await nextVideo(s.env, MAX, NOW);
			assert.equal(next?.videoId, id(1));
			const row = await s.row(1);
			assert.deepEqual([row.source, row.tries, row.places, row.made_print, row.print], ['1', 1, null, null, null]);
		}
	});

	it('counts the hours of this month', async () => {
		const s = await setup();
		for (const [n, at] of [[1, Date.parse('2026-12-31T23:00:00Z')], [2, NOW], [3, NOW]] as const) {
			await s.add(n, { seconds: 1800 });
			await saveCheck(s.env, (await nextVideo(s.env, MAX, at))!.jobId, { result: 'none' }, 1, at);
		}
		const seen = await checksOverview(s.env, NOW);
		assert.deepEqual([seen.checked, seen.hoursThisMonth], [3, 1]);
	});

	it('gives the picture file of the smallest size that is enough; an older encode as one file of its parts', async () => {
		const s = await setup();
		const rev = await s.add(1);
		const one = (await nextVideo(s.env, MAX, NOW))!;
		const folder = `pub/${id(1)}/${rev}`;
		const text = async () => { const f = await videoToCheck(s.env, one.jobId); return f && new Response(f.body).text(); };
		const get = s.env.MEDIA.get.bind(s.env.MEDIA);
		s.env.MEDIA.get = async (key: string) => { const o = await get(key); return o && { ...o, size: 3, body: await o.text(), arrayBuffer: async () => new TextEncoder().encode(await o.text()).buffer }; };
		assert.equal(await text(), null);
		for (const [key, body] of [['720p/seg_00002.m4s', 'C'], ['720p/init_0.mp4', 'A'], ['720p/seg_00001.m4s', 'B'], ['720p/index.m3u8', 'x']]) await s.env.MEDIA.put(`${folder}/${key}`, body);
		assert.equal(await text(), 'ABC');
		for (const size of ['360p', '720p', '1080p']) await s.env.MEDIA.put(`${folder}/${size}/stream.mp4`, size);
		assert.equal(await text(), '720p');
		// One that is not public lies in the other bucket
		await s.change(1, (v) => { v.r2.access = 'priv'; });
		assert.equal(await text(), null);
		await s.env.MEDIA_PRIVATE.put(`priv/${id(1)}/${rev}/720p/stream.mp4`, 'private');
		s.env.MEDIA_PRIVATE.get = async (key: string) => { const body = s.env.MEDIA_PRIVATE.store.get(key); return body && { size: 7, body }; };
		assert.equal(await text(), 'private');
	});

	it('the addresses take nothing else', async () => {
		const s = await setup();
		await s.add(1);
		const app = createBlurVideosInternalRouter();
		const ask = (method: string, path: string, body?: unknown) => app.request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, s.env);
		assert.equal((await ask('POST', '/next')).status, 400);
		const { result } = (await (await ask('POST', `/next?max=${MAX}`)).json()) as any;
		assert.equal((await ask('POST', `/next?max=${MAX}`)).status, 204);
		for (const body of ['', '{}', { tracks: [] }, { tracks: [{ at: [0], box: [[0, 0, 1]], blur: [true] }] }, { tracks: [{ at: [0, 1], box: [[0, 0, 1, 1]], blur: [true] }] }, { tracks: [{ at: ['0'], box: [[0, 0, 1, 1]], blur: [true] }] }]) {
			assert.equal((await ask('POST', `/${result.jobId}/result?result=women&used=1`, body)).status, 400, JSON.stringify(body));
		}
		assert.equal((await ask('POST', '/x/result?result=none&used=1')).status, 400);
		assert.equal((await ask('GET', `/${result.jobId}/file`)).status, 410);
		assert.deepEqual(((await (await ask('POST', `/${result.jobId}/result?result=women&used=1`, WOMEN.places)).json()) as any).result, { saved: true, making: true });
		assert.equal(((await (await ask('GET', '/')).json()) as any).result.making, 1);
	});

	it('the check Worker keeps the money under the name by which the maker finds it', () => {
		const worker = readFileSync('../blur-check/src/index.ts', 'utf8');
		assert.equal(`${/const HOLD = '([^']+)'/.exec(worker)?.[1]}v`, womenHold('v'));
	});
});
