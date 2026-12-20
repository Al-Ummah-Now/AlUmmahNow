/**
 * POST /api/videos/bulk/translate ("Translate from the other language" in Studio's bulk edit): one idempotent queued job,
 * per-video states, waiting for the site's allowance, Retry of what failed, Quran refusals, roles; and
 * saving the reviewed texts through PATCH /api/videos/bulk with its undo. A fake processor: no AI.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { BulkTranslateRequest, BulkTranslateResponse } from '@al-ummah/shared-types';
import { BulkTranslate } from '../src/endpoints/video/bulkTranslate';
import { VideoBulkUndo, VideoBulkUpdate } from '../src/endpoints/video/videoBulkUpdate';
import { getJob } from '../src/lib/admin/jobs';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, drainJobs } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const OWNER = 'usr_' + 'a'.repeat(32);
const EDITOR = 'usr_' + 'b'.repeat(32);
const MODERATOR = 'usr_' + 'c'.repeat(32);
const CHANNEL = 'channel-one';

let reports: Array<{ events?: Array<{ action: { key: string; title: string }; message: string }>; resolved?: Array<{ key: string }> }> = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
	reports = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
		reports.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}');
	}) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });
const reported = () => reports.flatMap((r) => r.events ?? []);

type Sent = { items: Array<{ id: string; text: string }>; from: string; to: string; field: string; mode?: string };

async function harness(userId = OWNER) {
	const calls: Sent[] = [];
	const state = { answer: (body: Sent): Response => Response.json({ items: body.items.map((i) => ({ id: i.id, text: `${body.to}:${i.text}` })), provider: 'workers-ai', model: 'm', usd: 0 }) };
	const kv = new Map<string, string>();
	const env = {
		videos: new MemoryBucket(), subtitles: new MemoryBucket(), playlists: new MemoryBucket(), global_settings: new MemoryBucket(),
		channels: new MemoryBucket({ [CHANNEL]: { id: CHANNEL, userId: OWNER, members: [{ userId: EDITOR, role: 'editor' }, { userId: MODERATOR, role: 'moderator' }] } }),
		SEARCH_DB: new SqliteD1() as unknown as D1Database, queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new JobsQueue(),
		TUS_SESSIONS: { get: async (k: string) => (kv.has(k) ? JSON.parse(kv.get(k)!) : null), put: async (k: string, v: string) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) },
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k',
		PROCESSOR: { fetch: async (_url: RequestInfo, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as Sent;
			calls.push(body);
			return state.answer(body);
		} },
	};
	const app = buildApp((router) => {
		router.post('/translate', BulkTranslate);
		router.patch('/bulk', VideoBulkUpdate);
		router.post('/undo', VideoBulkUndo);
	}, { userId });
	const send = (method: string, path: string, body: unknown) => app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);
	const request = (body: BulkTranslateRequest) => send('POST', '/translate', body);
	const call = async (body: BulkTranslateRequest) => {
		const response = await request(body);
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json() as { result: BulkTranslateResponse }).result;
	};
	const put = (id: string, video: Record<string, unknown>) => env.videos.put(id, JSON.stringify({ id, channelId: CHANNEL, userId: OWNER, ...video }));
	const start = async (ids: string[], over: Partial<Extract<BulkTranslateRequest, { action: 'start' }>> = {}) =>
		(await call({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), ids, from: 'en', fields: ['title'], replace: false, ...over })).run!;
	const status = async (jobId: string) => (await call({ action: 'status', channelId: CHANNEL, jobId })).run!;
	const rows = async (jobId: string, ids: string[]) => (await call({ action: 'rows', channelId: CHANNEL, jobId, ids })).rows!;
	const read = (id: string) => JSON.parse(env.videos.store.get(id)!);
	const limit = (n: number) => env.SEARCH_DB.prepare("INSERT INTO caption_settings (path, value, updated_by, updated_at) VALUES ('inline.dailyItems', ?, 'admin', '2026-12-20')").bind(String(n)).run();
	return { env, calls, state, send, request, call, put, start, status, rows, read, limit };
}

test("fills only empty Arabic titles from each video's own English title, and changes no video", async () => {
	const h = await harness();
	await h.put('plain', { title: 'Patience' });
	await h.put('has', { title: 'Prayer', titleLocalized: { en: 'Prayer', ar: 'الصلاة' } });
	await h.put('arabic', { title: 'درس في الصبر' });
	await h.put('other', { title: 'Elsewhere', channelId: 'another-channel' });
	const before = h.read('plain');
	const command = { action: 'start' as const, channelId: CHANNEL, operationId: crypto.randomUUID(), ids: ['plain', 'has', 'arabic', 'other'], from: 'en' as const, fields: ['title'], replace: false };
	const run = (await h.call(command)).run!;
	assert.equal(run.status, 'working');
	assert.deepEqual(run.items.map((i) => i.title), ['queued', 'queued', 'queued', 'queued']);
	// The same operation is the same run
	assert.equal((await h.call(command)).run!.id, run.id);
	assert.equal(h.env.ADMIN_JOBS_QUEUE.sent.length, 1);
	await drainJobs(h.env);
	const done = await h.status(run.id);
	assert.equal(done.status, 'done');
	assert.deepEqual(done.items, [
		{ videoId: 'plain', title: 'ready' }, { videoId: 'has', title: 'has_target' }, { videoId: 'arabic', title: 'no_source' }, { videoId: 'other', unavailable: true },
	]);
	assert.deepEqual(await h.rows(run.id, ['plain', 'other', 'not-in-run']), [{ videoId: 'plain', name: { en: 'Patience', ar: '' }, title: { source: 'Patience', current: '', translation: 'ar:Patience' } }]);
	assert.deepEqual(h.read('plain'), before);
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0]!.mode, 'bulk');

	// The same videos again: what is translated already is not paid for twice
	const again = await h.start(['plain']);
	await drainJobs(h.env);
	assert.equal((await h.status(again.id)).items[0]!.title, 'ready');
	assert.equal(h.calls.length, 1);
	// Edited since: the old translation is not offered for the new title
	await h.put('plain', { title: 'Gratitude' });
	assert.equal((await h.rows(again.id, ['plain']))[0]!.title!.translation, '');
});

test('Arabic to English, with descriptions, replacing when asked', async () => {
	const h = await harness();
	await h.put('v', { title: 'Prayer', titleLocalized: { en: 'Prayer', ar: 'الصلاة' }, description: 'شرح مختصر' });
	const run = await h.start(['v'], { from: 'ar', fields: ['title', 'description'], replace: true });
	await drainJobs(h.env);
	assert.deepEqual((await h.status(run.id)).items, [{ videoId: 'v', title: 'ready', description: 'ready' }]);
	assert.deepEqual(await h.rows(run.id, ['v']), [{ videoId: 'v', name: { en: 'Prayer', ar: 'الصلاة' }, title: { source: 'الصلاة', current: 'Prayer', translation: 'en:الصلاة' }, description: { source: 'شرح مختصر', current: '', translation: 'en:شرح مختصر' } }]);
});

test('descriptions alone: the titles are neither translated nor listed', async () => {
	const h = await harness();
	await h.put('v', { title: 'Prayer', description: 'A short text' });
	const run = await h.start(['v'], { fields: ['description'] });
	assert.deepEqual(run.fields, ['description']);
	await drainJobs(h.env);
	assert.deepEqual((await h.status(run.id)).items, [{ videoId: 'v', description: 'ready' }]);
	assert.deepEqual(h.calls.map((c) => c.field), ['description']);
	assert.deepEqual(Object.keys((await h.rows(run.id, ['v']))[0]!).sort(), ['description', 'name', 'videoId']);
});

for (const [why, refuse, note] of [
	['the budget is spent', (h: Awaited<ReturnType<typeof harness>>) => { h.state.answer = () => Response.json({ error: 'budget_spent' }, { status: 503 }); }, /budget is spent\. Resets .* UTC \(.* ET\)/],
	['the daily number is used', (h: Awaited<ReturnType<typeof harness>>) => h.limit(2), /daily number of translations\. Resets .* UTC \(.* ET\)/],
] as const) {
	test(`waits and continues when ${why}; the creator only sees queued`, async () => {
		const h = await harness();
		const ids = ['a', 'b', 'c'];
		for (const id of ids) await h.put(id, { title: `Title ${id}` });
		const answer = h.state.answer;
		await refuse(h);
		const run = await h.start(ids);
		assert.equal(await drainJobs(h.env, 1), 1);
		const response = await h.request({ action: 'status', channelId: CHANNEL, jobId: run.id });
		const raw = await response.text();
		assert.doesNotMatch(raw, /budget|limit|reset|waiting|allowance/i);
		const view = (JSON.parse(raw) as { result: BulkTranslateResponse }).result.run!;
		assert.equal(view.status, 'working');
		// What the day still allows is translated first
		assert.equal(view.items.filter((i) => i.title === 'queued').length, why === 'the budget is spent' ? 3 : 1);
		// The admin reads why, and when it resets
		const job = (await getJob(h.env as never, run.id))!;
		assert.match(job.lastError!, note);
		assert(Date.parse(job.nextRunAt!) > Date.now());
		const [next] = h.env.ADMIN_JOBS_QUEUE.sent;
		assert(next!.delaySeconds! > 0 && next!.delaySeconds! <= 3 * 3600);

		h.state.answer = answer;
		await h.env.SEARCH_DB.prepare('DELETE FROM inline_translation_usage').run();
		await drainJobs(h.env);
		const done = await h.status(run.id);
		assert.equal(done.status, 'done');
		assert(done.items.every((i) => i.title === 'ready'));
		assert.equal((await getJob(h.env as never, run.id))!.lastError, null);
	});
}

test('one text the model cannot do fails alone, flags the admin, and Retry runs only that one', async () => {
	const h = await harness();
	for (const id of ['a', 'bad', 'c']) await h.put(id, { title: id });
	const answer = h.state.answer;
	h.state.answer = (body) => (body.items.some((i) => i.text === 'bad') ? Response.json({ error: 'translation_failed' }, { status: 502 }) : answer(body));
	const run = await h.start(['a', 'bad', 'c']);
	await drainJobs(h.env);
	const failed = await h.status(run.id);
	assert.equal(failed.status, 'failed');
	assert.deepEqual(failed.items.map((i) => i.title), ['ready', 'failed', 'ready']);
	const flags = reported().filter((e) => e.action.key === `admin-job:${run.id}`);
	assert.equal(flags.length, 1);
	assert.match(flags[0]!.message, /1 of 3 videos/);

	h.state.answer = answer;
	const before = h.calls.length;
	assert.equal((await h.call({ action: 'retry', channelId: CHANNEL, jobId: run.id })).run!.status, 'working');
	await drainJobs(h.env);
	const done = await h.status(run.id);
	assert.equal(done.status, 'done');
	assert.deepEqual(done.items.map((i) => i.title), ['ready', 'ready', 'ready']);
	assert.deepEqual(h.calls.slice(before).flatMap((c) => c.items.map((i) => i.id)), ['bad']);
	assert(reports.some((r) => r.resolved?.some((k) => k.key === `admin-job:${run.id}`)));
});

test('a text with Quran outside {…} comes back untranslated', async () => {
	const h = await harness();
	await h.put('q', { title: 'قل هو الله أحد الله الصمد' });
	h.state.answer = (body) => Response.json({ items: body.items.map((i) => ({ id: i.id, text: '', refused: 'quran' })), provider: 'none', model: 'none', usd: 0 });
	const run = await h.start(['q'], { from: 'ar' });
	await drainJobs(h.env);
	assert.deepEqual((await h.status(run.id)).items, [{ videoId: 'q', title: 'quran' }]);
	assert.equal((await h.rows(run.id, ['q']))[0]!.title!.translation, '');
});

test('goes through a large selection in steps, and cancel stops it', async () => {
	const h = await harness();
	const ids = Array.from({ length: 45 }, (_, i) => `v${i}`);
	for (const id of ids) await h.put(id, { title: `Title ${id}` });
	const run = await h.start(ids);
	await drainJobs(h.env, 1);
	assert.equal((await h.status(run.id)).items.filter((i) => i.title === 'ready').length, 20);
	assert.equal((await h.call({ action: 'cancel', channelId: CHANNEL, jobId: run.id })).run!.status, 'cancelled');
	await drainJobs(h.env);
	assert.equal((await h.status(run.id)).items.filter((i) => i.title === 'ready').length, 20);
});

test('needs video.edit on the channel, and a run is only its own creator’s', async () => {
	const editor = await harness(EDITOR);
	await editor.put('v', { title: 'Patience' });
	const run = await editor.start(['v']);
	await drainJobs(editor.env);
	assert.equal((await editor.status(run.id)).items[0]!.title, 'ready');
	const owner = await harness();
	owner.env.SEARCH_DB = editor.env.SEARCH_DB;
	assert.equal((await owner.request({ action: 'status', channelId: CHANNEL, jobId: run.id })).status, 404);
	const moderator = await harness(MODERATOR);
	assert.equal((await moderator.request({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), ids: ['v'], from: 'en', fields: ['title'], replace: false })).status, 403);
});

test('switched off: starting a run is refused as feature_off', async () => {
	const h = await harness();
	(h.env as { PROCESSOR?: unknown }).PROCESSOR = undefined;
	const response = await h.request({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), ids: ['v'], from: 'en', fields: ['title'], replace: false });
	assert.equal(response.status, 404);
});

test('reviewed translations are saved by the bulk edit, keep the source text, never overwrite newer text, and undo', async () => {
	const h = await harness();
	await h.put('arabic', { title: 'درس في الصبر', description: 'وصف' });
	await h.put('filled', { title: 'الصلاة', titleLocalized: { en: 'Typed meanwhile', ar: 'الصلاة' } });
	const translation = { title: { en: { onlyEmpty: true } }, description: { en: { onlyEmpty: true } } };
	const body = { ids: ['arabic', 'filled'], operationId: 'be_translate_0001', perVideo: {
		arabic: { title: { en: 'On patience' }, description: { en: 'A description' }, translation },
		filled: { title: { en: 'Prayer' }, translation },
	} };
	const saved = await (await h.send('PATCH', '/bulk', body)).json() as { results: Array<{ videoId: string; success: boolean; code?: string }> };
	assert.deepEqual(saved.results.map((r) => [r.videoId, r.success, r.code]), [['arabic', true, undefined], ['filled', false, 'changed_since']]);
	assert.deepEqual(h.read('arabic').titleLocalized, { en: 'On patience', ar: 'درس في الصبر' });
	assert.equal(h.read('arabic').title, 'On patience');
	assert.deepEqual(h.read('arabic').descriptionLocalized, { en: 'A description', ar: 'وصف' });
	assert.equal(h.read('filled').titleLocalized.en, 'Typed meanwhile');
	await h.send('POST', '/undo', { operationId: body.operationId, ids: ['arabic'] });
	assert.equal(h.read('arabic').title, 'درس في الصبر');
	assert.equal(h.read('arabic').titleLocalized, undefined);
	assert.equal(h.read('arabic').description, 'وصف');
});
