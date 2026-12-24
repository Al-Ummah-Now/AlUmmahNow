/**
 * GET /api/videos/search ranks up to 200 videos (500 of a channel) by copies kept in SEARCH_DB
 * (lib/search/videoSearchCopies.ts) and reads from R2 only the page it returns. The answer is the one
 * made from every record, and a withdrawn video is never shown, whatever the copies say.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncVideoViews } from '@al-ummah/shared-types';
import { VideoSearch } from '../src/endpoints/video/videoSearch';
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

type Record_ = Record<string, any>;

/** Counts the bucket's object reads. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	async get(key: string) {
		this.reads.push(key);
		return super.get(key);
	}
}

const LONG = 'An introduction that goes on. '.repeat(20);

/** `n` videos that match "tafsir" in the title, early in the description, or only past what the search index keeps. */
function library(n: number): Record_[] {
	return Array.from({ length: n }, (_, i) => videoFixture({
		id: `v${i}`,
		title: i % 3 === 0 ? `Tafsir lesson ${i}` : `Lesson ${(i * 53) % n}`,
		description: i % 3 === 1 ? `Tafsir circle ${i}` : i % 3 === 2 ? `${LONG} tafsir ${i % 2 ? 'circle' : ''}` : undefined,
		channelId: `c${i % 4}`, userId: 'someone', views: (i * 37) % 151,
		dateCreated: new Date(Date.UTC(2026, 0, 1) + ((i * 7919) % 300) * 86_400_000).toISOString(),
		duration: i % 5 ? 600 : 60, width: 1080, height: i % 5 ? 720 : 1920, isLive: i % 23 === 0,
		scheduledPublishStatus: i % 19 === 0 ? 'published' : undefined,
		likes: [{ userId: 'liker' }], comments: [{ id: 'k', text: 'words', userId: 'x' }],
	}));
}

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

async function setup(videos: Record_[]) {
	const search = new SqliteD1();
	const stored = new CountingBucket();
	const pending: Promise<unknown>[] = [];
	const env = withSearchSync({
		SEARCH_DB: search, videos: stored, channels: new MemoryBucket(), queue: new MemoryQueue(), global_settings: new MemoryBucket(),
	} as Record_, { waitUntil: (p: Promise<unknown>) => void pending.push(p) }) as Record_;
	const settle = async () => { while (pending.length) await pending.shift(); };
	for (let i = 0; i < 4; i++) await env.channels.put(`c${i}`, JSON.stringify({ id: `c${i}`, name: `Channel ${i}`, userId: i === 1 ? 'owner' : 'other' }));
	for (const v of videos) await env.videos.put(v.id, JSON.stringify(v));
	await settle();
	await search.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES ('ownership:complete:v2:video','1',1), ('ownership:complete:v2:channel','1',1)").run();
	return {
		env, stored, search, settle,
		change: async (id: string, by: Record_) => {
			await env.videos.put(id, JSON.stringify({ ...JSON.parse(stored.store.get(id)!), ...by }));
			await settle();
		},
	};
}
type World = Awaited<ReturnType<typeof setup>>;

async function ask(w: World, query: string, userId: string | null = null) {
	w.stored.reads = [];
	const app = buildApp((r: any) => r.get('/api/videos/search', VideoSearch), userId ? { userId } : null);
	const res = await app.request(`/api/videos/search?${query}`, {}, w.env);
	const { searchTime: _time, ...body } = await res.json() as Record_;
	return { status: res.status, body, text: JSON.stringify(body), reads: [...w.stored.reads] };
}

/** The answer made from every candidate's record: what the endpoint does without the copies. */
async function fromRecords(w: World, query: string, userId: string | null = null) {
	w.search.db.exec('ALTER TABLE video_search_copies RENAME TO copies_away');
	try {
		return await ask(w, query, userId);
	} finally {
		w.search.db.exec('ALTER TABLE copies_away RENAME TO video_search_copies');
	}
}

const copies = (w: World) => (w.search.db.prepare('SELECT video_id AS id FROM video_search_copies ORDER BY video_id').all() as { id: string }[]).map((r) => r.id);

describe('GET /api/videos/search reads', () => {
	it('reads the page it returns, not the 200 videos it ranks', async () => {
		const w = await setup(library(260));
		const before = await fromRecords(w, 'q=tafsir&limit=12');
		assert.equal(before.reads.length, 200);
		assert.equal((await ask(w, 'q=tafsir&limit=12')).reads.length, 200, 'nothing was copied yet');

		const after = await ask(w, 'q=tafsir&limit=12');
		assert.equal(after.text, before.text);
		assert.equal(after.body.totalResults, 200);
		assert.deepEqual([...after.reads].sort(), after.body.data.map((v: Record_) => v.id).sort());
		assert.equal(after.reads.length, 12);
	});

	it('answers as from the records, for every order, filter and page', async () => {
		const w = await setup([...library(120), ...library(8).map((v) => ({ ...v, id: `p${v.id}`, isPublic: false }))]);
		const queries = [
			'q=tafsir', 'q=TAFSIR%20circle', 'q=lesson%201', 'q=nothing-like-it', 'limit=5', 'q=tafsir&cursor=17', 'q=tafsir&cursor=900',
			...['date', 'views', 'title'].map((sort) => `q=tafsir&sort=${sort}`),
			...['public', 'private'].map((filter) => `channelIds=c1,c2&filter=${filter}`),
			...['short', 'standard', 'live'].map((format) => `q=tafsir&durationFilter=${format}`),
			'q=tafsir&scheduleFilter=published', 'channelIds=c1&isOwner=true&q=tafsir', 'isOwner=true&sort=title',
		];
		for (const user of [null, 'owner']) {
			for (const query of queries) {
				const expected = await fromRecords(w, query, user);
				await ask(w, query, user);
				const kept = await ask(w, query, user);
				assert.equal(kept.status, expected.status, query);
				assert.equal(kept.text, expected.text, `${query} as ${user}`);
				assert.ok(kept.reads.length <= 9, `${query}: ${kept.reads.length} reads`);
			}
		}
	});

	it('reads an edited video once more, and counts its new words', async () => {
		const w = await setup(library(60));
		await ask(w, 'q=tafsir');
		Date.now = () => realNow() + 5_000;
		await w.change('v7', { title: 'Tafsir tafsir circle', description: 'Tafsir circle' });
		const expected = await fromRecords(w, 'q=tafsir%20circle&limit=3');
		const edited = await ask(w, 'q=tafsir%20circle&limit=3');
		assert.equal(edited.text, expected.text);
		assert.equal(edited.body.data[0].id, 'v7');
		assert.equal(edited.reads.length, 3, 'the changed video is on the page');
		assert.equal((await ask(w, 'q=lesson&limit=1')).reads.filter((id) => id === 'v7').length, 0);
	});

	it('ranks by the views counted since the copy', async () => {
		const w = await setup(library(60));
		await ask(w, 'sort=views&limit=3');
		await w.stored.put('v5', JSON.stringify({ ...JSON.parse(w.stored.store.get('v5')!), views: 9_000 }));
		await syncVideoViews(w.search as never, 'v5', 9_000);
		const counted = await ask(w, 'sort=views&limit=3');
		assert.equal(counted.body.data[0].id, 'v5');
		assert.equal(counted.text, (await fromRecords(w, 'sort=views&limit=3')).text);
		assert.equal(counted.reads.length, 3);
	});

	it('never shows a video its record withdrew, although the index still lists it', async () => {
		const w = await setup(library(60));
		const first = await ask(w, 'q=tafsir&limit=4');
		const [hidden, deleted, unlisted, purged] = first.body.data.map((v: Record_) => v.id) as string[];
		// The records alone: the index writes are not there yet
		for (const [id, by] of [[hidden, { isHidden: true }], [deleted, { isDeleted: true }], [unlisted, { isPublic: false }]] as const) {
			await w.stored.put(id, JSON.stringify({ ...JSON.parse(w.stored.store.get(id)!), ...by }));
		}
		w.stored.store.delete(purged);
		const expected = await fromRecords(w, 'q=tafsir&limit=4');
		const now = await ask(w, 'q=tafsir&limit=4');
		assert.equal(now.text, expected.text);
		assert.equal(now.body.data.length, 4);
		for (const id of [hidden, deleted, unlisted, purged]) assert.ok(!now.text.includes(`"id":"${id}"`));
	});

	it('goes to the record of a video the index calls hidden, whatever its copy says', async () => {
		const w = await setup(library(20));
		await ask(w, 'q=tafsir');
		w.search.db.exec("UPDATE content_ownership SET is_hidden = 1 WHERE id = 'v3'");
		assert.ok((await ask(w, 'q=tafsir&limit=1')).reads.includes('v3'));
	});

	it('drops the copy with the video, and keeps none for a video without an index row', async () => {
		const w = await setup(library(6));
		await ask(w, 'limit=6');
		assert.deepEqual(copies(w), ['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
		await w.env.videos.delete('v2');
		await w.settle();
		assert.deepEqual(copies(w), ['v0', 'v1', 'v3', 'v4', 'v5']);
		w.search.db.exec("DELETE FROM content_ownership WHERE id = 'v4'");
		await ask(w, 'limit=6');
		assert.deepEqual(copies(w), ['v0', 'v1', 'v3', 'v5']);
	});

	it('keeps no reactions, comments or anything else the search does not rank by', async () => {
		const w = await setup(library(1));
		await ask(w, 'limit=1');
		const { record } = w.search.db.prepare('SELECT record FROM video_search_copies').get() as { record: string };
		assert.deepEqual(Object.keys(JSON.parse(record)).sort(), [
			'channelId', 'dateCreated', 'duration', 'height', 'id', 'isLive', 'isPublic', 'scheduledPublishStatus', 'title', 'userId', 'views', 'width',
		]);
	});
});
