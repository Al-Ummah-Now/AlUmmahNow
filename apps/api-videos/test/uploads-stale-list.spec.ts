/** Admin Stale uploads reads one page from the database, however many results are stored (lib/uploads/stale-list.ts). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createUploadsInternalRouter } from '../src/endpoints/video/uploadsInternal';
import { itemKey } from '../src/lib/uploads/reaper';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString();
const result = (n: number, status: string) => ({ videoId: id(n), target: 'orphan', status, checks: 2, firstSeenAt: at(n), updatedAt: at(n), record: { title: `Video ${n}`, userId: 'alice' } });

/** Results as they were stored before the table existed. */
function setup(count: number, statusOf: (n: number) => string = (n) => (n % 10 ? 'skipped' : 'would_delete')) {
	const settings = new MemoryBucket();
	for (let n = 0; n < count; n++) settings.store.set(itemKey(id(n)), JSON.stringify(result(n, statusOf(n))));
	const sent: any[] = [];
	const env = { global_settings: settings, videos: new MemoryBucket(), SEARCH_DB: new SqliteD1(), PROCESSING_CHECK_QUEUE: { send: async (m: unknown) => void sent.push(m) } } as any;
	const app = createUploadsInternalRouter();
	const open = async (query = '') => {
		const res = await app.request(`/stale${query}`, {}, env);
		assert.equal(res.status, 200, query);
		return ((await res.json()) as any).result;
	};
	const post = async (path: string, body: unknown) => ((await (await app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, env)).json()) as any).result;
	return { settings, env, open, post, sent };
}
const ids = (r: any) => r.items.map((i: any) => i.videoId);

describe('the list of stale uploads', () => {
	it('opening it costs the same few storage reads with 40 and with 1,200 results', async () => {
		const reads: number[] = [];
		for (const count of [40, 1200]) {
			const { settings, open } = setup(count);
			assert.equal((await open()).items.length, Math.min(count, 200));
			settings.calls = 0;
			for (const query of ['', '?status=open', '?status=failed']) await open(query);
			reads.push(settings.calls);
		}
		assert.equal(reads[0], reads[1]);
		assert.ok(reads[1]! <= 15, `${reads[1]} reads for three openings`);
	});

	it('shows every result from before the table at the first opening, page by page, each once', async () => {
		const { open } = setup(130);
		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const page: any = await open(`?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
			assert.deepEqual(page.counts, { skipped: 117, would_delete: 13 });
			seen.push(...ids(page));
			cursor = page.nextCursor;
		} while (cursor);
		assert.deepEqual(seen, Array.from({ length: 130 }, (_, i) => id(129 - i)));
		const first = await open('?status=open&limit=10');
		assert.deepEqual(ids(first), [120, 110, 100, 90, 80, 70, 60, 50, 40, 30].map(id));
		const next = await open(`?status=open&limit=10&cursor=${encodeURIComponent(first.nextCursor)}`);
		assert.deepEqual([ids(next), next.nextCursor], [[20, 10, 0].map(id), null]);
	});

	it('a storage failure while they are brought in is an error, and the next opening goes on', async () => {
		const { settings, env, open } = setup(120);
		const get = settings.get.bind(settings);
		settings.get = async (key: string) => {
			if (key === itemKey(id(70))) throw new Error('no such luck');
			return get(key);
		};
		await assert.rejects(open(), /500|no such luck/);
		settings.get = get;
		settings.calls = 0;
		assert.equal((await open()).items.length, 120);
		assert.ok(settings.calls < 90, `${settings.calls} reads: the first 50 were not read again`);
		assert.equal((await env.SEARCH_DB.prepare('SELECT COUNT(*) AS n FROM upload_reaper_items').first()).n, 120);
	});

	it('Keep and Retry show at once', async () => {
		const { open, post, sent } = setup(3, () => 'would_delete');
		await open();
		assert.deepEqual(await post('/keep', { ids: [id(1)], actor: 'admin' }), { results: [{ videoId: id(1), kept: true }] });
		const kept = await open('?status=kept');
		assert.deepEqual([ids(kept), kept.items[0].keptBy, kept.counts], [[id(1)], 'admin', { kept: 1, would_delete: 2 }]);
		assert.equal((await post('/retry', { ids: [id(1)], actor: 'admin' })).results[0].started, false);
		assert.equal((await post('/retry', { ids: [id(2)], actor: 'admin' })).results[0].started, true);
		assert.equal(sent.length, 1);
		assert.deepEqual(ids(await open('?status=checking')), [id(2)]);
	});

	it('a row that could not be written is put right by "Scan now" and the hourly run, which read only what differs', async () => {
		const { settings, env, open, post } = setup(200, () => 'would_delete');
		await open();
		const db = env.SEARCH_DB;
		env.SEARCH_DB = { prepare: () => { throw new Error('database away'); } };
		assert.equal((await post('/keep', { ids: [id(5)], actor: 'admin' })).results[0].kept, true);
		env.SEARCH_DB = db;
		assert.equal((await open()).counts.kept, undefined);
		const { refreshStaleList } = await import('../src/lib/uploads/stale-list');
		settings.calls = 0;
		assert.deepEqual(await refreshStaleList(env), { read: 1, complete: true });
		assert.ok(settings.calls <= 3, `${settings.calls} calls`);
		assert.deepEqual((await open()).counts, { kept: 1, would_delete: 199 });
		assert.deepEqual(await refreshStaleList(env), { read: 0, complete: true });
	});

	it('a video deleted for good takes its result and its row along', async () => {
		const { settings, env, open } = setup(3);
		await open();
		await deleteVideoSideRecords(env, id(1), { media: { providers: { bunny: { ref: id(2), status: 'ready', addedAt: 'x' } } } });
		assert.deepEqual(ids(await open()), [id(0)]);
		assert.deepEqual([1, 2].map((n) => settings.store.has(itemKey(id(n)))), [false, false]);
	});

	it('every page is found by an index', async () => {
		const { env, open } = setup(20);
		await open();
		env.SEARCH_DB.trace = [];
		const cursor = `&cursor=${encodeURIComponent(`${at(15)}~${id(15)}`)}`;
		for (const query of ['?status=all', '?status=open', '?status=skipped']) for (const more of ['', cursor]) await open(query + more);
		const pages = env.SEARCH_DB.trace.filter((q: any) => q.sql.includes('ORDER BY'));
		assert.equal(pages.length, 6);
		for (const q of pages) {
			const plan = env.SEARCH_DB.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map((r: any) => r.detail).join('\n');
			assert.match(plan, /upload_reaper_items USING INDEX idx_upload_reaper_items_/, q.sql);
			assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER/, q.sql);
		}
	});
});
