/**
 * Women blurred, asked of the real Worker (docs/features/blur-women.md): each route that could give out a file
 * of the clear version, with the feature off (the file is there to give) and on (it is not given).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recordDiscoveryWriter } from '@al-ummah/shared-types';
import { PublicPlayItemSchema } from '../src/endpoints/video/publicPlay';
import { installColoCache, pagesExpire } from './list-world';
import { BLURRED, BUNNY_HOST, CLEAR, ID, INTERNAL, NO_WOMEN, VEIL, WOMEN, blurWorld, inIndex, media, namesNoClear, useWorker } from './blur-women-world';

useWorker();

describe('files of the clear version', () => {
	it('a download: not given while the video is blurred', async () => {
		const ask = async (blur: unknown, on: boolean) => (await blurWorld(blur, { on })).call('POST', `/api/videos/${ID}/downloads`, { as: 'someone' });
		for (const given of [await ask(WOMEN, false), await ask(NO_WOMEN, true)]) {
			assert.equal(given.status, 200, given.text);
			assert.ok(given.text.includes(media(CLEAR, 'video.mp4')), given.text);
		}
		const refused = await ask(WOMEN, true);
		assert.equal(refused.status, 409);
		namesNoClear(refused, 'the download');
	});

	it('the apps’ check of their kept downloads: a clear file of a blurred video is to be removed', async () => {
		const ask = async (blur: unknown, on: boolean) => (await (await blurWorld(blur, { on })).call('POST', '/api/downloads/sync', { as: 'someone', body: { videoIds: [ID] } })).body.results;
		assert.deepEqual(await ask(WOMEN, false), [{ videoId: ID, available: true }]);
		assert.deepEqual(await ask(NO_WOMEN, true), [{ videoId: ID, available: true }]);
		assert.deepEqual(await ask(WOMEN, true), [{ videoId: ID, available: false, reason: 'unavailable' }]);
	});

	it('listening only: the blurred stream instead of the sound in the clear folder, and no single track', async () => {
		const ask = async (blur: unknown, on: boolean, query = '') => (await blurWorld(blur, { on })).call('GET', `/api/videos/${ID}/audio${query}`, { as: 'someone' });
		for (const [blur, on] of [[WOMEN, false], [NO_WOMEN, true]] as const) assert.equal((await ask(blur, on)).body.url, media(CLEAR, 'a/orig/index.m3u8'));
		const blurred = await ask(WOMEN, true);
		assert.equal(blurred.body.url, media(BLURRED.rev));
		namesNoClear(blurred, 'the sound');
		const track = await ask(WOMEN, true, '?trackId=trackar01');
		assert.equal(track.status, 409);
		namesNoClear(track, 'one sound track');
	});
});

it('a refused request for the clear version says "not found" and nothing about the video', async () => {
	const { call } = await blurWorld(WOMEN, { more: { isPublic: false } });
	const { status, body, text } = await call('POST', `/api/videos/${ID}/clear-playback`, { as: 'someone' });
	assert.equal(status, 404);
	assert.equal(body.code, 'not_found');
	for (const part of [CLEAR, BLURRED.rev, ID, 'Lesson', 'private-name', 'womenBlur', 'owner']) assert.ok(!text.includes(part), `it says ${part}: ${text}`);
});

it('Studio’s timeline: the creator’s own clear picture for who edits the video, nothing for someone else', async () => {
	const { call } = await blurWorld(WOMEN);
	const path = `/api/studio/projects/${ID}/sources/${ID}`;
	const editor = await call('GET', path, { as: 'owner' });
	assert.equal(editor.status, 200, editor.text);
	assert.equal(editor.body.data.playUrl, media(CLEAR, 'master-a.m3u8'));
	const other = await call('GET', path, { as: 'someone' });
	assert.ok(other.status >= 400);
	namesNoClear(other, 'the timeline source');
});

describe('covers', () => {
	const UPLOADED = `https://images.alummahnow.net/thumbnails/${ID}/mine.jpg`;
	const custom = { thumbnailUrl: UPLOADED, thumbnailType: 'custom' };
	const cover = (rev: string) => media(rev, 'thumb.jpg');

	it('the site’s answers: the blurred version’s frame instead of a picture nobody checked', async () => {
		const ask = async (on: boolean) => (await (await blurWorld(WOMEN, { on, more: custom })).call('GET', `/api/videos/${ID}`)).body.thumbnailUrl;
		assert.equal(await ask(false), UPLOADED);
		assert.equal(await ask(true), cover(BLURRED.rev));
	});

	it('the admin’s answers too', async () => {
		const ask = async (on: boolean) => (await (await blurWorld(WOMEN, { on })).call('GET', `/internal/admin/videos/${ID}`, { headers: INTERNAL })).body.result.thumbnailUrl;
		assert.equal(await ask(false), cover(CLEAR));
		assert.equal(await ask(true), cover(BLURRED.rev));
	});

	it('the editor’s answer keeps the stored cover for who edits the video, and for nobody else', async () => {
		const { call } = await blurWorld(WOMEN, { more: custom });
		assert.equal((await call('GET', `/api/videos/${ID}?for=edit`, { as: 'owner' })).body.thumbnailUrl, UPLOADED);
		for (const as of ['someone', undefined]) {
			const other = await call('GET', `/api/videos/${ID}?for=edit`, { as });
			assert.equal(other.body.thumbnailUrl, cover(BLURRED.rev));
			namesNoClear(other, `for=edit, ${as ?? 'signed out'}`);
		}
	});

	it('an app that saves the video sends back the cover it was shown: the creator’s own stays', async () => {
		const { env, call } = await blurWorld(WOMEN, { more: custom });
		const save = await call('PUT', `/api/videos/${ID}`, { as: 'owner', body: { title: 'New title', thumbnailUrl: cover(BLURRED.rev) } });
		assert.equal(save.status, 200, save.text);
		const stored = env.videos.read(ID);
		assert.deepEqual([stored.title, stored.thumbnailUrl], ['New title', UPLOADED]);
		// A cover that is not the stand-in is not taken for one: it is checked like any new cover
		const other = await call('PUT', `/api/videos/${ID}`, { as: 'owner', body: { title: 'Third', thumbnailUrl: 'https://elsewhere.test/x.jpg' } });
		assert.equal(other.status, 422, other.text);
	});
});

describe('the search index is behind the record', () => {
	for (const [name, record, indexed, plays] of [
		['women, the index still says "no woman"', WOMEN, NO_WOMEN, BLURRED.rev],
		['women, the index has no note yet', WOMEN, null, BLURRED.rev],
		['women, the index still says "not checked"', WOMEN, { of: CLEAR, veil: VEIL }, BLURRED.rev],
		['no woman, the index has no note yet', NO_WOMEN, null, CLEAR],
		['no woman, the index still says "women"', NO_WOMEN, WOMEN, CLEAR],
	] as const) {
		it(`${name}: the video plays what its record says`, async () => {
			const { call } = await blurWorld(record, { indexed });
			const { status, body, text } = await call('GET', `/api/videos/${ID}`);
			assert.equal(status, 200, text);
			const other = plays === CLEAR ? BLURRED.rev : CLEAR;
			assert.ok(body.playUrl.includes(plays), text);
			assert.equal(body.sources[0]?.src, body.playUrl, text);
			assert.equal(body.thumbnailUrl, media(plays, 'thumb.jpg'));
			assert.deepEqual(body.blur, plays === CLEAR ? undefined : { state: 'women' });
			assert.ok(!text.includes(other), text);
		});
	}
});

describe('the play data for the apps and other sites: what is not there is null, as its schema promises', () => {
	const addresses = ({ poster, mp4, hls }: Record<string, any>) => ({ poster, mp4, hls });
	// Bunny's copy is the clear version too
	const mp4 = { url: `https://${BUNNY_HOST}/${ID}/play_360p.mp4`, width: null, height: null };
	const nothing = { poster: null, mp4: null, hls: null };
	const clear = { poster: media(CLEAR, 'thumb.jpg'), mp4, hls: media(CLEAR, 'master-a.m3u8') };
	const blurred = (rev: string) => ({ poster: media(rev, 'thumb.jpg'), mp4: null, hls: media(rev) });

	for (const [name, record, on, given] of [
		['switched off', WOMEN, false, clear],
		['no woman', NO_WOMEN, true, clear],
		['women', WOMEN, true, blurred(BLURRED.rev)],
		['not checked yet', { of: CLEAR, veil: VEIL }, true, blurred(VEIL.rev)],
		['no record of a check', undefined, true, nothing],
	] as const) {
		it(`one video and the Shorts, ${name}`, async () => {
			const { call } = await blurWorld(record, { on, more: { duration: 40, width: 1080, height: 1920 } });
			const one = await call('GET', `/api/videos/${ID}/play`);
			const shorts = await call('GET', '/api/shorts?limit=5');
			assert.equal(one.status, 200, one.text);
			assert.equal(shorts.body.items.length, 1, shorts.text);
			for (const item of [one.body, shorts.body.items[0]]) assert.deepEqual(addresses(PublicPlayItemSchema.parse(item)), given);
		});
	}
});

describe('a list, for videos whose index or kept record is old', () => {
	const cover = (rev: string) => media(rev, 'thumb.jpg');
	const withCache = async (run: (cache: ReturnType<typeof installColoCache>) => Promise<void>) => {
		const before = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		try {
			await run(installColoCache());
		} finally {
			if (before) Object.defineProperty(globalThis, 'caches', before);
			else Reflect.deleteProperty(globalThis, 'caches');
		}
	};

	for (const [name, more] of [['the automatic cover', {}], ['an uploaded cover', { thumbnailUrl: `https://images.alummahnow.net/thumbnails/${ID}/mine.jpg`, thumbnailType: 'custom' }]] as const) {
		it(`search, ${name}: an index that still says "no woman" and waits for its repair is not believed`, async () => {
			const { env, call } = await blurWorld(WOMEN, { indexed: NO_WOMEN, more });
			env.SEARCH_DB.db.prepare("INSERT INTO index_repairs (entity, id, r2_key, reason, created_at, updated_at) VALUES ('video', ?, ?, 'write', 1, 1)").run(ID, ID);
			const { status, text } = await call('GET', '/api/search?type=video');
			assert.equal(status, 200, text);
			assert.ok(text.includes(ID), text);
			assert.ok(text.includes(cover(BLURRED.rev)), text);
			namesNoClear({ text }, 'the search');
		});
	}

	it('a playlist kept from before the correction: the newer index decides', () => withCache(async () => {
		const { env, video, call } = await blurWorld(NO_WOMEN);
		await env.playlists.put('pl', JSON.stringify({ id: 'pl', userId: 'owner', title: 'Series', videos: [ID], isPublic: true, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z' }));
		const ask = async () => (await call('GET', '/api/playlists/pl?includeVideos=true')).body;
		assert.ok((await ask()).videoItems[0].playUrl.includes(CLEAR));
		const corrected = { ...video, womenBlur: WOMEN };
		await env.videos.put(ID, JSON.stringify(corrected));
		inIndex(env, corrected);
		let reads = 0;
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (key: string) => (reads++, get(key));
		const after = await ask();
		assert.equal(reads, 0, 'the playlist was kept');
		assert.equal(after.videoItems[0].thumbnailUrl, cover(BLURRED.rev));
		assert.equal(after.cover.thumbnailUrl, cover(BLURRED.rev));
		assert.equal(after.videoItems[0].playUrl, media(BLURRED.rev));
		assert.deepEqual(after.videoItems[0].blur, { state: 'women' });
		namesNoClear({ text: JSON.stringify(after) }, 'the kept playlist');
	}));

	it('Shorts made from kept records: the index decides too', () => withCache(async (cache) => {
		const { env, video, call } = await blurWorld(NO_WOMEN, { more: { duration: 40, width: 1080, height: 1920 } });
		// Records are kept once both writers of visibility marks have been at work for a while
		for (const writer of ['admin-api', 'api-videos'] as const) {
			await recordDiscoveryWriter(env.global_settings, writer);
			env.global_settings.uploaded.set(`discovery/visibility/v1/ready/${writer}`, new Date(Date.now() - 120_001));
		}
		const ask = async () => (await call('GET', '/api/shorts?limit=5')).body.items;
		assert.equal((await ask())[0].poster, cover(CLEAR));
		pagesExpire(cache);
		inIndex(env, { ...video, womenBlur: WOMEN });
		let reads = 0;
		const get = env.videos.get.bind(env.videos);
		env.videos.get = (key: string) => (reads++, get(key));
		const after = await ask();
		assert.equal(reads, 0, 'the record was kept');
		assert.equal(after[0].poster, cover(BLURRED.rev));
		assert.equal(after[0].hls, media(BLURRED.rev));
		assert.equal(PublicPlayItemSchema.parse(after[0]).mp4, null);
		namesNoClear({ text: JSON.stringify(after) }, 'the kept Shorts');
	}));
});

describe('the switch on the video', () => {
	it('the clear version is given to the viewer who used it, and the next answer is blurred again', async () => {
		const { call } = await blurWorld(WOMEN);
		const clear = await call('POST', `/api/videos/${ID}/clear-playback`);
		assert.equal(clear.status, 200, clear.text);
		assert.equal(clear.body.playUrl, media(CLEAR, 'master-a.m3u8'));
		assert.equal(clear.body.blur, undefined);
		const next = await call('GET', `/api/videos/${ID}`);
		assert.equal(next.body.playUrl, media(BLURRED.rev));
		namesNoClear(next, 'the video');
	});

	it('a video not checked yet has no clear version to give', async () => {
		const { call } = await blurWorld({ of: CLEAR, veil: VEIL });
		const { body, text } = await call('POST', `/api/videos/${ID}/clear-playback`);
		assert.equal(body.playUrl, media(VEIL.rev));
		namesNoClear({ text }, 'clear-playback');
	});
});

it('the admin’s answer about a video names no clear stream or file', async () => {
	const { call } = await blurWorld(WOMEN, { more: { videoUrl: media(CLEAR, 'video.mp4') } });
	const { status, body, text } = await call('GET', `/internal/admin/videos/${ID}`, { headers: INTERNAL });
	assert.equal(status, 200, text);
	assert.equal(body.result.playUrl, media(BLURRED.rev));
	assert.doesNotMatch(text, new RegExp(`/${CLEAR}/`));
});
