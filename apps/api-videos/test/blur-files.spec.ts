/** The files of a video's version with the women blurred (docs/features/blur-women.md §The files): where they lie, and that none is left behind or taken too early. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { withdrawPackagedTrack } from '../src/lib/audio-tracks/service';
import { saveVideoCheck } from '../src/lib/media/blur-corrections';
import { choosePlayback, withPlayback } from '../src/lib/media/playback';
import { applyJobEvent, desiredAccess, handleMediaRenditionBatch, isMediaMoveMessage, moveMedia, onVideoWritten } from '../src/lib/media/r2-delivery';
import { contentOf } from '../src/lib/media/video-blur-answer';
import { publicVideoFields } from '../src/lib/transformations';
import { SOURCE_CHANGED } from '../src/lib/media/source-changed';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const CLEAR = 'aaaaaaaa11111111';
const NEXT = 'aaaaaaaa22222222';
const WOMEN = 'bbbbbbbb11111111';
const OTHER = 'bbbbbbbb22222222';
const RESULT = { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' };
const ready = (rev = CLEAR, access = 'priv') => ({ status: 'ready', jobId: 'encode-job-1', rev, access, attempts: 1, queuedAt: '2027-01-01T00:00:00.000Z', readyAt: '2027-01-01T00:01:00.000Z', result: RESULT });
const womenBlur = { of: CLEAR, result: 'women', blurred: { rev: WOMEN, access: 'priv' } };

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(video: Record<string, unknown> = {}) {
	const record = { id: ID, userId: 'u', channelId: 'c', title: 't', visibility: 'public', isPublic: true, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } }, r2: ready(), womenBlur, ...video };
	const env = {
		videos: new MemoryBucket({ [ID]: record }), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), MEDIA_SIGN_KEY: 'sign',
		TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), queue: new MemoryQueue(), channels: new MemoryBucket({ c: { id: 'c', name: 'Channel' } }), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	// As R2 gives it: with a body
	for (const bucket of [env.MEDIA, env.MEDIA_PRIVATE]) {
		const get = bucket.get.bind(bucket);
		bucket.get = async (key: string) => { const o = await get(key); return o && { ...o, body: await o.text() }; };
	}
	await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	await blurWomenOn(env);
	const store = (rev: string) => env.MEDIA_PRIVATE.put(`priv/${ID}/${rev}/master.m3u8`, rev);
	for (const rev of [CLEAR, WOMEN]) await store(rev);
	const get = async () => JSON.parse(env.videos.store.get(ID));
	const taken = () => env.PROCESSING_CHECK_QUEUE.messages.map((m: any) => m.body ?? m);
	const settle = async () => {
		for (let i = 0; i < 10; i++) {
			const moves = taken().filter(isMediaMoveMessage);
			env.PROCESSING_CHECK_QUEUE.messages.splice(0);
			if (!moves.length) return;
			for (const m of moves) await moveMedia(env, m);
		}
	};
	const edit = async (change: object) => {
		const v = { ...(await get()), ...change };
		await env.videos.put(ID, JSON.stringify(v));
		await onVideoWritten(env, v);
		await settle();
	};
	const retiring = () => taken().filter((m: any) => m.kind === 'media-retire').map((m: any) => m.rev);
	const folders = () => [...new Set([...env.MEDIA.store.keys(), ...env.MEDIA_PRIVATE.store.keys()].map((k: string) => k.split('/').slice(0, 3).join('/')))].sort();
	return { env, get, store, edit, retiring, folders };
}
const ended = (result = {}) => ({ type: 'ready', videoId: ID, jobId: 'encode-job-1', at: '2027-01-01T00:02:00.000Z', attempt: 1, result: { ...RESULT, ...result } }) as never;
/** The next encode is under way */
const again = (more = {}) => ({ r2: { ...ready(NEXT), status: 'transcoding', readyAt: undefined, result: undefined, previous: { ...ready(), rev: CLEAR } }, ...more });

describe('the folder of the blurred version', () => {
	it('is the public one of a public video, while the clear version beside it stays private', async () => {
		const s = await setup();
		await s.edit({});
		assert.deepEqual(s.folders(), [`priv/${ID}/${CLEAR}`, `pub/${ID}/${WOMEN}`]);
		assert.deepEqual(blurPlay(await s.get()), { play: 'blurred', rendition: { rev: WOMEN, access: 'pub' } });
		await s.edit({ visibility: 'private', isPublic: false });
		assert.deepEqual(s.folders(), [`priv/${ID}/${CLEAR}`, `priv/${ID}/${WOMEN}`]);
		assert.deepEqual(blurPlay(await s.get()), { play: 'blurred', rendition: { rev: WOMEN, access: 'priv' } });
	});
	it('takes a clear version out of the public one as soon as there is a blurred one', async () => {
		const s = await setup({ r2: ready(CLEAR, 'pub') });
		s.env.MEDIA_PRIVATE.store.delete(`priv/${ID}/${CLEAR}/master.m3u8`);
		await s.env.MEDIA.put(`pub/${ID}/${CLEAR}/master.m3u8`, CLEAR);
		await s.edit({});
		assert.deepEqual(s.folders(), [`priv/${ID}/${CLEAR}`, `pub/${ID}/${WOMEN}`]);
	});
	it('is never the public one for an encode, whatever the record calls it', () => {
		const video = { visibility: 'public', isPublic: true, r2: { rev: CLEAR, previous: { rev: NEXT } } };
		for (const rev of [CLEAR, NEXT]) assert.equal(desiredAccess({ ...video, womenBlur: { of: CLEAR, result: 'women', blurred: { rev, access: 'priv' } } } as never, rev), 'priv', rev);
		assert.equal(desiredAccess({ ...video, womenBlur: undefined } as never, CLEAR), 'pub', 'without a check as it always was');
	});
});

describe('the blurred version of the encode before', () => {
	it('goes on playing after the same file was encoded again', async () => {
		const s = await setup(again());
		await applyJobEvent(s.env, undefined, ended({ durationSeconds: 60.4 }));
		assert.equal(blurPlay(await s.get()).play, 'blurred');
		assert.equal((await s.get()).womenBlur.blurred.rev, WOMEN);
		assert.equal(contentOf(await s.get()), contentOf(again() as never));
	});
	it('plays no more when another file takes its place, which plays as it is until it is checked', async () => {
		const changes: [string, Record<string, unknown>, Record<string, unknown>?][] = [
			['edited', { studioMedia: { pending: { jobId: 'encode-job-1', choice: { id: 'p' } } } }],
			['sent again', { media: { providers: { r2: { status: 'processing' }, bunny: { status: 'failed', error: SOURCE_CHANGED, ref: 'guid', libraryId: '1' } } } }],
			['another length', {}, { durationSeconds: 48 }],
		];
		for (const [what, more, result] of changes) {
			const s = await setup(again(more));
			assert.equal(blurPlay(await s.get()).play, 'blurred', `${what}: until then`);
			assert.equal((await applyJobEvent(s.env, undefined, ended(result))).applied, true, what);
			const now = await s.get();
			assert.deepEqual([blurPlay(now).play, now.womenBlur], ['clear', undefined], what);
			assert.ok(now.r2.retired.some((r: any) => r.blurred && r.rev === WOMEN) && s.retiring().includes(WOMEN), `${what}: its files go`);
			assert.notEqual(contentOf(now), contentOf(again(more) as never), `${what}: it is checked again, and no decision about the one before counts`);
			assert.ok(!('blurFile' in publicVideoFields(now)), 'nobody is told');
		}
	});
});

describe('a check', () => {
	const retire = (s: Awaited<ReturnType<typeof setup>>, rev: string, now: number) => handleMediaRenditionBatch({ messages: [{ body: { kind: 'media-retire', videoId: ID, rev }, attempts: 1, ack() {}, retry() {} }] } as never, s.env, now);
	const YEAR = 365 * 86_400_000;
	it('that brings another version has the files of the one before deleted after their time', async () => {
		const s = await setup({ visibility: 'private', isPublic: false });
		await s.store(OTHER);
		assert.equal(await saveVideoCheck(s.env, ID, { of: CLEAR, result: 'women', blurred: { rev: OTHER, access: 'priv' } } as never), 'written');
		assert.deepEqual(s.retiring(), [WOMEN]);
		await retire(s, WOMEN, Date.now());
		assert.ok(s.folders().includes(`priv/${ID}/${WOMEN}`), 'somebody may be watching it');
		await retire(s, WOMEN, Date.now() + YEAR);
		assert.deepEqual(s.folders(), [`priv/${ID}/${CLEAR}`, `priv/${ID}/${OTHER}`]);
	});
	it('that found no woman has them deleted too, and the clear version goes back to the public folder', async () => {
		const s = await setup();
		await s.edit({});
		await saveVideoCheck(s.env, ID, { of: CLEAR, result: 'none' } as never);
		assert.deepEqual(s.retiring(), [WOMEN]);
		await s.edit({});
		await retire(s, WOMEN, Date.now() + YEAR);
		assert.deepEqual(s.folders(), [`pub/${ID}/${CLEAR}`]);
	});
	it('told twice leaves the files where they were moved to', async () => {
		const s = await setup();
		await s.edit({});
		await saveVideoCheck(s.env, ID, { of: CLEAR, result: 'women', blurred: womenBlur.blurred } as never);
		assert.deepEqual(blurPlay(await s.get()), { play: 'blurred', rendition: { rev: WOMEN, access: 'pub' } });
	});
	it('that says the same again retires nothing, and a damaged list never takes the one that plays', async () => {
		const s = await setup({ visibility: 'private', isPublic: false });
		await saveVideoCheck(s.env, ID, { of: CLEAR, result: 'women', blurred: womenBlur.blurred } as never);
		assert.deepEqual([s.retiring(), (await s.get()).r2.retired], [[], undefined]);
		const now = await s.get();
		now.r2.retired = [{ rev: WOMEN, access: 'priv', deleteAfter: 1, blurred: true }];
		await s.env.videos.put(ID, JSON.stringify(now));
		await retire(s, WOMEN, Date.now() + YEAR);
		assert.ok(s.folders().includes(`priv/${ID}/${WOMEN}`));
	});
});

describe('its separate sound tracks', () => {
	const track = (id: string) => ({ id, language: id === 'orig' ? 'ar' : 'en', label: id, kind: id === 'orig' ? 'original' : 'dub', isDefault: id === 'orig', status: 'ready' });
	const withTracks = {
		audioTracks: [track('orig'), track('trk12345')], audioPackage: { status: 'ready', rev: CLEAR, access: 'priv', master: 'master_a1.m3u8', trackIds: ['orig', 'trk12345'] },
		womenBlur: { ...womenBlur, blurred: { ...womenBlur.blurred, audio: { of: 'master_a1.m3u8', trackIds: ['orig', 'trk12345'] } } },
	};
	it('play from its own master, and not once one of them may not be heard any more', async () => {
		const s = await setup(withTracks);
		const now = await s.get();
		const choice = await choosePlayback(s.env, now);
		assert.ok(new URL(choice.sources[0]!.playUrl).pathname.endsWith(`/${WOMEN}/master_a1.m3u8`));
		assert.deepEqual(choice.audioTracks?.map((t) => t.id), ['orig', 'trk12345']);
		now.audioTracks[1].review = { status: 'rejected' };
		const view: any = await withPlayback(s.env, now, { audioTracks: [{ id: 'orig' }, { id: 'trk12345' }] } as never);
		assert.ok(new URL(view.playUrl).pathname.endsWith(`/${WOMEN}/master.m3u8`));
		assert.equal(view.audioTracks, undefined);
	});
	it('a version without them offers none, whatever the clear one has', async () => {
		const s = await setup({ ...withTracks, womenBlur });
		const view: any = await withPlayback(s.env, await s.get(), { audioTracks: [{ id: 'orig' }, { id: 'trk12345' }] } as never);
		assert.ok(new URL(view.playUrl).pathname.endsWith(`/${WOMEN}/master.m3u8`));
		assert.equal(view.audioTracks, undefined);
	});
	it('one that is withdrawn leaves it too', async () => {
		const s = await setup(withTracks);
		for (const rev of [CLEAR, WOMEN]) for (const id of ['orig', 'trk12345']) await s.env.MEDIA_PRIVATE.put(`priv/${ID}/${rev}/a/${id}/index.m3u8`, 'x');
		await withdrawPackagedTrack(s.env, ID, 'trk12345');
		assert.deepEqual([...s.env.MEDIA_PRIVATE.store.keys()].filter((k: string) => k.includes('/a/')).sort(), [`priv/${ID}/${CLEAR}/a/orig/index.m3u8`, `priv/${ID}/${WOMEN}/a/orig/index.m3u8`]);
	});
});
