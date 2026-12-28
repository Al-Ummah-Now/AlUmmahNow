/**
 * The tag field's server side (docs/features/25-tag-suggestions.md): the shared rules on every
 * write path, suggestions while typing and the other-language counterpart. The AI is a fake.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { SearchDb } from '@al-ummah/shared-types';
import adminInternalRouter from '../src/routers/admin.router';
import { ChannelTagCounterparts, ChannelTagSuggestions } from '../src/endpoints/channel/channelTags';
import { InitiateBodySchema } from '../src/endpoints/video/uploadInitiate';
import { PullBodySchema } from '../src/endpoints/video/uploadPull';
import { VideoBulkUpdate } from '../src/endpoints/video/videoBulkUpdate';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { LiveStreamInput, LiveStreamUpdateInput, VideoInput, VideoUpdateInput } from '../src/lib/model/input';
import { withSearchSync } from '../src/lib/search/sync';
import { machineTag } from '../src/lib/tags/counterparts';
import { pickTagSuggestions, readChannelTags } from '../src/lib/tags/suggest';
import { TemplateFieldsSchema } from '../src/lib/templates/validator';
import { createUploadRecord } from '../src/lib/upload/uploadRecord';
import { applyBulkChanges } from '../src/lib/bulkEdit';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const rules = JSON.parse(readFileSync(join(__dirname, '../../../packages/shared-types/test/fixtures/tag-rules.json'), 'utf8')) as {
	clean: Array<{ name: string; input: string | string[]; tags: string[] }>;
};
const lists = rules.clean.map((c) => ({ ...c, list: Array.isArray(c.input) ? c.input : [c.input] }));
const thirtyOne = Array.from({ length: 31 }, (_, i) => `t${i}`);

let reports: Array<Record<string, unknown>> = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
	reports = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
		reports.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}');
	}) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const CHANNEL = { id: 'c1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' }] };

function world(processor?: (body: { items: Array<{ id: string; text: string }>; from: string; to: string }) => Response) {
	const db = new SqliteD1();
	const channels = new MemoryBucket();
	void channels.put('c1', JSON.stringify(CHANNEL));
	const calls: Array<{ items: Array<{ id: string; text: string }>; from: string; to: string; mode: string }> = [];
	const settings: Record<string, string> = {};
	const env = {
		SEARCH_DB: db as unknown as D1Database,
		channels,
		videos: new MemoryBucket(),
		queue: new MemoryQueue(),
		global_settings: { get: async (key: string) => (key in settings ? { text: async () => settings[key] } : null) },
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
		INTERNAL_API_KEY: 'k',
		...(processor ? {
			PROCESSOR: {
				fetch: async (_url: unknown, init?: RequestInit) => {
					const body = JSON.parse(String(init?.body));
					calls.push(body);
					return processor(body);
				},
			},
		} : {}),
	};
	const as = (userId: string | null, roles?: string[]) => {
		const app = buildApp((r) => {
			r.get('/api/channels/:channelId/tag-suggestions', ChannelTagSuggestions);
			r.post('/api/channels/:channelId/tag-counterparts', ChannelTagCounterparts);
		}, userId ? { userId, roles } : null);
		return {
			suggest: (query = '', channel = 'c1') => app.request(`/api/channels/${channel}/tag-suggestions${query}`, {}, env),
			counterparts: (tags: unknown, channel = 'c1') => app.request(`/api/channels/${channel}/tag-counterparts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tags }) }, env),
		};
	};
	const video = async (id: string, tags: string[], channelId = 'c1', table: 'suggest' | 'search' = 'suggest') => {
		if (table === 'suggest') {
			await env.SEARCH_DB.prepare('INSERT INTO playlist_suggest_videos (video_id, channel_id, input_revision, preview_json, indexed_at) VALUES (?, ?, ?, ?, 1)').bind(id, channelId, 'r', JSON.stringify({ tags })).run();
		} else {
			await env.SEARCH_DB.prepare('INSERT INTO search_videos (id, channel_id, payload, created_at, indexed_at) VALUES (?, ?, ?, 1, 1)').bind(id, channelId, JSON.stringify({ tags })).run();
		}
	};
	return { env, as, calls, settings, video };
}

const data = async <T>(res: Response) => ((await res.json()) as { data: T }).data;
type Suggestions = { suggestions: Array<{ tag: string; language: string; source: string }> };
type Counterparts = { counterparts: Array<Record<string, unknown>> };

describe('tag rules on every write path', () => {
	for (const c of lists) {
		it(`create, live, uploads and records: ${c.name}`, () => {
			assert.deepEqual(VideoInput.shape.tags.parse(c.list), c.tags);
			assert.deepEqual(VideoUpdateInput.shape.tags.parse(c.list), c.tags);
			assert.deepEqual(LiveStreamInput.shape.tags.parse(c.list), c.tags);
			assert.deepEqual(LiveStreamUpdateInput.shape.tags.parse(c.list), c.tags);
			assert.deepEqual(TemplateFieldsSchema.shape.tags.parse(c.list), c.tags);
			for (const field of [InitiateBodySchema.shape.tags, PullBodySchema.shape.tags]) {
				const text = field.parse(c.list.join(','));
				assert.deepEqual(createUploadRecord({ videoId: 'v', title: 't', userId: 'u', channelId: 'c', tags: text } as never).tags, c.tags);
			}
		});
	}

	it('an upload keeps the first 30 tags instead of failing; an edit with more is refused', () => {
		const text = InitiateBodySchema.shape.tags.parse(thirtyOne.join(','))!;
		assert.equal(text.split(',').length, 30);
		assert.equal(LiveStreamInput.shape.tags.parse(thirtyOne)!.length, 30);
		assert.equal(VideoUpdateInput.shape.tags.safeParse(thirtyOne).success, false);
		// 31 spellings of fewer tags are fine
		assert.equal(VideoUpdateInput.shape.tags.parse([...thirtyOne.slice(1), 'T1'])!.length, 30);
	});

	it('PUT /api/videos/:id stores clean tags', async () => {
		const w = world();
		await w.env.videos.put('v1', JSON.stringify(videoFixture({ userId: 'owner', channelId: 'c1', tags: ['old'] })));
		const app = buildApp((r) => r.put('/api/videos/:id', VideoUpdate), { userId: 'owner' });
		const res = await app.request('/api/videos/v1', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tags: ['  fiqh ', '#Salah', 'FIQH'] }) }, w.env);
		assert.equal(res.status, 200, await res.clone().text());
		const saved = await (await w.env.videos.get('v1'))!.json() as { tags: string[] };
		assert.deepEqual(saved.tags, ['fiqh', 'Salah']);
	});

	it('bulk edit cleans what it adds and removes a tag whatever its tashkeel, case or length', async () => {
		const legacy = 'x'.repeat(70);
		const tags = (changes: Parameters<typeof applyBulkChanges>[1], current = ['صَلاة', 'Fiqh', legacy]) => {
			const r = applyBulkChanges({ tags: current }, changes, 'now');
			return r.ok ? r.video.tags : r.error;
		};
		assert.deepEqual(tags({ addTags: [' #Friday   sermon ', 'fiqh', 'صلاة'] }), ['صَلاة', 'Fiqh', legacy, 'Friday sermon']);
		assert.deepEqual(tags({ removeTags: ['صلاة', 'FIQH ', legacy] }), []);
		assert.deepEqual(tags({ replaceTags: ['a, b', 'A'] }), ['a', 'b']);
		// More than 30 from before the limit: taking some away is never refused
		assert.equal((tags({ removeTags: ['t0'] }, [...thirtyOne, 'more']) as string[]).length, 31);
		assert.equal(tags({ addTags: ['one more'] }, thirtyOne.slice(1)), 'too_many_tags');

		const w = world();
		await w.env.videos.put('v1', JSON.stringify(videoFixture({ userId: 'owner', channelId: 'c1', tags: [] })));
		const app = buildApp((r) => r.patch('/api/videos/bulk', VideoBulkUpdate), { userId: 'owner' });
		const res = await app.request('/api/videos/bulk', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['v1'], changes: { addTags: [`${'long word '.repeat(8)}`, '#fiqh'] } }) }, w.env);
		assert.equal(res.status, 200, await res.clone().text());
		const saved = await (await w.env.videos.get('v1'))!.json() as { tags: string[] };
		assert.deepEqual(saved.tags, ['long word long word long word long word long word', 'fiqh']);
	});
});

describe('GET tag-suggestions', () => {
	it('answers the channel’s own tags, most used first, spellings counted together, drafts included', async () => {
		const w = world();
		await w.video('a', ['Fiqh', 'Seerah']);
		await w.video('b', ['fiqh', ' tafsir ']);
		await w.video('c', ['Fiqh', 'tafsir'], 'c1', 'search');
		await w.video('a', ['Not counted twice'], 'c1', 'search');
		await w.video('other', ['someone else'], 'c2');
		const res = await w.as('owner').suggest();
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.deepEqual((await data<Suggestions>(res)).suggestions, [
			{ tag: 'Fiqh', language: 'en', source: 'channel' },
			{ tag: 'tafsir', language: 'en', source: 'channel' },
			{ tag: 'Seerah', language: 'en', source: 'channel' },
		]);
	});

	it('filters by q ignoring case, tashkeel and tatweel: channel tags first, then the glossary, never twice', async () => {
		const w = world();
		await w.video('a', ['Salah times', 'صَلاة الجماعة']);
		const owner = w.as('owner');
		const list = async (q: string, limit = '') => (await data<Suggestions>(await owner.suggest(`?q=${encodeURIComponent(q)}${limit}`))).suggestions;
		assert.deepEqual((await list('SAL')).slice(0, 2), [{ tag: 'Salah times', language: 'en', source: 'channel' }, { tag: 'Salah', language: 'en', source: 'glossary' }]);
		const ar = await list('صـــلا');
		assert.deepEqual(ar[0], { tag: 'صَلاة الجماعة', language: 'ar', source: 'channel' });
		assert.ok(ar.some((s) => s.tag === 'صلاة' && s.source === 'glossary' && s.language === 'ar'));
		assert.equal((await list('a', '&limit=3')).length, 3);
		assert.deepEqual(await list('zzz nothing'), []);
	});

	it('keeps signs in what is typed', () => {
		assert.deepEqual(pickTagSuggestions([{ tag: 'C#', count: 1 }, { tag: 'x', count: 1 }], '#', 5).map((s) => s.tag), ['C#']);
	});

	it('only for the channel’s owner, admins and editors, whatever the site role', async () => {
		const w = world();
		assert.equal((await w.as('editor').suggest()).status, 200);
		for (const [who, roles] of [['moderator'], ['stranger'], ['staff', ['admin']]] as Array<[string, string[]?]>) {
			const res = await w.as(who, roles).suggest();
			assert.equal(res.status, 403, who);
			assert.equal((await res.json() as { code: string }).code, 'forbidden');
			assert.equal((await w.as(who, roles).counterparts(['Prayer'])).status, 403, who);
		}
		assert.equal((await w.as(null).suggest()).status, 401);
		const missing = await w.as('owner').suggest('', 'nope');
		assert.equal(missing.status, 404);
		assert.equal((await missing.json() as { code: string }).code, 'channel_not_found');
	});

	it('reads only this channel through its indexes', async () => {
		const w = world();
		const db = w.env.SEARCH_DB as unknown as SqliteD1;
		db.trace = [];
		await readChannelTags(w.env.SEARCH_DB as unknown as SearchDb, 'c1');
		const plan = db.db.prepare(`EXPLAIN QUERY PLAN ${db.trace[0]!.sql}`).all('c1') as Array<{ detail: string }>;
		assert.ok(!plan.some((p) => /SCAN (playlist_suggest_videos|search_videos)/.test(p.detail)), JSON.stringify(plan));
	});
});

const translated = (words: Record<string, string>) => (body: { items: Array<{ id: string; text: string }> }) =>
	Response.json({ items: body.items.map((i) => ({ id: i.id, text: words[i.text] ?? i.text })), provider: 'workers-ai', model: 'm', usd: 0 });

describe('POST tag-counterparts', () => {
	it('answers in order: glossary first, then the translation service per language', async () => {
		const w = world(translated({ patience: 'الصبر', 'حسن الظن': 'Good assumption.' }));
		const res = await w.as('editor').counterparts(['Prayer', 'patience', 'حسن الظن', '2024', 'صلاة']);
		assert.equal(res.status, 200, await res.clone().text());
		assert.deepEqual((await data<Counterparts>(res)).counterparts, [
			{ tag: 'Prayer', language: 'en', counterpart: 'صلاة', counterpartLanguage: 'ar', source: 'glossary' },
			{ tag: 'patience', language: 'en', counterpart: 'الصبر', counterpartLanguage: 'ar', source: 'machine' },
			{ tag: 'حسن الظن', language: 'ar', counterpart: 'Good assumption', counterpartLanguage: 'en', source: 'machine' },
			{ tag: '2024', language: 'en', counterpart: null, counterpartLanguage: null, source: null },
			{ tag: 'صلاة', language: 'ar', counterpart: 'Prayer', counterpartLanguage: 'en', source: 'glossary' },
		]);
		assert.deepEqual(w.calls.map((c) => [c.from, c.to, c.mode, c.items.map((i) => i.text)]).sort(), [['ar', 'en', 'admin_field', ['حسن الظن']], ['en', 'ar', 'admin_field', ['patience']]]);
	});

	it('a machine answer must be one tag in the other language', () => {
		assert.equal(machineTag('  الصبر.  ', 'ar', 'patience'), 'الصبر');
		assert.equal(machineTag('الصبر، الشكر', 'ar', 'patience'), null);
		assert.equal(machineTag('patience', 'ar', 'patience'), null);
		assert.equal(machineTag('ص'.repeat(60), 'ar', 'patience'), null);
		assert.equal(machineTag('', 'ar', 'patience'), null);
	});

	it('never sends Quran text to a model, and passes on the service’s own refusal as no answer', async () => {
		const w = world((body) => Response.json({ items: body.items.map((i) => ({ id: i.id, text: '', refused: 'quran' })), provider: 'none', model: 'none', usd: 0 }));
		const verse = '﴿الْحَمْدُ لِلَّهِ رَبِّ الْعَالَمِينَ﴾';
		const res = await data<Counterparts>(await w.as('owner').counterparts([verse, 'قل هو الله أحد']));
		assert.deepEqual(res.counterparts.map((c) => c.counterpart), [null, null]);
		assert.ok(!JSON.stringify(w.calls).includes('الْحَمْدُ'));
	});

	it('off, over budget, over the day’s allowance or without the service: null with 200 and no report', async () => {
		const none = [{ tag: 'patience', language: 'en', counterpart: null, counterpartLanguage: null, source: null }];
		const spent = world(() => Response.json({ error: 'budget_spent' }, { status: 503 }));
		assert.deepEqual((await data<Counterparts>(await spent.as('owner').counterparts(['patience']))).counterparts, none);
		const off = world(translated({ patience: 'الصبر' }));
		off.settings['captions/settings.json'] = JSON.stringify({ inline: { enabled: false } });
		assert.deepEqual((await data<Counterparts>(await off.as('owner').counterparts(['patience']))).counterparts, none);
		assert.equal(off.calls.length, 0);
		const used = world(translated({ patience: 'الصبر' }));
		await used.env.SEARCH_DB.prepare('INSERT INTO inline_translation_usage (user_id, day, items) VALUES (?, ?, 300)').bind('tags:owner', new Date().toISOString().slice(0, 10)).run();
		assert.deepEqual((await data<Counterparts>(await used.as('owner').counterparts(['patience']))).counterparts, none);
		assert.deepEqual((await data<Counterparts>(await world().as('owner').counterparts(['patience']))).counterparts, none);
		assert.equal(reports.length, 0);
	});

	it('a failure is null with 200 and reaches the admin’s Errors page', async () => {
		const w = world(() => new Response('{}', { status: 502 }));
		const res = await w.as('owner').counterparts(['patience', 'Prayer']);
		assert.equal(res.status, 200);
		assert.deepEqual((await data<Counterparts>(res)).counterparts.map((c) => c.counterpart), [null, 'صلاة']);
		await new Promise((r) => setTimeout(r, 0));
		assert.match(JSON.stringify(reports), /tag-counterparts/);
		assert.doesNotMatch(JSON.stringify(reports), /patience/);
	});

	it('takes 1 to 30 tags', async () => {
		const owner = world().as('owner');
		assert.equal((await owner.counterparts([])).status, 400);
		assert.equal((await owner.counterparts(thirtyOne)).status, 400);
	});
});

describe('the admin importer’s tags (internal routes; admin-api checks imports:manage)', () => {
	const ADMIN = `usr_${'a'.repeat(32)}`;
	const internal = (w: ReturnType<typeof world>, env: object = w.env) => {
		const app = new Hono();
		app.route('/internal/admin', adminInternalRouter as never);
		return (path: string, method = 'GET', body?: unknown) => app.request(`/internal/admin${path}`, {
			method, headers: { 'X-Admin-Actor': ADMIN, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
		}, env);
	};
	const result = async <T>(res: Response) => ((await res.json()) as { result: T }).result;

	it('answers what the channel’s own editors get', async () => {
		const w = world(translated({ patience: 'الصبر' }));
		await w.video('a', ['Fiqh']);
		const call = internal(w);
		assert.deepEqual(
			await result(await call('/import/channels/c1/tag-suggestions?q=f&limit=3')),
			await data(await w.as('owner').suggest('?q=f&limit=3')),
		);
		assert.deepEqual(
			await result(await call('/import/channels/c1/tag-counterparts', 'POST', { tags: ['patience', 'Prayer'] })),
			await data(await w.as('owner').counterparts(['patience', 'Prayer'])),
		);
		assert.equal((await call('/import/channels/nope/tag-suggestions')).status, 404);
		assert.equal((await call('/import/channels/nope/tag-counterparts', 'POST', { tags: ['a'] })).status, 404);
		assert.equal((await call('/import/channels/c1/tag-counterparts', 'POST', { tags: [] })).status, 400);
	});

	it('an admin edit takes tags by the same rules, and the search index follows', async () => {
		const w = world();
		await w.env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1', tags: ['old'] })));
		const waits: Array<Promise<unknown>> = [];
		// As src/index.ts wraps every request: a write to the videos bucket updates its search row
		const call = internal(w, withSearchSync(w.env as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never));
		const res = await call('/videos/v1', 'PATCH', { tags: ['  fiqh ', '#Salah', 'FIQH', 'long word '.repeat(8)] });
		assert.equal(res.status, 200, await res.clone().text());
		const clean = ['fiqh', 'Salah', 'long word long word long word long word long word'];
		assert.deepEqual((await (await w.env.videos.get('v1'))!.json() as { tags: string[] }).tags, clean);
		while (waits.length) await waits.shift();
		const row = await w.env.SEARCH_DB.prepare("SELECT json_extract(payload, '$.tags') AS tags FROM search_videos WHERE id = 'v1'").first<{ tags: string }>();
		assert.deepEqual(JSON.parse(row!.tags), clean);
		assert.equal((await call('/videos/v1', 'PATCH', { tags: thirtyOne })).status, 400);
	});
});
