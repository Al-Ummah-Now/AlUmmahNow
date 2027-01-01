/**
 * What the API gives out while women are blurred (docs/features/blur-women.md). Off: every answer is
 * what it was. On: of a video with a blurred version, no answer names the clear one until the viewer uses the switch on it.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import { VideoClearPlayback, VideoPlayback } from '../src/endpoints/video/videoPlayback';
import { StudioSourceGet } from '../src/endpoints/studio/projects';
import { PlaylistFetch } from '../src/endpoints/playlist/playlistFetch';
import { BLUR_WOMEN_KEPT_KEY, blurSwitchReader, clearIsHidden, forgetBlurWomen } from '../src/lib/blur-women';
import { choosePlayback, withPlayback } from '../src/lib/media/playback';
import { buildPublicPlay } from '../src/lib/media/public-play';
import { clearDeliverySettingsCache, writeDeliverySettings } from '../src/lib/media/r2-delivery';
import { clearHealthCache } from '../src/lib/media/health';
import { resolveXStream } from '../src/lib/media/x-stream';
import { errorHandler } from '../src/middleware/error-handler';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const HOST = 'media.qa.alummahnow.net';
const BUNNY_HOST = 'vz-cb79844a-c5d.b-cdn.net';
const CLEAR = 'aaaaaaaa11111111';
const BLURRED = { rev: 'cccccccc33333333', access: 'pub' };
const url = (rev: string, file = 'master.m3u8') => `https://${HOST}/pub/${ID}/${rev}/${file}`;
const R2 = { status: 'ready', jobId: 'j', rev: CLEAR, access: 'pub', attempts: 1, queuedAt: 'x', result: { rungs: [], mp4: { file: 'video.mp4', bytes: 1 }, thumbnailChoices: ['choice-1.jpg'] } };
const WOMEN = { of: CLEAR, result: 'women', blurred: BLURRED };

async function setup(womenBlur: unknown, on = true, more: Record<string, unknown> = {}) {
	clearDeliverySettingsCache();
	clearHealthCache();
	forgetFeatureSwitches();
	forgetBlurWomen();
	const db = new SqliteD1();
	const video = videoFixture({
		id: ID, userId: 'owner', uploadStatus: 'ready', isPublic: true,
		playUrl: `https://${BUNNY_HOST}/${ID}/playlist.m3u8`, videoUrl: `https://${BUNNY_HOST}/${ID}/original`, thumbnailUrl: url(CLEAR, 'thumb.jpg'),
		r2: R2, ...(womenBlur === undefined ? {} : { womenBlur }), ...more,
	}) as any;
	const env = {
		videos: new MemoryBucket({ [ID]: video }), channels: new MemoryBucket(), profiles: new MemoryBucket(),
		playlists: new MemoryBucket({ pl: { id: 'pl', userId: 'owner', title: 'Series', videos: [ID], isPublic: true, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z' } }), global_settings: new MemoryBucket(),
		MEDIA_SIGN_KEY: 'sign-key', MEDIA_PUBLIC_HOST: HOST, bunny_hostname: BUNNY_HOST, SEARCH_DB: db,
		PROCESSING_CHECK_QUEUE: { send: async () => undefined },
	} as any;
	await writeDeliverySettings(env, { mode: 'r2' }, 'admin-1');
	if (on) await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	const app = new Hono();
	app.onError(errorHandler);
	app.use('*', (c, next) => {
		const userId = c.req.header('x-test-user');
		if (userId) {
			c.set('auth' as never, { userId, email: `${userId}@test.local`, payload: {} } as never);
			c.set('userId' as never, userId as never);
		}
		return next();
	});
	const router = fromHono(app);
	router.get('/api/videos/:id', VideoFetch);
	router.get('/api/videos/:id/playback', VideoPlayback);
	router.post('/api/videos/:id/clear-playback', VideoClearPlayback);
	router.get('/api/playlists/:id', PlaylistFetch);
	router.get('/api/studio/projects/:videoId/sources/:sourceId', StudioSourceGet);
	const call = async (path: string, method = 'GET', userId?: string) => {
		const res = await app.request(path, { method, headers: userId ? { 'x-test-user': userId } : {} }, env);
		return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as Record<string, any> };
	};
	return { env, video, call };
}

/** Nothing in an answer names a file of the clear version, here or at Bunny. */
function hidesClear(body: unknown, what = '') {
	const text = JSON.stringify(body);
	assert.ok(!text.includes(CLEAR), `${what} names the clear version: ${text}`);
	assert.doesNotMatch(text, /b-cdn\.net/, `${what} names Bunny's copy: ${text}`);
	assert.ok(!text.includes('womenBlur'), `${what} carries the stored record`);
}

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

describe('the switch is off', () => {
	it('every answer is the same with and without a blur record on the video', async () => {
		const plain = await setup(undefined, false);
		const marked = await setup(WOMEN, false);
		for (const path of [`/api/videos/${ID}`, `/api/videos/${ID}?for=edit`, `/api/videos/${ID}/playback?exclude=bunny`]) {
			const a = await plain.call(path);
			const b = await marked.call(path);
			assert.equal(b.status, 200, path);
			assert.deepEqual(b, a, path);
			assert.ok(!('blur' in b.body), path);
		}
		assert.equal((await marked.call(`/api/videos/${ID}`)).body.playUrl, url(CLEAR));
		const now = 1_800_000_000;
		assert.deepEqual(await buildPublicPlay(marked.env, marked.video, null, now), await buildPublicPlay(plain.env, plain.video, null, now));
		assert.deepEqual(await resolveXStream(marked.env, marked.video, now), await resolveXStream(plain.env, plain.video, now));
		assert.equal(await clearIsHidden(marked.env, marked.video), false);
	});
});

describe('the switch is on', () => {
	it('a video with a woman: only the blurred version is named, and the player is told to show the switch', async () => {
		const { call } = await setup(WOMEN);
		const { status, body } = await call(`/api/videos/${ID}`);
		assert.equal(status, 200);
		assert.equal(body.playUrl, url(BLURRED.rev));
		assert.deepEqual(body.sources, [{ provider: 'r2', src: url(BLURRED.rev), type: 'application/x-mpegURL' }]);
		assert.equal(body.thumbnailUrl, url(BLURRED.rev, 'thumb.jpg'));
		assert.deepEqual(body.blur, { state: 'women' });
		hidesClear(body, 'the video');
	});

	it('not checked, no woman, or no blurred version yet: as without the feature', async () => {
		const off = await setup(undefined, false);
		for (const womenBlur of [undefined, { of: CLEAR }, { of: CLEAR, result: 'none' }, { of: 'dddddddd44444444', result: 'none' }, { of: CLEAR, result: 'women' }]) {
			const on = await setup(womenBlur);
			for (const path of [`/api/videos/${ID}`, `/api/videos/${ID}/playback?exclude=bunny`]) assert.deepEqual(await on.call(path), await off.call(path), JSON.stringify(womenBlur));
			assert.deepEqual(await buildPublicPlay(on.env, on.video, null, 1_800_000_000), await buildPublicPlay(off.env, off.video, null, 1_800_000_000));
			assert.deepEqual(await resolveXStream(on.env, on.video, 1_800_000_000), await resolveXStream(off.env, off.video, 1_800_000_000));
		}
	});

	it('a blurred version that can’t be given out: nothing plays, and nothing of the video is named', async () => {
		const { env, video, call } = await setup({ ...WOMEN, blurred: { rev: CLEAR, access: 'pub' } });
		const { status, body } = await call(`/api/videos/${ID}`);
		assert.equal(status, 200);
		assert.ok(!('playUrl' in body), JSON.stringify(body.playUrl));
		assert.deepEqual(body.sources, []);
		assert.ok(!('blur' in body));
		hidesClear(body, 'the video');
		const item = await buildPublicPlay(env, video, null, 1_800_000_000);
		assert.deepEqual([item.hls, item.mp4], [null, null]);
		assert.deepEqual(await resolveXStream(env, video), { kind: 'none', remux: false });
	});

	it('the editor’s answer names the clear files to those who edit the video, not to anyone who asks for it', async () => {
		const { call } = await setup(WOMEN);
		const { body } = await call(`/api/videos/${ID}?for=edit`);
		assert.equal(body.playUrl, url(BLURRED.rev));
		hidesClear(body, 'for=edit');
		const other = (await call(`/api/videos/${ID}?for=edit`, 'GET', 'someone')).body;
		hidesClear(other, 'for=edit, signed in, not an editor');
		const editor = (await call(`/api/videos/${ID}?for=edit`, 'GET', 'owner')).body;
		assert.equal(editor.playUrl, `https://${BUNNY_HOST}/${ID}/playlist.m3u8`, 'as stored, for Studio to work on');
		assert.equal(editor.thumbnailUrl, url(CLEAR, 'thumb.jpg'));
		assert.ok(!('blur' in editor));
		// On the watch page the same person gets what every viewer gets
		assert.equal((await call(`/api/videos/${ID}`, 'GET', 'owner')).body.playUrl, url(BLURRED.rev));
	});

	it('a video in a playlist plays its blurred version', async () => {
		const { call } = await setup(WOMEN);
		const { status, body } = await call('/api/playlists/pl?includeVideos=true');
		assert.equal(status, 200);
		const [item] = body.videoItems;
		assert.equal(item.playUrl, url(BLURRED.rev));
		assert.deepEqual(item.blur, { state: 'women' });
		hidesClear(body, 'the playlist');
	});

	it('a player whose source failed is not sent to the clear one', async () => {
		const { call } = await setup(WOMEN);
		const other = await call(`/api/videos/${ID}/playback?exclude=bunny`);
		assert.equal(other.body.playUrl, url(BLURRED.rev));
		assert.deepEqual(other.body.blur, { state: 'women' });
		hidesClear(other.body, 'fallback');
		const none = await call(`/api/videos/${ID}/playback?exclude=r2`);
		assert.equal(none.status, 200);
		assert.deepEqual(none.body.sources, []);
		assert.deepEqual(none.body.blur, { state: 'women' });
		hidesClear(none.body, 'fallback without r2');
	});

	it('a private video’s blurred version is signed for its own folder; without the key nothing plays', async () => {
		const own = { ...BLURRED, access: 'priv' };
		const priv = { isPublic: false, r2: { ...R2, access: 'priv' } };
		const { env, video } = await setup({ of: CLEAR, result: 'women', blurred: own }, true, priv);
		const { sources } = await choosePlayback(env, video);
		const signed = new URL(sources[0]!.playUrl);
		assert.equal(signed.host, HOST);
		assert.match(signed.pathname, new RegExp(`^/priv/[^/]+/${ID}/${BLURRED.rev}/master\\.m3u8$`));
		env.MEDIA_SIGN_KEY = undefined;
		const view = await withPlayback(env, video, { playUrl: video.playUrl, videoUrl: video.videoUrl } as any);
		assert.deepEqual(view, { blur: { state: 'women' }, sources: [], delivery: { source: 'r2' } });
	});

	it('other sites’ player and X get no file of the clear version', async () => {
		const { env, video } = await setup(WOMEN);
		const item = await buildPublicPlay(env, video, null, 1_800_000_000);
		assert.equal(item.hls, url(BLURRED.rev));
		assert.equal(item.mp4, null);
		hidesClear(item, 'public play');
		assert.deepEqual(await resolveXStream(env, video), { kind: 'none', remux: false });
	});
});

it('Studio’s timeline gets the creator’s own clear picture; someone else gets nothing', async () => {
	const { env, call } = await setup(WOMEN, true, { channelId: 'ch', duration: 10 });
	await env.channels.put('ch', JSON.stringify({ id: 'ch', userId: 'owner' }));
	env.MEDIA_PRIVATE = new MemoryBucket();
	const path = `/api/studio/projects/${ID}/sources/${ID}`;
	assert.equal((await call(path, 'GET', 'owner')).body.data?.playUrl, url(CLEAR));
	const other = await call(path, 'GET', 'someone');
	assert.ok(other.status >= 400);
	hidesClear(other.body, 'the timeline source, for someone else');
});

describe('the switch cannot be read', () => {
	const away = (env: any) => ({ ...env, SEARCH_DB: { prepare: () => { throw new Error('D1 away'); } } });
	const newIsolate = () => {
		forgetFeatureSwitches();
		forgetBlurWomen();
	};

	it('never turned on: a new isolate plays videos as today, and nothing was written', async () => {
		const { env, video } = await setup(WOMEN, false);
		assert.equal(await clearIsHidden(env, video), false);
		assert.equal(env.global_settings.store.has(BLUR_WOMEN_KEPT_KEY), false);
		newIsolate();
		assert.equal(await clearIsHidden(away(env), video), false);
	});

	it('turned on: a new isolate blurs', async () => {
		const { env, video } = await setup(WOMEN);
		assert.equal(await clearIsHidden(env, video), true);
		newIsolate();
		assert.equal(await clearIsHidden(away(env), video), true);
	});

	it('neither the switch nor the kept answer can be read: as today while nobody can turn it on, blurred once somebody can', async () => {
		const { env, video } = await setup(WOMEN, false);
		const bothAway = away({ ...env, global_settings: { get: async () => { throw new Error('R2 away'); } } });
		assert.equal(await clearIsHidden(bothAway, video), false);
		assert.equal((await withPlayback(bothAway, video, { playUrl: video.playUrl } as any)).playUrl, url(CLEAR), 'and the video plays');
		assert.equal(await blurSwitchReader(true).on(bothAway), false);
		assert.equal(await blurSwitchReader(false).on(bothAway), true);
	});

	it('an answer given without reading the switch is not kept as the last one read', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const { env } = await setup(WOMEN, false);
		const reader = blurSwitchReader(false);
		const noDatabase = away(env);
		assert.equal(await reader.on({ ...noDatabase, global_settings: { get: async () => { throw new Error('R2 away'); } } }), true);
		t.mock.timers.tick(30_001);
		// The kept answer can be read again, the database not yet
		assert.equal(await reader.on(noDatabase), false);
		t.mock.timers.tick(30_001);
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
		assert.equal(await reader.on(env), true);
		t.mock.timers.tick(30_001);
		// Now it was read: that is what holds
		assert.equal(await reader.on(away({ ...env, global_settings: new MemoryBucket() })), true);
	});

	it('turned off while the isolates that saw it on are gone: the first to read "off" corrects the kept answer', async () => {
		const { env } = await setup(WOMEN);
		assert.equal(await blurSwitchReader(false).on(env), true);
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: false, expectedVersion: 1, actorId: 'usr_admin1', currentStored: true });
		assert.equal(await blurSwitchReader(false).on(env), false);
		forgetFeatureSwitches();
		assert.equal(await blurSwitchReader(false).on(away(env)), false);
	});

	it('while nobody can turn it on, reading "off" costs no read of the kept answer', async () => {
		const { env } = await setup(WOMEN, false);
		let reads = 0;
		await blurSwitchReader(true).on({ ...env, global_settings: { get: async () => (reads++, null) } });
		assert.equal(reads, 0);
	});

	it('turned off again: a new isolate plays videos as before', async () => {
		const { env, video } = await setup(WOMEN);
		assert.equal(await clearIsHidden(env, video), true);
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: false, expectedVersion: 1, actorId: 'usr_admin1', currentStored: true });
		assert.equal(await clearIsHidden(env, video), false);
		newIsolate();
		assert.equal(await clearIsHidden(away(env), video), false);
	});
});

describe('the viewer uses the switch on the video', () => {
	it('the clear version is given, never to be cached', async () => {
		const { call } = await setup(WOMEN);
		const { status, cache, body } = await call(`/api/videos/${ID}/clear-playback`, 'POST');
		assert.equal(status, 200);
		assert.equal(cache, 'private, no-store');
		assert.equal(body.playUrl, url(CLEAR));
		assert.ok(!('blur' in body));
		// Nothing is kept: the next start is blurred again
		assert.equal((await call(`/api/videos/${ID}`)).body.playUrl, url(BLURRED.rev));
	});

	it('a video with nothing blurred has no switch: the answer is as on the video', async () => {
		const { call } = await setup(undefined);
		const { body } = await call(`/api/videos/${ID}/clear-playback`, 'POST');
		assert.equal(body.playUrl, url(CLEAR));
		assert.ok(!('blur' in body));
	});

	it('a blurred version that can’t be given out: the switch gives nothing either', async () => {
		const { call } = await setup({ ...WOMEN, blurred: { rev: CLEAR, access: 'pub' } });
		const { body } = await call(`/api/videos/${ID}/clear-playback`, 'POST');
		assert.deepEqual(body.sources, []);
		hidesClear(body, 'clear-playback');
	});

	it('a private video stays private', async () => {
		const { call } = await setup(WOMEN, true, { isPublic: false });
		assert.equal((await call(`/api/videos/${ID}/clear-playback`, 'POST')).status, 404);
	});
});
