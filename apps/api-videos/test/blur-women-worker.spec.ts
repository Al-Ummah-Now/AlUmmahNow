/**
 * Women blurred, asked of the real Worker (docs/features/blur-women.md): each route that could give out a file
 * of the clear version, with the feature off (the file is there to give) and on (it is not given).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BLURRED, CLEAR, ID, NO_WOMEN, WOMEN, blurWorld, media, namesNoClear, useWorker } from './blur-women-world';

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
