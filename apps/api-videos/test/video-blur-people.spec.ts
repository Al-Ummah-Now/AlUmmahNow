/** What the team decides about the women in a video: who is blurred then, when a version is made for it, and that it lasts. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, forgetFeatureSwitches, isWomenJobMessage, writeFeatureSwitch, type WomenPlaces } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { caseFor, CorrectionError, decideCorrection, MOMENT_MARGIN_MS, readCorrection, requestCorrection, saveVideoCheck, undoDecision, type Decision } from '../src/lib/media/blur-corrections';
import { applyVersionReport, checkFirst, forgetVideoBlur, orderVersion, versionWork } from '../src/lib/media/video-blur-make';
import { blursAnybody, decidedPlaces, MARKED_MS, NOTHING, peopleOf } from '../src/lib/media/video-blur-people';
import { nextVideo, recheckVideos, saveCheck } from '../src/lib/media/video-blur-queue';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2027-01-20T12:00:00Z');
const ID = '912859ed-e618-4d04-8438-874a74a251dd';
type Box = [number, number, number, number];
const LEFT: Box = [0.1, 0.1, 0.3, 0.9];
const RIGHT: Box = [0.6, 0.1, 0.8, 0.9];
const at = [0, 10_000, 20_000];
const track = (box: Box, blur: boolean) => ({ at, box: [box, box, box], blur: [blur, blur, blur] });
/** 1: a woman on the left. 2: a man on the right */
const PLACES: WomenPlaces = { tracks: [track(LEFT, true), track(RIGHT, false)] };

describe('a decision on top of what the check found', () => {
	const blurred = (p: WomenPlaces) => p.tracks.map((t) => t.blur.every(Boolean));
	it('shows or blurs the one who is at that place then', () => {
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [{ atMs: 10_100, box: [0.12, 0.1, 0.32, 0.9], show: true }] })), [false, false]);
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, missed: [{ atMs: 9900, box: RIGHT }] })), [true, true], 'somebody it took for a man');
		assert.deepEqual(blurred(PLACES), [true, false], 'what was found is not changed');
	});
	it('blurs a place for some seconds where the check followed nobody; nobody to show there changes nothing', () => {
		const middle: Box = [0.4, 0, 0.5, 1];
		assert.deepEqual(decidedPlaces(PLACES, { ...NOTHING, missed: [{ atMs: 2000, box: middle }] }).tracks[2], { at: [0, 2000 + MARKED_MS], box: [middle, middle], blur: [true, true] });
		// Somebody close beside her is not her
		const beside: Box = [0.24, 0.1, 0.44, 0.9];
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [{ atMs: 10_000, box: beside, show: true }] })), [true, false]);
		// The right place, but long before or after the person is there
		assert.equal(decidedPlaces(PLACES, { ...NOTHING, people: [{ atMs: 15_000, box: LEFT, show: true }] }).tracks[0]!.blur[0], true);
		assert.equal(decidedPlaces(PLACES, { ...NOTHING, people: [{ atMs: 0, box: middle, show: true }] }).tracks.length, 2);
	});
	it('blurs all of the picture around a moment, and blurs rather than shows where two say different things', () => {
		assert.deepEqual(decidedPlaces({ tracks: [] }, { ...NOTHING, whole: [{ atMs: 3000, marginMs: 10_000 }] }), { tracks: [], whole: [{ from: 0, to: 13_000 }] });
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [{ atMs: 0, box: LEFT, show: true }], missed: [{ atMs: 0, box: LEFT }] })), [true, false]);
		assert.deepEqual([blursAnybody({ tracks: [] }), blursAnybody(PLACES), blursAnybody({ tracks: [], whole: [{ from: 0, to: 1 }] })], [false, true, true]);
	});
	it('the team sees everybody by number, as they are blurred now', () => {
		assert.deepEqual(peopleOf(PLACES, { ...NOTHING, missed: [{ atMs: 10_000, box: RIGHT }] }), [
			{ n: 1, fromMs: 0, toMs: 20_000, atMs: 10_000, box: LEFT, blurred: true }, { n: 2, fromMs: 0, toMs: 20_000, atMs: 10_000, box: RIGHT, blurred: true }]);
	});
});

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(found: WomenPlaces | null | 'unchecked' = PLACES) {
	const rev = 'aaaaaaaa11111111';
	const env = {
		videos: new MemoryBucket(), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		queue: new MemoryQueue(), channels: new MemoryBucket(), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	const real = env.MEDIA_PRIVATE.get.bind(env.MEDIA_PRIVATE);
	env.MEDIA_PRIVATE.get = async (key: string) => { const o = await real(key); return o && { ...o, body: await o.text() }; };
	await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	forgetBlurWomen();
	await blurWomenOn(env);
	// A private one, so that no files move
	await env.videos.put(ID, JSON.stringify({
		id: ID, userId: 'owner', title: 't', visibility: 'private', isPublic: false, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } },
		r2: { status: 'ready', jobId: 'encode-1', rev, access: 'priv', attempts: 1, queuedAt: 'x', readyAt: 'x', result: { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' } },
	}));
	await env.SEARCH_DB.prepare('INSERT INTO search_videos (id, visible, views, created_at, payload) VALUES (?, 1, 0, ?, ?)').bind(ID, NOW, JSON.stringify({ id: ID })).run();
	await env.SEARCH_DB.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at, duration_seconds) VALUES (?, 'encode-1', 'ready', 'priv', 'x', 'x', 60)").bind(ID).run();
	const read = async () => JSON.parse(env.videos.store.get(ID));
	const row = () => env.SEARCH_DB.prepare('SELECT * FROM video_blur WHERE video_id = ?').bind(ID).first() as Promise<any>;
	const one = () => env.SEARCH_DB.prepare('SELECT * FROM blur_cases WHERE subject = ?').bind(ID).first() as Promise<any>;
	const jobs = () => env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).filter(isWomenJobMessage) as { videoId: string; jobId: string }[];
	/** apps/media makes the last version that was ordered: what it was told to blur */
	const make = async () => {
		const job = jobs().at(-1)!;
		const work = (await versionWork(env, job, NOW))!;
		assert.ok(work);
		const places = JSON.parse(env.MEDIA_PRIVATE.store.get(work.places)) as WomenPlaces;
		await env.MEDIA_PRIVATE.put(`priv/${ID}/${work.rev}/master.m3u8`, 'blurred');
		assert.deepEqual(await applyVersionReport(env, { videoId: ID, jobId: job.jobId, rev: work.rev, type: 'ready' }, NOW), { applied: true });
		return places;
	};
	const check = async (places: WomenPlaces | null) => saveCheck(env, (await nextVideo(env, 7000, NOW))!.jobId, places ? { result: 'women', places } : { result: 'none' }, 60, NOW);
	if (found !== 'unchecked') {
		await check(found);
		if (found) await make();
	}
	const decide = async (decision: Decision, more: object = {}, now = NOW) => {
		const id = await caseFor(env, 'video', ID, now);
		return { id, ...(await decideCorrection(env, { id, actorId: 'mod', decision, version: (await one()).version, ...more }, now)) };
	};
	const placeFiles = () => [...env.MEDIA_PRIVATE.store.keys()].filter((k: string) => k.includes('/places/')).length;
	return { env, read, row, one, jobs, make, check, decide, placeFiles };
}
const refused = (code: string) => (error: unknown) => error instanceof CorrectionError && error.code === code;

describe('a decision about a video', () => {
	it('person by person: what plays stays until the new version is there, and the case is done with it', async () => {
		const s = await setup();
		const before = (await s.read()).womenBlur.blurred.rev;
		const { id, applied } = await s.decide('people', { people: { people: [{ n: 1, show: true }, { n: 2, show: false }], missed: [] } });
		assert.deepEqual([applied, s.jobs().length, (await s.read()).womenBlur.blurred.rev], ['waits', 2, before]);
		assert.deepEqual((await readCorrection(s.env, id, NOW)).video!.people.map((p) => p.blurred), [false, true]);
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, true]);
		assert.notEqual((await s.read()).womenBlur.blurred.rev, before);
		assert.deepEqual([(await s.one()).apply, blurPlay(await s.read()).play], ['done', 'blurred']);
		// Somebody else is decided about later: the first one stays as decided
		await s.decide('people', { people: { people: [{ n: 2, show: true }], missed: [{ atMs: 50_000, box: RIGHT }] } });
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
		await assert.rejects(s.decide('people', { people: { people: [{ n: 3, show: true }], missed: [] } }), refused('nothing_to_correct'));
		await assert.rejects(s.decide('people', { people: { people: [], missed: [{ atMs: 61_000, box: RIGHT }] } }), refused('nothing_to_correct'), 'after its end');
	});

	it('with everybody shown nobody is blurred, and nothing is made', async () => {
		const s = await setup();
		const { applied } = await s.decide('people', { people: { people: [{ n: 1, show: true }], missed: [] } });
		assert.deepEqual([applied, s.jobs().length, (await s.read()).womenBlur.result, blurPlay(await s.read()).play], ['done', 1, 'none', 'clear']);
	});

	it('`blur`: all of the picture around the time of the reports, with a margin the team can change; without a time somebody has to say it', async () => {
		const s = await setup(null);
		await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'a', want: 'blur' }, NOW);
		await assert.rejects(s.decide('blur'), refused('no_time'));
		assert.equal(s.jobs().length, 0);
		for (const [userId, atMs] of [['b', 30_000], ['c', 90_000]] as const) await requestCorrection(s.env, { kind: 'video', subject: ID, userId, want: 'blur', atMs }, NOW);
		const { id } = await s.decide('blur');
		assert.deepEqual((await readCorrection(s.env, id, NOW)).requests.map((r) => r.atMs), [null, 30_000, 60_000], 'never after its end');
		assert.equal(blurPlay(await s.read()).play, 'clear', 'until it is there');
		assert.deepEqual(await s.make(), { tracks: [], whole: [30_000, 60_000].map((ms) => ({ from: ms - MOMENT_MARGIN_MS, to: ms + MOMENT_MARGIN_MS })) });
		assert.equal(blurPlay(await s.read()).play, 'blurred');
		await s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 2000 }] });
		assert.deepEqual((await s.make()).whole, [{ from: 28_000, to: 32_000 }]);
		await assert.rejects(s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 2000 }] }), refused('nothing_to_correct'), 'it is so already');
	});

	it('stays after a new check of the same file, whatever that finds, and ends with another file', async () => {
		for (const found of [{ tracks: [track(RIGHT, false), track([0.11, 0.1, 0.31, 0.9], true)] }, null]) {
			const s = await setup();
			await s.decide('people', { moments: [{ atMs: 30_000, marginMs: 1000 }], people: { people: [{ n: 1, show: true }], missed: [] } });
			await s.make();
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
			assert.deepEqual(await s.check(found), { saved: true, making: true });
			const made = await s.make();
			assert.deepEqual([made.tracks.some((t) => t.blur[0]), made.whole], [false, [{ from: 29_000, to: 31_000 }]], 'she has another number now');
			assert.equal(blurPlay(await s.read()).play, 'blurred');
			await s.env.videos.put(ID, JSON.stringify({ ...(await s.read()), uploadRound: 1 }));
			await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-2'").run();
			await s.check(PLACES);
			assert.deepEqual([(await s.row()).decided_json, (await s.make()).tracks.map((t) => t.blur[0])], [null, [true, false]]);
		}
	});

	it('its undo makes what was there before, also while the new one is made', async () => {
		for (const late of [false, true]) {
			const s = await setup();
			const { id, version } = await s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 1000 }] });
			if (late) await s.make();
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
			assert.deepEqual([await s.make(), (await s.row()).decided_json, (await s.one()).apply, blurPlay(await s.read()).play], [PLACES, null, 'done', 'blurred'], String(late));
		}
		// Nobody had been found: nothing is made, and what is under way is not taken
		for (const late of [false, true]) {
			const s = await setup(null);
			const { id, version } = await s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 1000 }] });
			if (late) await s.make();
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
			assert.deepEqual([(await s.read()).womenBlur.result, blurPlay(await s.read()).play, s.jobs().length], ['none', 'clear', 1], String(late));
			assert.equal(await versionWork(s.env, s.jobs()[0]!, NOW), null);
		}
	});

	it('`show` and its undo make nothing: the version is still there', async () => {
		const s = await setup();
		const { id, version } = await s.decide('show');
		assert.equal(blurPlay(await s.read()).play, 'clear');
		await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.deepEqual([blurPlay(await s.read()).play, s.jobs().length, (await s.one()).apply], ['blurred', 1, 'done']);
	});

	it('one that was not checked is refused and checked next, also where its check had been given up', async () => {
		const s = await setup('unchecked');
		await assert.rejects(s.decide('blur', { moments: [{ atMs: 1, marginMs: 1000 }] }), refused('not_checked'));
		assert.deepEqual([(await s.row()).rank, (await s.row()).state, s.jobs().length, blurPlay(await s.read()).play], [1, 'waiting', 0, 'clear']);
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed', rank = 0, tries = 2").run();
		await assert.rejects(caseFor(s.env, 'video', ID, NOW), refused('not_checked'));
		await s.check(null);
		assert.equal((await s.row()).rank, 0, 'nobody waits any more');
		assert.equal((await s.decide('blur', { moments: [{ atMs: 1, marginMs: 1000 }] })).applied, 'waits');
	});

	it('asking again while it waits gives no new tries, and nothing checked is checked again', async () => {
		const s = await setup('unchecked');
		await assert.rejects(caseFor(s.env, 'video', ID, NOW), refused('not_checked'));
		await saveCheck(s.env, (await nextVideo(s.env, 7000, NOW))!.jobId, { result: 'failed', reason: 'x' }, 60, NOW);
		const before = await s.row();
		await assert.rejects(caseFor(s.env, 'video', ID, NOW + 1), refused('not_checked'));
		assert.deepEqual([before.tries, await s.row()], [1, before]);
		const done = await setup();
		await done.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed'").run();
		await checkFirst(done.env, ID, NOW);
		assert.deepEqual([(await done.row()).state, (await done.row()).rank], ['failed', 0]);
	});

	it('an order lasts through an answer that comes before it, and through a new encode', async () => {
		const s = await setup();
		const { id } = await s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 1000 }] });
		await s.env.SEARCH_DB.prepare("UPDATE blur_cases SET apply = 'due'").run();
		assert.equal(await saveVideoCheck(s.env, ID, { of: (await s.read()).r2.rev, result: 'women' }, NOW), 'written');
		assert.equal((await s.one()).apply, 'due');
		await s.env.SEARCH_DB.prepare("UPDATE blur_cases SET apply = 'waits'").run();
		const video = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, r2: { ...video.r2, rev: 'bbbbbbbb22222222' }, womenBlur: { ...video.womenBlur, of: 'bbbbbbbb22222222' } }));
		await readCorrection(s.env, id, NOW).catch(() => undefined);
		await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'a', want: 'blur' }, NOW);
		assert.deepEqual([(await s.one()).of_rev, (await s.one()).apply], ['bbbbbbbb22222222', 'waits']);
	});

	it('a decision is never used for another file, and what the team shows is not made by asking again', async () => {
		const s = await setup();
		await s.decide('blur', { moments: [{ atMs: 30_000, marginMs: 1000 }] });
		await s.make();
		const video = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, uploadRound: 1 }));
		assert.equal(await orderVersion(s.env, ID, undefined, NOW), false);
		const shown = await setup();
		await shown.decide('show');
		await shown.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed', error = 'x'").run();
		assert.deepEqual([await recheckVideos(shown.env, ID, NOW), shown.jobs().length], [0, 1]);
	});

	it('leaves no file of places behind', async () => {
		const s = await setup();
		for (const n of [1, 2, 3]) {
			await s.decide('blur', { moments: [{ atMs: n * 1000, marginMs: 1000 }] });
			await s.make();
			assert.equal(s.placeFiles(), 2, 'the check\'s, and what the version was made from');
		}
		await forgetVideoBlur(s.env, ID);
		assert.equal(s.placeFiles(), 0);
	});

	it('is not made without the places of the check, should those be gone', async () => {
		const s = await setup();
		await s.decide('blur', { moments: [{ atMs: 1000, marginMs: 1000 }] });
		await s.env.MEDIA_PRIVATE.delete((await s.row()).places);
		await assert.rejects(versionWork(s.env, s.jobs().at(-1)!, NOW), /gone/);
	});
});
