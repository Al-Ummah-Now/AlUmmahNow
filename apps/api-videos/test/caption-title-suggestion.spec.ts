import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { captionDraftKey, placeholderTitleSnapshot } from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import adminInternalRouter from '../src/routers/admin.router';
import { cacheKey } from '../src/lib/translate/inline';
import { videoRouter } from '../src/routers/video.router';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const OWNER = 'usr_' + 'a'.repeat(32);
const EDITOR = 'usr_' + 'b'.repeat(32);
const PLACEHOLDER = 'youtube video #7nK_LTKM_xM';
const ANSWER = { en: 'Explanation of the Book of Zakah', ar: 'شرح كتاب الزكاة' };

async function harness() {
	const calls: Array<{ mode: string; items: Array<{ id: string; text: string }> }> = [];
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), subtitles: new MemoryBucket(),
		global_settings: new MemoryBucket(), queue: new MemoryQueue(),
		SEARCH_DB: new SqliteD1() as unknown as D1Database,
		PROCESSOR: {
			async fetch(_url: string, init: RequestInit) {
				calls.push(JSON.parse(String(init.body)));
				return Response.json({
					items: [{ id: 'ar', text: ANSWER.ar }, { id: 'en', text: ANSWER.en }],
					provider: 'workers-ai', model: 'fixture', usd: 0,
				});
			},
		},
	};
	await env.videos.put('v1', JSON.stringify({ id: 'v1', channelId: 'ch1', userId: OWNER, title: PLACEHOLDER }));
	await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: OWNER, members: [{ userId: EDITOR, role: 'editor' }] }));
	await env.global_settings.put('captions/settings.json', JSON.stringify({ inline: { enabled: true, dailyItems: 1, monthlyBudgetUsd: 5 } }));
	const app = new Hono();
	app.use('/api/*', async (c, next) => {
		const userId = c.req.header('X-Test-User');
		if (userId) c.set('auth' as never, { userId } as never);
		await next();
	});
	app.route('/internal/admin', adminInternalRouter as never);
	app.route('/api/videos', videoRouter as never);
	const admin = (path: string, data?: unknown) => app.request(`/internal/admin/import/${path}`, {
		method: data === undefined ? 'GET' : 'POST',
		headers: { 'X-Admin-Actor': OWNER, 'Content-Type': 'application/json' },
		...(data !== undefined ? { body: JSON.stringify(data) } : {}),
	}, env);
	const studio = (userId: string, method = 'POST') => app.request('/api/videos/v1/captions/title-suggestion', {
		method, headers: { 'X-Test-User': userId },
	}, env);
	const edit = (data: unknown) => app.request('/api/videos/v1', {
		method: 'PUT', headers: { 'X-Test-User': OWNER, 'Content-Type': 'application/json', channelId: 'ch1' },
		body: JSON.stringify(data),
	}, env);
	return { env, calls, admin, studio, edit };
}

test('Tools suggests both titles and rate-limits new model calls', async () => {
	const { admin, calls } = await harness();
	assert.equal((await admin('title-suggestion', { excerpt: 'أ'.repeat(3001) })).status, 400);
	const res = await admin('title-suggestion', { excerpt: 'نتناول اليوم شرح كتاب الزكاة' });
	assert.equal(res.status, 200);
	assert.deepEqual((await res.json() as { result: unknown }).result, ANSWER);
	assert.equal(calls[0]?.mode, 'title_suggestion');
	assert.equal((await admin('title-suggestion', { excerpt: 'موضوع آخر' })).status, 429);
	assert.equal(calls.length, 1);
});

test('Studio checks the channel role and owner tier, then prefers an Arabic draft', async () => {
	const { env, calls, studio } = await harness();
	assert.equal((await studio('outsider')).status, 403);
	assert.equal((await studio(EDITOR)).status, 402);
	await saveTier(env.SEARCH_DB, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: 10 }, OWNER, { create: true });
	await assignTier(env.SEARCH_DB, OWNER, 'captions', OWNER);
	assert.deepEqual((await (await studio(EDITOR, 'GET')).json()), { success: true, data: { ready: false } });
	assert.equal((await studio(EDITOR)).status, 409);
	await env.subtitles.put('v1/metadata.json', JSON.stringify({ tracks: [{ status: 'ready', language: 'en' }] }));
	await env.subtitles.put('v1/en.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nThe Book of Zakah\n');
	await env.subtitles.put(captionDraftKey('v1', 'ar'), JSON.stringify({ language: 'ar', cues: [
		{ startMs: 0, endMs: 2000, segments: [{ type: 'speech', text: 'شرح كتاب الزكاة' }, { type: 'quran', range: '1:1:1-1:1:1' }] },
	] }));
	assert.deepEqual((await (await studio(EDITOR, 'GET')).json()), { success: true, data: { ready: true } });
	assert.deepEqual((await (await studio(EDITOR)).json()), { success: true, data: ANSWER });
	assert.deepEqual((await (await studio(EDITOR, 'GET')).json()), { success: true, data: { ready: true, suggestion: ANSWER } });
	assert.equal(calls[0]?.items[0]?.text, 'شرح كتاب الزكاة');
	assert.equal((await studio('outsider', 'DELETE')).status, 403);
	assert.equal((await studio(EDITOR, 'DELETE')).status, 200);
	assert.deepEqual((await (await studio(OWNER, 'GET')).json()), { success: true, data: { ready: false, dismissed: true } });
	assert.equal((await studio(OWNER)).status, 409);
	assert.equal(calls.length, 1);
	assert.equal(JSON.parse(env.videos.store.get('v1')!).title, PLACEHOLDER);
});

test('a Tools rerun rejects a title edited after its review lookup', async () => {
	const { admin, env } = await harness();
	const path = 'videos/v1/placeholder-title';
	const checked = (await (await admin(path + '?channelId=ch1')).json()) as { result: { title: string; snapshot: string } };
	const request = { ...ANSWER, ...checked.result, expected: checked.result.title, channelId: 'ch1' };
	const { title, ...input } = request;
	assert.equal(title, PLACEHOLDER);
	await env.videos.put('v1', JSON.stringify({ id: 'v1', channelId: 'ch1', userId: OWNER, title: PLACEHOLDER, titleLocalized: { ar: 'بدون عنوان' } }));
	assert.equal((await admin(path, input)).status, 409);
	assert.equal(JSON.parse(env.videos.store.get('v1')!).titleLocalized.ar, 'بدون عنوان');
});

test('a Tools suggestion tied to a video is immediately available in Studio', async () => {
	const { admin, calls, env, studio } = await harness();
	const answer = await admin('title-suggestion', { videoId: 'v1', channelId: 'ch1', excerpt: 'شرح كتاب الزكاة' });
	assert.equal(answer.status, 200);
	assert.deepEqual(await (await studio(EDITOR, 'GET')).json(), { success: true, data: { ready: true, suggestion: ANSWER } });
	assert.equal(calls.length, 1);
	await env.videos.put('v1', JSON.stringify({ id: 'v1', channelId: 'ch1', userId: OWNER, title: 'A title chosen by the creator' }));
	assert.equal((await studio(EDITOR, 'GET')).status, 409);
	assert.equal((await studio(EDITOR, 'DELETE')).status, 409);
});

test('Studio restores a legacy cached suggestion without a generation call', async (t) => {
	const { env, studio, calls } = await harness();
	const speech = 'شرح كتاب الزكاة';
	await env.subtitles.put(captionDraftKey('v1', 'ar'), JSON.stringify({ language: 'ar', cues: [
		{ startMs: 0, endMs: 2000, segments: [{ type: 'speech', text: speech }] },
	] }));
	const key = await cacheKey('auto', 'ar-en', 'workers-ai', 'caption-title-v1', OWNER, speech);
	const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
	Object.defineProperty(globalThis, 'caches', {
		configurable: true,
		value: { default: { match: async (input: string) => input === key ? Response.json({ text: JSON.stringify(ANSWER) }) : undefined } },
	});
	t.after(() => {
		if (original) Object.defineProperty(globalThis, 'caches', original);
		else Reflect.deleteProperty(globalThis, 'caches');
	});
	assert.deepEqual(await (await studio(OWNER, 'GET')).json(), { success: true, data: { ready: true, suggestion: ANSWER } });
	assert.deepEqual(JSON.parse(env.subtitles.store.get('v1/title-suggestion.json')!), { suggestion: ANSWER });
	assert.equal(calls.length, 0);
});

test('the single-video editor opens a stored one-language suggestion without generating it', async () => {
	const { env, studio, calls } = await harness();
	const suggestion = { ar: ANSWER.ar };
	await env.subtitles.put('v1/title-suggestion.json', JSON.stringify({ suggestion }));
	assert.deepEqual(await (await studio(OWNER, 'GET')).json(), { success: true, data: { ready: true, suggestion } });
	assert.deepEqual(await (await studio(OWNER)).json(), { success: true, data: suggestion });
	assert.equal((await studio(OWNER, 'DELETE')).status, 200);
	assert.deepEqual(await (await studio(OWNER, 'GET')).json(), { success: true, data: { ready: false, dismissed: true } });
	assert.equal(calls.length, 0);
});

test('saving an accepted suggestion refuses a newer hand-set title', async () => {
	const { env, edit } = await harness();
	const expectedPlaceholderTitle = placeholderTitleSnapshot({ title: PLACEHOLDER });
	await env.videos.put('v1', JSON.stringify({ id: 'v1', channelId: 'ch1', userId: OWNER, title: 'Creator title' }));
	const res = await edit({ expectedPlaceholderTitle, titleLocalized: ANSWER });
	assert.equal(res.status, 409);
	assert.equal((await res.json() as { code: string }).code, 'title_changed');
	assert.equal(JSON.parse(env.videos.store.get('v1')!).title, 'Creator title');
});
