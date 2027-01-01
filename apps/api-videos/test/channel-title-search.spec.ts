/**
 * GET /api/videos?channelId=&q= (the playlist picker's search): the title is asked of the index, so a match far
 * down a long channel is in the first answer, for the same people and by the same rule as before.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSearchText, videoSearchText } from '@al-ummah/shared-types';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { SqliteD1 } from './search-sqlite-d1';
import { VideosList, titleMatches } from '../src/endpoints/video/videoList';

const OWNER = 'owner';
const COUNT = 600;
const day = (n: number) => new Date(Date.UTC(2026, 0, 1) - n * 86_400_000).toISOString();

/** A channel of COUNT lessons, newest first, and the given videos older than all of them. */
async function setup(old: Record<string, unknown>[] = []) {
	const lessons = Array.from({ length: COUNT }, (_, i) => videoFixture({ id: `v${i}`, title: `Lesson ${i}`, userId: OWNER, channelId: 'ch', dateCreated: day(i) }));
	const rest = old.map((v, i) => videoFixture({ userId: OWNER, channelId: 'ch', dateCreated: day(COUNT + i), ...v }));
	const env = {
		SEARCH_DB: new SqliteD1(),
		videos: new MemoryBucket(Object.fromEntries([...lessons, ...rest].map((v: any) => [v.id, v]))),
		channels: new MemoryBucket({ ch: { id: 'ch', name: 'Channel', userId: OWNER, dateCreated: day(0), dateModified: day(0) } }),
		queue: new MemoryQueue(),
		global_settings: new MemoryBucket(),
	};
	await runOwnershipPass(env as never, 'video', { maxPages: 20 });
	return env;
}

async function search(env: object, q: string, { userId = OWNER, limit = 8, more = '' } = {}) {
	const app = buildApp((r: any) => r.get('/api/videos', VideosList), { userId });
	const res = await app.request(`/api/videos?channelId=ch&limit=${limit}&q=${encodeURIComponent(q)}${more}`, {}, env as never);
	assert.equal(res.status, 200);
	const body = await res.json() as { data: { id: string }[]; cursor?: string };
	return { ids: body.data.map((v) => v.id), cursor: body.cursor || '' };
}

describe('GET /api/videos: a channel\'s videos by title', () => {
	it('the first answer has a match older than hundreds of other videos, and loads only what matches', async () => {
		const env = await setup([{ id: 'old', title: 'Tafsir of al-Fatiha' }]);
		env.videos.calls = 0;
		assert.deepEqual(await search(env, 'tafsir'), { ids: ['old'], cursor: '' });
		assert.ok(env.videos.calls <= 2, `${env.videos.calls} reads`);
	});

	it('a title nobody used is answered at once: nothing, and no cursor left to read', async () => {
		const env = await setup();
		assert.deepEqual(await search(env, 'nothing like it'), { ids: [], cursor: '' });
	});

	it('any part of any title: the other language, inside a word, Arabic with or without its marks and hamzas', async () => {
		const env = await setup([
			{ id: 'en', title: 'x', titleLocalized: { ar: 'أحكام الصَّلاة', en: 'Rulings of prayer' } },
			{ id: 'sign', title: '100% focus_now' },
		]);
		for (const q of ['PRAYER', 'ulings of pr', 'احكام', 'الصلاه', 'حكام']) assert.deepEqual((await search(env, q)).ids, ['en'], q);
		// Signs are text, never wildcards
		assert.deepEqual((await search(env, '100%')).ids.includes('sign'), true);
		assert.deepEqual((await search(env, '%')).ids.slice(0, 1).every((id) => id === 'sign'), true);
	});

	it('the channel\'s people find private, draft and processing videos; a visitor none of them; nobody a deleted one', async () => {
		const env = await setup([
			{ id: 'public', title: 'Seerah 1' },
			{ id: 'private', title: 'Seerah 2', isPublic: false },
			{ id: 'draft', title: 'Seerah 3', isPublic: false, isDraft: true },
			{ id: 'processing', title: 'Seerah 4', uploadStatus: 'processing' },
			{ id: 'deleted', title: 'Seerah 5', isDeleted: true },
		]);
		assert.deepEqual((await search(env, 'seerah')).ids, ['public', 'private', 'draft', 'processing']);
		assert.deepEqual((await search(env, 'seerah', { userId: 'visitor' })).ids, ['public']);
	});

	it('pages by its cursor: every match once, in list order', async () => {
		const env = await setup();
		const seen: string[] = [];
		let cursor = '';
		do {
			const page = await search(env, 'lesson 5', { limit: 25, more: cursor ? `&cursor=${encodeURIComponent(cursor)}` : '' });
			seen.push(...page.ids);
			cursor = page.cursor;
		} while (cursor && seen.length < 1000);
		const expected = Array.from({ length: COUNT }, (_, i) => i).filter((i) => String(i).startsWith('5')).map((i) => `v${i}`);
		assert.deepEqual(seen, expected);
	});

	it('rows written before the titles were kept are still found, by following the cursor', async () => {
		const env = await setup([{ id: 'old', title: 'Tafsir of al-Fatiha' }]);
		env.SEARCH_DB.db.prepare("UPDATE content_ownership SET search_text = NULL WHERE kind = 'video'").run();
		const seen: string[] = [];
		let cursor = '';
		let calls = 0;
		do {
			const page = await search(env, 'tafsir', { more: cursor ? `&cursor=${encodeURIComponent(cursor)}` : '' });
			seen.push(...page.ids);
			cursor = page.cursor;
		} while (cursor && ++calls < 20);
		assert.deepEqual(seen, ['old']);
	});

	it('the index and the check of the loaded video are one rule', () => {
		const video = { title: 'درسٌ في التّفسير', titleLocalized: { en: 'A lesson: Tafsir' } };
		for (const q of ['التفسير', 'lesson tafsir', 'LESSON: t']) {
			assert.equal(titleMatches(video, q), true, q);
			assert.equal(videoSearchText(video).includes(normalizeSearchText(q)), true, q);
		}
		assert.equal(titleMatches(video, 'seerah'), false);
		assert.equal(videoSearchText({}), '');
	});
});
