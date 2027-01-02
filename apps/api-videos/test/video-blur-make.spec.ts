/** The version of a video with only the women blurred: when it is made, where its files lie, and that no job or file is lost or left. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurRenditions, forgetFeatureSwitches, isWomenJobMessage, writeFeatureSwitch } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { isMediaMoveMessage, moveMedia, onVideoWritten } from '../src/lib/media/r2-delivery';
import { AGAIN_MS, applyVersionReport, forgetVideoBlur, LOST_MS, MAX_TRIES, orderVersion, remakeForTracks, sweepVersions, versionWork } from '../src/lib/media/video-blur-make';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const CLEAR = 'aaaaaaaa11111111';
const NEXT = 'aaaaaaaa22222222';
const NOW = Date.parse('2027-01-02T00:00:00Z');
const RESULT = { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' };
const ready = (rev = CLEAR, access = 'pub') => ({ status: 'ready', jobId: 'encode-job-1', rev, access, attempts: 1, queuedAt: '2027-01-01T00:00:00.000Z', readyAt: '2027-01-01T00:01:00.000Z', result: RESULT });
const PLACES = { tracks: [{ at: [0, 1000], box: [[0.1, 0.1, 0.2, 0.5], [0.2, 0.1, 0.3, 0.5]], blur: [[0, 1000]] }] } as never;

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(video: Record<string, unknown> = {}, { on = true } = {}) {
	const record = { id: ID, userId: 'u', channelId: 'c', title: 't', visibility: 'public', isPublic: true, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } }, r2: ready(), ...video };
	const env = {
		videos: new MemoryBucket({ [ID]: record }), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), queue: new MemoryQueue(), channels: new MemoryBucket({ c: { id: 'c', name: 'Channel' } }), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	for (const bucket of [env.MEDIA, env.MEDIA_PRIVATE]) {
		const get = bucket.get.bind(bucket);
		bucket.get = async (key: string) => { const o = await get(key); return o && { ...o, body: await o.text() }; };
	}
	const turn = async (enabled: boolean, expectedVersion: number) => {
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled, expectedVersion, actorId: 'usr_admin1', currentStored: !enabled });
		forgetFeatureSwitches();
		forgetBlurWomen();
		await blurWomenOn(env);
	};
	if (on) await turn(true, 0);
	const get = async () => JSON.parse(env.videos.store.get(ID));
	const jobs = () => env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).filter(isWomenJobMessage) as { videoId: string; jobId: string }[];
	const row = () => env.SEARCH_DB.prepare('SELECT * FROM video_blur WHERE video_id = ?').bind(ID).first() as Promise<any>;
	/** apps/media: asks and writes */
	const make = async (now = NOW) => {
		const job = jobs().at(-1)!;
		const work = await versionWork(env, job, now);
		assert.ok(work);
		for (const file of ['master.m3u8', 'thumb.jpg', '360p/stream.mp4']) await env.MEDIA_PRIVATE.put(`priv/${ID}/${work.rev}/${file}`, 'blurred');
		return { videoId: ID, jobId: job.jobId, rev: work.rev };
	};
	const settle = async () => {
		for (let i = 0; i < 10; i++) {
			const moves = env.PROCESSING_CHECK_QUEUE.messages.splice(0).map((m: any) => m.body ?? m).filter(isMediaMoveMessage);
			if (!moves.length) return;
			for (const m of moves) await moveMedia(env, m);
		}
	};
	const edit = async (change: (v: any) => void) => {
		const v = await get();
		change(v);
		await env.videos.put(ID, JSON.stringify(v));
		await onVideoWritten(env, v);
		await settle();
	};
	/** Folders of versions, without the files of places */
	const folders = () => [...new Set([...env.MEDIA.store.keys(), ...env.MEDIA_PRIVATE.store.keys()].map((k: string) => k.split('/').slice(0, 3).join('/')))].filter((k) => !k.endsWith('/places')).sort();
	const placeFiles = () => [...env.MEDIA_PRIVATE.store.keys()].filter((k: string) => k.includes('/places/'));
	return { env, get, jobs, row, make, settle, edit, folders, placeFiles, turn };
}
/** A package with these tracks, beside the encode where that lies now */
const pkg = (ids: string[], master = 'audio-1.m3u8', access = 'pub') => ({ audioPackage: { rev: CLEAR, access, master, trackIds: ids }, audioTracks: ids.map((id) => ({ id, language: 'ar', label: id, kind: 'dub', status: 'ready', isDefault: false })) });

describe('the version with only the women blurred', () => {
	it('is ordered, made in the private folder, and moves to the public one of a public video', async () => {
		const s = await setup();
		assert.equal(await orderVersion(s.env, ID, PLACES, NOW), true);
		assert.equal(s.jobs().length, 1);
		// Until it is there nothing is said of it: the video plays as it is
		assert.deepEqual(blurRenditions(await s.get()), []);
		const work = (await versionWork(s.env, s.jobs()[0]!))!;
		assert.deepEqual([work.source, work.durationSeconds, work.audio], [{ rev: CLEAR, access: 'pub' }, 60, undefined]);
		assert.deepEqual(JSON.parse(s.env.MEDIA_PRIVATE.store.get(work.places)), PLACES);
		const report = await s.make();
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW), { applied: true });
		const { womenBlur } = await s.get();
		assert.deepEqual([womenBlur.of, womenBlur.result, womenBlur.blurred.rev], [CLEAR, 'women', report.rev]);
		await s.settle();
		assert.deepEqual(s.folders(), [`pub/${ID}/${report.rev}`]);
		assert.equal((await s.row()).state, 'done');
		// Told twice: nothing is taken away
		await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW);
		assert.deepEqual(s.folders(), [`pub/${ID}/${report.rev}`]);
	});

	it('costs nothing while the switch is off, and waits when it is turned off', async () => {
		const off = await setup({}, { on: false });
		assert.equal(await orderVersion(off.env, ID, PLACES, NOW), false);
		assert.deepEqual([off.jobs().length, await off.row(), off.placeFiles()], [0, null, []]);
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		await s.turn(false, 1);
		assert.equal(await versionWork(s.env, s.jobs()[0]!), null);
		assert.deepEqual(await sweepVersions(s.env, NOW + 10 * LOST_MS), { sent: 0, failed: 0 });
		await s.turn(true, 2);
		assert.deepEqual(await sweepVersions(s.env, NOW + 10 * LOST_MS), { sent: 1, failed: 0 });
		assert.equal(s.jobs()[1]!.jobId, s.jobs()[0]!.jobId);
	});

	it('a lost job is sent again, and given up after some tries', async () => {
		const s = await setup();
		s.env.TRANSCODE_QUEUE.send = async () => { throw new Error('away'); };
		await assert.rejects(orderVersion(s.env, ID, PLACES, NOW));
		delete s.env.TRANSCODE_QUEUE.send;
		assert.deepEqual(await sweepVersions(s.env, NOW + LOST_MS - 1), { sent: 0, failed: 0 });
		let now = NOW;
		for (let i = 1; i <= MAX_TRIES; i++) assert.deepEqual(await sweepVersions(s.env, (now += LOST_MS)), { sent: 1, failed: 0 });
		assert.deepEqual(await sweepVersions(s.env, (now += LOST_MS)), { sent: 0, failed: 1 });
		assert.equal((await s.row()).state, 'failed');
		assert.deepEqual(await sweepVersions(s.env, now + 100 * LOST_MS), { sent: 0, failed: 0 });
		assert.deepEqual(blurRenditions(await s.get()), []);
	});

	it('one that failed leaves no files and is tried again after a day; waiting for money is no try', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		for (const [limit, tries] of [[true, 0], [false, 1 + MAX_TRIES / 2]] as const) {
			const report = await s.make();
			assert.equal((await applyVersionReport(s.env, { ...report, type: 'failed', error: 'x', ...(limit ? { limit } : {}) }, NOW)).applied, false);
			const row = await s.row();
			assert.deepEqual([s.folders(), row.state, row.tries, row.next_at], [[], 'making', tries, NOW + AGAIN_MS]);
			assert.deepEqual(blurRenditions(await s.get()), []);
			await s.env.SEARCH_DB.prepare('UPDATE video_blur SET tries = 1').run();
		}
		assert.equal((await sweepVersions(s.env, NOW + AGAIN_MS)).sent, 1);
		const report = await s.make();
		assert.equal((await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW + AGAIN_MS)).applied, true);
	});

	it('one that only takes long is not given up, and its version is kept', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		let now = NOW;
		// Sent again every two hours; the media Worker says each time that it is at it
		for (let i = 0; i < 3 * MAX_TRIES; i++) {
			assert.deepEqual(await sweepVersions(s.env, (now += LOST_MS)), { sent: 1, failed: 0 });
			assert.deepEqual(await applyVersionReport(s.env, { videoId: ID, jobId: report.jobId, type: 'working' }, now), { applied: true });
		}
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`], 'what it wrote is still there');
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, now), { applied: true });
	});

	it('on its second day too it is asked about before it is given up, and is not lost while it is under way', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		await applyVersionReport(s.env, { ...(await s.make()), type: 'failed', error: 'x' }, NOW);
		assert.equal((await s.row()).tries, 3);
		let now = NOW + AGAIN_MS;
		assert.equal((await sweepVersions(s.env, now)).sent, 1);
		const report = await s.make();
		// It is asked what to make right before it begins: that is word of it
		await versionWork(s.env, report, now + LOST_MS / 2);
		assert.deepEqual(await sweepVersions(s.env, now + LOST_MS), { sent: 0, failed: 0 });
		now += LOST_MS / 2;
		for (let i = 0; i < 3; i++) {
			assert.deepEqual(await sweepVersions(s.env, (now += LOST_MS)), { sent: 1, failed: 0 });
			await applyVersionReport(s.env, { videoId: ID, jobId: report.jobId, type: 'working' }, now);
		}
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, now), { applied: true });
		// Two more that fail are the end
		const other = await setup();
		await orderVersion(other.env, ID, PLACES, NOW);
		for (const state of ['making', 'failed']) {
			await applyVersionReport(other.env, { ...(await other.make()), type: 'failed', error: 'x' }, NOW);
			assert.equal((await other.row()).state, state);
			await other.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
			await sweepVersions(other.env, NOW);
		}
	});

	it('the version of a private video stays when its job is told twice, or an older one names it', async () => {
		const s = await setup({ r2: ready(CLEAR, 'priv'), visibility: 'private', isPublic: false });
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW), { applied: true });
		await s.settle();
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`]);
		await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW);
		await applyVersionReport(s.env, { ...report, jobId: 'an-older-job', type: 'failed', error: 'x' }, NOW);
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`]);
	});

	it('what can not end otherwise is not tried again, and the row says why', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		await applyVersionReport(s.env, { ...(await s.make()), type: 'failed', error: 'it took longer than it may', final: true }, NOW);
		const row = await s.row();
		assert.deepEqual([row.state, row.error, await sweepVersions(s.env, NOW + 100 * AGAIN_MS)], ['failed', 'it took longer than it may', { sent: 0, failed: 0 }]);
	});

	it('no report or row ever takes a clear encode away', async () => {
		const [BEFORE, RETIRED] = ['aaaaaaaa33333333', 'aaaaaaaa44444444'];
		const s = await setup({ r2: { ...ready(CLEAR, 'priv'), previous: ready(BEFORE, 'priv'), retired: [{ rev: RETIRED, access: 'priv', until: 'x' }] } });
		for (const rev of [CLEAR, BEFORE, RETIRED, NEXT]) await s.env.MEDIA_PRIVATE.put(`priv/${ID}/${rev}/master.m3u8`, 'clear');
		await orderVersion(s.env, ID, PLACES, NOW);
		const { jobId } = s.jobs()[0]!;
		for (const rev of [CLEAR, BEFORE, RETIRED, NEXT]) {
			await applyVersionReport(s.env, { videoId: ID, jobId: 'an-older-job', rev, type: 'failed', error: 'x' }, NOW);
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET rev = ?, state = 'making'").bind(rev).run();
			await applyVersionReport(s.env, { videoId: ID, jobId, rev, type: 'failed', error: 'x' }, NOW);
		}
		assert.deepEqual(s.folders(), [CLEAR, BEFORE, RETIRED].map((rev) => `priv/${ID}/${rev}`), 'only the folder that the record does not know is gone');
	});

	it('a newer order takes the place of the one before, whose files go', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		const old = await s.make();
		await orderVersion(s.env, ID, PLACES, NOW);
		assert.equal(s.placeFiles().length, 1);
		assert.deepEqual(await applyVersionReport(s.env, { ...old, type: 'ready' }, NOW), { applied: false, why: 'stale job' });
		assert.deepEqual(s.folders(), []);
		const report = await s.make();
		assert.equal((await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW)).applied, true);
		await s.settle();
		assert.deepEqual(s.folders(), [`pub/${ID}/${report.rev}`]);
	});

	it('is not kept for another file, and not made for a video that is held', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		await s.edit((v) => { v.r2 = ready(NEXT); v.uploadRound = 1; });
		assert.equal(await versionWork(s.env, report), null);
		assert.equal(await orderVersion(s.env, ID, undefined, NOW), false, 'the places are those of the other file');
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW), { applied: false, why: 'not wanted any more' });
		assert.deepEqual([blurRenditions(await s.get()), await s.row(), s.placeFiles()], [[], null, []]);
		assert.ok(!s.folders().some((k) => k.includes(report.rev)));
		const held = await setup();
		await orderVersion(held.env, ID, PLACES, NOW);
		const late = await held.make();
		await held.edit((v) => { v.isDeleted = true; v.deletedAt = '2027-01-02T00:00:00Z'; });
		assert.equal(await versionWork(held.env, late), null);
		assert.deepEqual(await applyVersionReport(held.env, { ...late, type: 'ready' }, NOW), { applied: false, why: 'held' });
		assert.deepEqual([held.folders(), (await held.row()).state, (await held.row()).tries], [[], 'making', 0]);
		assert.equal(await orderVersion(held.env, ID, PLACES, NOW), false);
		// Nothing is sent meanwhile, and that is no try. Back from the trash it is made
		let now = NOW;
		for (let i = 0; i <= MAX_TRIES; i++) assert.deepEqual(await sweepVersions(held.env, (now += AGAIN_MS)), { sent: 0, failed: 0 });
		assert.equal((await held.row()).tries, 0);
		await held.edit((v) => { delete v.isDeleted; delete v.deletedAt; });
		assert.deepEqual(await sweepVersions(held.env, now + AGAIN_MS), { sent: 1, failed: 0 });
		assert.deepEqual(await applyVersionReport(held.env, { ...(await held.make()), type: 'ready' }, now), { applied: true });
	});

	it('goes with the video, also when a job still writes', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		await forgetVideoBlur(s.env, ID);
		await s.env.videos.delete(ID);
		assert.deepEqual([await s.row(), s.placeFiles()], [null, []]);
		assert.deepEqual(await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW), { applied: false, why: 'stale job' });
		assert.deepEqual(s.folders(), []);
	});

	it('has the separate sound tracks, and is made again when others come', async () => {
		const s = await setup(pkg(['dub-ar']));
		await orderVersion(s.env, ID, PLACES, NOW);
		const first = await s.make();
		assert.equal((await versionWork(s.env, first))!.audio?.of, 'audio-1.m3u8');
		await applyVersionReport(s.env, { ...first, type: 'ready', audio: true }, NOW);
		assert.deepEqual((await s.get()).womenBlur.blurred.audio, { of: 'audio-1.m3u8', trackIds: ['dub-ar'] });
		await remakeForTracks(s.env, ID);
		assert.equal(s.jobs().length, 1, 'it has them');
		await s.edit((v) => Object.assign(v, pkg(['dub-ar', 'dub-en'], 'audio-2.m3u8', v.r2.access)));
		await remakeForTracks(s.env, ID);
		await remakeForTracks(s.env, ID);
		assert.equal(s.jobs().length, 2);
		const second = await s.make();
		await applyVersionReport(s.env, { ...second, type: 'ready', audio: true }, NOW);
		assert.deepEqual((await s.get()).womenBlur.blurred.audio.trackIds, ['dub-ar', 'dub-en']);
		// Tracks that could not be added are not asked for for ever
		await s.edit((v) => Object.assign(v, pkg(['dub-ar'], 'audio-3.m3u8', v.r2.access)));
		await remakeForTracks(s.env, ID);
		await applyVersionReport(s.env, { ...(await s.make()), type: 'ready' }, NOW);
		assert.deepEqual([(await s.get()).womenBlur.blurred.audio, s.jobs().length], [{ of: 'audio-3.m3u8' }, 3]);
	});

	it('is made again for tracks that came while it was made', async () => {
		const s = await setup();
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		await s.edit((v) => Object.assign(v, pkg(['dub-ar'], 'audio-1.m3u8', v.r2.access)));
		await remakeForTracks(s.env, ID);
		assert.equal(s.jobs().length, 1, 'the one under way is left to end');
		await applyVersionReport(s.env, { ...report, type: 'ready' }, NOW);
		assert.deepEqual([(await s.get()).womenBlur.blurred.rev, s.jobs().length, (await s.row()).state], [report.rev, 2, 'making']);
	});

	it('does not bring back a sound track that was taken away while it was made', async () => {
		const s = await setup(pkg(['dub-ar', 'dub-en']));
		await orderVersion(s.env, ID, PLACES, NOW);
		const report = await s.make();
		await s.edit((v) => Object.assign(v, pkg(['dub-ar'], 'audio-2.m3u8', v.r2.access)));
		assert.equal((await applyVersionReport(s.env, { ...report, type: 'ready', audio: true }, NOW)).applied, false);
		assert.deepEqual([s.folders(), blurRenditions(await s.get()), s.jobs().length], [[], [], 2]);
	});
});
