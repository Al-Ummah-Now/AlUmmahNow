/**
 * The history list and the resume feed work from R2 metadata: only the entries they return are read
 * (#244). Entries written before the metadata existed are still found.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ClearWatchHistory } from '../src/endpoints/watch-history/clear';
import { ListWatchHistory } from '../src/endpoints/watch-history/list';
import { WatchHistoryRepository, listWatchHistoryRows } from '../src/endpoints/watch-history/user-entries';
import { MemoryBucket, buildApp, videoFixture } from './helpers';

const entry = (n: number, over: Record<string, unknown> = {}) => {
	const at = new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString();
	return {
		id: `me:v${n}`, userId: 'me', videoId: `v${n}`, videoTitle: `Title ${String(99 - n).padStart(2, '0')}`, videoDuration: 600, channelId: '', channelName: 'Chan',
		firstWatchedAt: at, lastWatchedAt: at, watchCount: 1, progress: 60, completed: n % 2 === 0, percentageWatched: n, ...over,
	} as any;
};

/** Counts the entries read, and lists at most three a page as R2 may with metadata. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	override async get(key: string, ...rest: any[]) {
		this.reads.push(key);
		return (super.get as any)(key, ...rest);
	}
	override async list(options: any = {}) {
		return super.list({ ...options, limit: Math.min(options.limit ?? 1000, 3) });
	}
}

async function setup(count: number, old: number[] = []) {
	const bucket = new CountingBucket(Object.fromEntries(old.map((n) => [`me:v${n}`, entry(n)])));
	const repo = new WatchHistoryRepository(bucket as unknown as R2Bucket);
	for (let n = 0; n < count; n++) if (!old.includes(n)) await repo.putObject(`me:v${n}`, entry(n));
	await repo.putObject('other:v1', entry(1, { id: 'other:v1', userId: 'other' }));
	bucket.reads = [];
	const env = {
		watch_history: bucket,
		videos: new MemoryBucket(Object.fromEntries(Array.from({ length: count }, (_, n) => [`v${n}`, videoFixture({ id: `v${n}` })]))),
		channels: new MemoryBucket(),
		profiles: new MemoryBucket(),
	};
	const app = buildApp((r: any) => {
		r.get('/api/watch-history', ListWatchHistory);
		r.delete('/api/watch-history', ClearWatchHistory);
	}, { userId: 'me' });
	const list = async (query = '') => {
		const res = await app.request(`/api/watch-history${query}`, {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as { entries: Array<{ videoId: string }>; total: number; hasMore: boolean };
		return { ids: body.entries.map((e) => e.videoId), total: body.total, hasMore: body.hasMore };
	};
	return { bucket, env, app, list };
}

describe('watch history from the listing', () => {
	it('reads only the entries of the page, newest or oldest first', async () => {
		const { bucket, list } = await setup(10);
		assert.deepEqual(await list('?limit=2'), { ids: ['v9', 'v8'], total: 10, hasMore: true });
		assert.deepEqual(bucket.reads.sort(), ['me:v8', 'me:v9']);
		assert.deepEqual((await list('?limit=2&cursor=2')).ids, ['v7', 'v6']);
		assert.deepEqual((await list('?limit=2&sort=oldest')).ids, ['v0', 'v1']);
	});

	it('filters by completed without reading the others', async () => {
		const { bucket, list } = await setup(10);
		assert.deepEqual(await list('?limit=2&completed=true'), { ids: ['v8', 'v6'], total: 5, hasMore: true });
		assert.equal(bucket.reads.length, 2);
	});

	it('sorts by title across every entry', async () => {
		const { list } = await setup(5);
		assert.deepEqual((await list('?limit=2&sort=alphabetical')).ids, ['v4', 'v3']);
	});

	it('finds entries stored before the metadata, in their place', async () => {
		const { bucket, list } = await setup(6, [1, 4]);
		assert.deepEqual((await list('?limit=3')).ids, ['v5', 'v4', 'v3']);
		assert.deepEqual(bucket.reads.sort(), ['me:v1', 'me:v3', 'me:v4', 'me:v5'], 'the two old ones and the page, none twice');
	});

	it('a rewrite replaces the metadata with the entry', async () => {
		const { bucket } = await setup(1);
		await new WatchHistoryRepository(bucket as unknown as R2Bucket).updateObject('me:v0', (fresh) => {
			fresh.percentageWatched = 95;
			fresh.completed = true;
			fresh.lastWatchedAt = '2026-12-01T00:00:00.000Z';
		});
		assert.deepEqual(await listWatchHistoryRows(bucket as unknown as R2Bucket, 'me'), [
			{ id: 'me:v0', lastWatchedAt: '2026-12-01T00:00:00.000Z', percentageWatched: 95, completed: true },
		]);
	});

	it('clears every entry of the user across pages, and nobody else\'s', async () => {
		const { bucket, app, env } = await setup(8);
		const res = await app.request('/api/watch-history', { method: 'DELETE' }, env);
		assert.equal(((await res.json()) as any).deleted, 8);
		assert.deepEqual([...bucket.store.keys()], ['other:v1']);
		assert.deepEqual(bucket.reads, []);
	});
});
