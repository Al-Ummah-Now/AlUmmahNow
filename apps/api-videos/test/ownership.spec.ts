import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyOwnershipModeration, invalidateOwnership, ownershipTombstone, ownershipUpsertStatement, projectOwnership, syncOwnership } from '@al-ummah/shared-types';
import { withSearchSync } from '../src/lib/search/sync';
import {
	channelTotalsFromIndex,
	hasCompleteMarker,
	healDirtyOwnership,
	isOwnershipComplete,
	ownedChannelIds,
	reconcileOwnershipIndex,
	runOwnershipPass,
	scheduleOwnershipHeal,
	withOwnershipLease,
} from '../src/lib/search/ownership';
import { ChannelsList } from '../src/endpoints/channel/channelList';
import { ChannelVideosList } from '../src/endpoints/channel/channelVideosList';
import { ChannelShortsList } from '../src/endpoints/channel/channelShortsList';
import { ChannelPlaylistsList } from '../src/endpoints/channel/channelPlaylistsList';
import { ChannelLiveList } from '../src/endpoints/channel/channelLiveList';
import { ChannelFetch } from '../src/endpoints/channel/channelFetch';
import { ChannelAbout } from '../src/endpoints/channel/channelHandle';
import { VideoSearch } from '../src/endpoints/video/videoSearch';
import { OwnershipBackfillPost } from '../src/endpoints/search/searchBackfill';
import { AnalyticsChannelGet, AnalyticsSummaryGet } from '../src/endpoints/analytics/analyticsOwner';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, drainJobs, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { MessageType } from '../src/lib/queue';

const NOW = Date.parse('2026-11-06T12:00:00.000Z');

function channel(id: string, overrides: Record<string, unknown> = {}) {
	return { id, name: `Channel ${id}`, userId: 'owner', dateCreated: '2026-01-01T00:00:00.000Z', subscribers: [], ...overrides };
}

function rows(db: SqliteD1, kind: string) {
	return db.db.prepare('SELECT * FROM content_ownership WHERE kind = ? ORDER BY id').all(kind) as Array<Record<string, any>>;
}

/** Wrapped env (writes go through the R2 wrapper) over fresh in-memory buckets. */
function ownershipEnv(initial: { videos?: Record<string, unknown>; channels?: Record<string, unknown> } = {}) {
	const db = new SqliteD1();
	const pending: Promise<unknown>[] = [];
	const raw = {
		SEARCH_DB: db,
		videos: new MemoryBucket(initial.videos),
		channels: new MemoryBucket(initial.channels),
		playlists: new MemoryBucket(),
		community_posts: new MemoryBucket(),
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: new JobsQueue(),
	};
	const env = withSearchSync(raw, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } });
	return { db, raw, env, flush: () => Promise.all(pending) };
}

/** A channel set large enough that the R2 scan needs several pages. */
function populated() {
	const channels: Record<string, unknown> = {};
	const videos: Record<string, unknown> = {};
	for (let i = 0; i < 250; i++) {
		const id = `ch${String(i).padStart(3, '0')}`;
		channels[id] = channel(id, { userId: `user${i % 50}` });
	}
	channels.mine1 = channel('mine1');
	channels.mine2 = channel('mine2', { isPrivate: true });
	channels.mine3 = channel('mine3', { isDeleted: true });
	channels.empty = channel('empty', { userId: 'someone' });
	for (let i = 0; i < 300; i++) {
		const id = `v${String(i).padStart(3, '0')}`;
		videos[id] = videoFixture({ id, title: `Video ${i}`, channelId: `ch${String(i % 250).padStart(3, '0')}`, duration: 600, views: i });
	}
	const own = [
		videoFixture({ id: 'm-a', title: 'Tafsir one', channelId: 'mine1', duration: 900, views: 5, dateCreated: '2026-03-01T00:00:00.000Z' }),
		videoFixture({ id: 'm-b', title: 'Tafsir two', channelId: 'mine1', duration: 900, views: 50, dateCreated: '2026-02-01T00:00:00.000Z' }),
		videoFixture({ id: 'm-c', title: 'Private tafsir', channelId: 'mine1', duration: 900, views: 7, isPublic: false, dateCreated: '2026-04-01T00:00:00.000Z' }),
		videoFixture({ id: 'm-d', title: 'Short clip', channelId: 'mine1', duration: 30, width: 1080, height: 1920, views: 1000 }),
		videoFixture({ id: 'm-e', title: 'Hidden', channelId: 'mine1', duration: 900, views: 9, isHidden: true }),
		videoFixture({ id: 'm-f', title: 'Scheduled', channelId: 'mine1', duration: 900, views: 3, isPublic: false, scheduledPublishStatus: 'scheduled', dateCreated: '2026-05-01T00:00:00.000Z' }),
		videoFixture({ id: 'm-g', title: 'Processing', channelId: 'mine1', duration: 900, views: 0, uploadStatus: 'processing', dateCreated: '2026-01-15T00:00:00.000Z' }),
	];
	for (const v of own) videos[v.id] = v;
	return { channels, videos };
}

async function completeIndex(env: Record<string, unknown>) {
	await runOwnershipPass(env as never, 'channel', { maxPages: 50 });
	await runOwnershipPass(env as never, 'video', { maxPages: 50 });
}

describe('ownership projection', () => {
	it('keeps private, hidden, deleted and scheduled items with their flags', () => {
		const video = projectOwnership('video', 'v1', videoFixture({ id: 'v1', isPublic: false, isHidden: true, scheduledPublishStatus: 'scheduled', duration: '45', views: 12 }))!;
		assert.equal(video.ownerId, 'owner');
		assert.equal(video.channelId, 'owner-ch');
		assert.equal(video.isPublic, false);
		assert.equal(video.isHidden, true);
		assert.equal(video.scheduleStatus, 'scheduled');
		assert.equal(video.duration, 45);
		assert.equal(video.views, 12);
		assert.equal(video.createdAt, Date.parse('2026-01-01T00:00:00.000Z'));

		const ch = projectOwnership('channel', 'c1', channel('c1', { isPrivate: true, isDeleted: true }))!;
		assert.equal(ch.isPublic, false);
		assert.equal(ch.isDeleted, true);
		assert.equal(ch.channelId, 'c1');
	});

	it('ignores internal records and JSON that is not the keyed entity', () => {
		assert.equal(projectOwnership('video', 'index:recent-videos', { id: 'index:recent-videos' }), null);
		assert.equal(projectOwnership('video', 'v1', { id: 'other' }), null);
		assert.equal(projectOwnership('channel', 'c1', null), null);
	});
});

describe('ownership index sync on R2 writes', () => {
	it('writes rows inline (before the put resolves) for every visibility state and removes them on delete', async () => {
		const { db, env } = ownershipEnv();
		await env.channels.put('c1', JSON.stringify(channel('c1', { isPrivate: true })));
		await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'c1', isPublic: false })));
		// No flush: ownership rows must already be there.
		assert.equal(rows(db, 'channel')[0].owner_id, 'owner');
		assert.equal(rows(db, 'channel')[0].is_public, 0);
		assert.equal(rows(db, 'video')[0].channel_id, 'c1');
		assert.equal(rows(db, 'video')[0].is_public, 0);

		await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'c1', views: 42, isDeleted: true })));
		assert.equal(rows(db, 'video')[0].views, 42);
		assert.equal(rows(db, 'video')[0].is_deleted, 1);

		await env.videos.delete('v1');
		await env.channels.delete(['c1']);
		assert.equal(db.count('content_ownership'), 0);
	});

	it('ignores internal keys and nested records', async () => {
		const { db, env } = ownershipEnv();
		await env.videos.put('index:recent-videos', JSON.stringify({ id: 'index:recent-videos', items: [] }));
		await env.channels.put('subscriptions/u1', JSON.stringify({ id: 'x' }));
		assert.equal(db.count('content_ownership'), 0);
	});

	it('records a write D1 rejects for the repair job and keeps the index complete', async () => {
		const { db, raw, env, flush } = ownershipEnv();
		await env.channels.put('c1', JSON.stringify(channel('c1')));
		await runOwnershipPass(raw as never, 'channel');
		assert.equal(await isOwnershipComplete(db, 'channel'), true);

		db.db.exec('ALTER TABLE content_ownership RENAME TO content_ownership_away');
		await env.channels.put('c2', JSON.stringify(channel('c2')));
		assert.ok(raw.channels.read('c2'), 'the R2 write still happened');
		db.db.exec('ALTER TABLE content_ownership_away RENAME TO content_ownership');
		await flush();
		assert.equal(await isOwnershipComplete(db, 'channel'), true, 'readers keep using the index for every other channel');
		const repair = { ...(db.db.prepare('SELECT entity, id, r2_key, reason, status FROM index_repairs').get() as object) };
		assert.deepEqual(repair, { entity: 'channel', id: 'c2', r2_key: 'c2', reason: 'ownership-write', status: 'pending' });
		assert.equal(raw.queue.messages.filter((m: any) => m.type === MessageType.SearchIndexSync).length, 0, 'recorded, so not also sent to the processor');
		// The repair job (started by the failure) rewrites the one row from R2
		assert.equal(raw.ADMIN_JOBS_QUEUE.sent.length, 1);
		await drainJobs(raw as never);
		assert.deepEqual(rows(db, 'channel').map(r => r.id), ['c1', 'c2']);
		assert.equal(db.count('index_repairs'), 0);
	});

	it('hands the write to the processor when D1 refuses the repair record too', async () => {
		const { db, raw, env, flush } = ownershipEnv();
		await env.channels.put('c1', JSON.stringify(channel('c1')));
		await runOwnershipPass(raw as never, 'channel');
		db.db.exec('ALTER TABLE content_ownership RENAME TO content_ownership_away');
		db.db.exec('ALTER TABLE index_repairs RENAME TO index_repairs_away');
		await env.channels.put('c2', JSON.stringify(channel('c2')));
		db.db.exec('ALTER TABLE content_ownership_away RENAME TO content_ownership');
		db.db.exec('ALTER TABLE index_repairs_away RENAME TO index_repairs');
		await flush();
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
		const queued = raw.queue.messages.filter((m: any) => m.type === MessageType.SearchIndexSync);
		assert.equal(queued.length, 1);
		assert.deepEqual({ entity: queued[0].payload.entity, id: queued[0].payload.id, name: queued[0].payload.object.name }, { entity: 'channel', id: 'c2', name: channel('c2').name });
		assert.ok(queued[0].payload.version > 0, 'with the version, so the processor applies it in order');
	});

	it('tells the processor to read a video, whose record may be too long for a message; a deleted one is sent as gone', async () => {
		const { db, raw, env, flush } = ownershipEnv();
		db.db.exec('ALTER TABLE content_ownership RENAME TO content_ownership_away');
		db.db.exec('ALTER TABLE index_repairs RENAME TO index_repairs_away');
		await env.videos.put('v1', JSON.stringify({ id: 'v1', title: 'x', comments: [{ text: 'word '.repeat(40_000) }] }));
		await env.videos.delete('v1');
		await flush();
		const sent = raw.queue.messages.filter((m: any) => m.type === MessageType.SearchIndexSync).map((m: any) => m.payload);
		assert.ok(sent.length >= 2 && sent.every((p: any) => p.version > 0 && JSON.stringify(p).length < 200), JSON.stringify(sent).slice(0, 500));
		const [written, gone] = [sent.filter((p: any) => 'readKey' in p), sent.filter((p: any) => 'id' in p)];
		assert.deepEqual(new Set(written.map((p: any) => p.readKey)), new Set(['v1']));
		assert.ok(gone.length && gone.every((p: any) => p.id === 'v1' && p.object === null));
	});

	it('never marks the index incomplete, even when the write cannot be queued at all', async () => {
		const { db, raw, env, flush } = ownershipEnv();
		await env.channels.put('c1', JSON.stringify(channel('c1')));
		await runOwnershipPass(raw as never, 'channel');
		raw.queue.send = async () => { throw new Error('queue unavailable'); };
		db.db.exec('ALTER TABLE content_ownership RENAME TO content_ownership_away');
		db.db.exec('ALTER TABLE index_repairs RENAME TO index_repairs_away');
		await env.channels.put('c2', JSON.stringify(channel('c2')));
		db.db.exec('ALTER TABLE content_ownership_away RENAME TO content_ownership');
		db.db.exec('ALTER TABLE index_repairs_away RENAME TO index_repairs');
		await flush();
		// Logged as lost (alert); the next reconcile pass rewrites it. Other readers are unaffected.
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
		await runOwnershipPass(raw as never, 'channel');
		assert.deepEqual(rows(db, 'channel').map(r => r.id), ['c1', 'c2']);
	});

	it('a failed search-row write is queued for repair, not only logged', async () => {
		const { db, raw, env, flush } = ownershipEnv();
		db.db.exec('ALTER TABLE search_videos RENAME TO search_videos_away');
		await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', uploadStatus: 'ready' })));
		await flush();
		db.db.exec('ALTER TABLE search_videos_away RENAME TO search_videos');
		const repair = { ...(db.db.prepare('SELECT entity, id, reason FROM index_repairs').get() as object) };
		assert.deepEqual(repair, { entity: 'video', id: 'v1', reason: 'search-write' });
		await drainJobs(raw as never);
		assert.equal(db.count('search_videos'), 1);
		assert.equal(db.count('index_repairs'), 0);
	});
});

describe('ownership rebuild pass', () => {
	it('walks the bucket across calls, prunes rows of objects removed elsewhere and marks the kind complete', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a'), b: channel('b'), c: channel('c', { userId: 'u2' }) } });
		await syncOwnership(db, 'channel', 'gone', channel('gone'), NOW - 1000);

		const first = await runOwnershipPass(raw as never, 'channel', { maxPages: 1, pageSize: 2 });
		assert.equal(first.done, false);
		assert.equal(await isOwnershipComplete(db, 'channel'), false);
		const second = await runOwnershipPass(raw as never, 'channel', { maxPages: 1, pageSize: 2 });
		assert.equal(second.done, true);
		assert.equal(second.complete, true);
		assert.deepEqual(rows(db, 'channel').map(r => r.id), ['a', 'b', 'c']);
		assert.deepEqual(await ownedChannelIds(raw as never, 'owner'), ['a', 'b']);
	});

	it('does not mark complete when a write was lost during the pass', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a'), b: channel('b') } });
		await runOwnershipPass(raw as never, 'channel', { maxPages: 1, pageSize: 1 });
		await invalidateOwnership(db, 'channel', Date.now() + 1);
		const result = await runOwnershipPass(raw as never, 'channel', { maxPages: 5, pageSize: 1 });
		assert.equal(result.done, true);
		assert.equal(result.complete, false);
		// The next full pass starts after the failure and can be trusted.
		assert.equal((await runOwnershipPass(raw as never, 'channel', { maxPages: 5, now: () => Date.now() + 10 })).complete, true);
	});

	it('a failed write marks only its row (#859): the pass in progress still completes, the heal re-syncs the row', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a'), b: channel('b') } });
		await runOwnershipPass(raw as never, 'channel', { maxPages: 1, pageSize: 1 });
		// A write of b failed while the pass ran: before #859 this voided the whole pass, and under steady writes it never finished
		raw.channels.store.set('b', JSON.stringify(channel('b', { name: 'Renamed' })));
		await invalidateOwnership(db, 'channel', Date.now() + 1, 'b');
		const result = await runOwnershipPass(raw as never, 'channel', { maxPages: 5, pageSize: 1 });
		assert.equal(result.done, true);
		assert.equal(result.complete, true, 'the pass is not thrown away');
		assert.equal(await hasCompleteMarker(db, 'channel'), true);
		// Readers that must never serve a stale row still see the kind as incomplete until the row is re-synced
		raw.channels.store.set('b', JSON.stringify(channel('b', { name: 'Renamed again' })));
		await invalidateOwnership(db, 'channel', Date.now() + 2, 'b');
		assert.equal(await isOwnershipComplete(db, 'channel'), false);
		assert.equal(await healDirtyOwnership(raw as never, 'channel'), 1);
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
		assert.equal(rows(db, 'channel').find(r => r.id === 'b')?.admin_title, 'Renamed again', 're-read from R2, the source of truth');
	});

	it('the heal removes the row of a dirty object that is gone, and keeps a mark that fails again', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a') } });
		await runOwnershipPass(raw as never, 'channel');
		await syncOwnership(db, 'channel', 'z', channel('z'), NOW);
		await invalidateOwnership(db, 'channel', Date.now(), 'z');
		assert.equal(await healDirtyOwnership(raw as never, 'channel'), 1);
		assert.deepEqual(rows(db, 'channel').map(r => r.id), ['a']);

		await invalidateOwnership(db, 'channel', Date.now(), 'a');
		const get = raw.channels.get.bind(raw.channels);
		raw.channels.get = async () => { throw new Error('R2 unavailable'); };
		assert.equal(await healDirtyOwnership(raw as never, 'channel'), 0);
		assert.equal(await isOwnershipComplete(db, 'channel'), false, 'the mark stays for the next heal');
		raw.channels.get = get;
		assert.equal(await healDirtyOwnership(raw as never, 'channel'), 1);
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
	});

	it('a rebuild job step drains dirty marks left by older workers', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a') } });
		await runOwnershipPass(raw as never, 'channel');
		raw.channels.store.set('a', JSON.stringify(channel('a', { name: 'Fresh' })));
		await invalidateOwnership(db, 'channel', Date.now(), 'a');
		assert.equal(await isOwnershipComplete(db, 'channel'), false);
		await scheduleOwnershipHeal(raw as never, null, 'channel');
		await drainJobs(raw as never);
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
		assert.equal(rows(db, 'channel')[0]?.admin_title, 'Fresh');
	});

	it('runs from the daily reconcile and skips a kind whose heal is in progress', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a') }, videos: { v1: videoFixture({ id: 'v1' }) } });
		const summary = await reconcileOwnershipIndex(raw as never);
		assert.equal(summary.channel.complete, true);
		assert.equal(summary.video.complete, true);

		db.db.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES ('ownership:heal:video', 'lease', ?)").run(Date.now());
		const busy = await reconcileOwnershipIndex(raw as never);
		assert.equal(busy.video.pages, 0);
		assert.equal(busy.channel.pages, 1);
	});

	it('a heal queues one rebuild job and reads nothing from R2 in the request', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a') } });
		const tasks: Promise<unknown>[] = [];
		scheduleOwnershipHeal(raw as never, p => tasks.push(p), 'channel');
		scheduleOwnershipHeal(raw as never, p => tasks.push(p), 'channel');
		await Promise.all(tasks);
		assert.equal(raw.channels.calls, 0, 'no bucket work inside the request');
		assert.equal(raw.ADMIN_JOBS_QUEUE.sent.length, 1, 'concurrent fallbacks queue one job');
		assert.equal(await isOwnershipComplete(db, 'channel'), false);
		await drainJobs(raw as never);
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
	});

	it('an object deleted while its page ran is a delete, not a skip: the pass still marks the kind complete', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a'), b: channel('b'), c: channel('c') } });
		const get = raw.channels.get.bind(raw.channels);
		raw.channels.get = async (key: string) => {
			const copy = await get(key);
			if (key === 'b') {
				// The owner deletes b after the pass read it and before the pass wrote its row
				raw.channels.store.delete('b');
				db.db.prepare('INSERT INTO search_tombstones (entity, id, version) VALUES (?, ?, ?)').run(ownershipTombstone('channel'), 'b', Date.now() + 60_000);
			}
			return copy;
		};
		const result = await runOwnershipPass(raw as never, 'channel', { maxPages: 5 });
		assert.equal(result.done, true);
		assert.equal(result.drift, null);
		assert.equal(result.complete, true);
		assert.deepEqual(rows(db, 'channel').map(r => r.id), ['a', 'c']);
	});

	it('a step that fails partway keeps the pages it finished', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a'), b: channel('b'), c: channel('c') } });
		const list = raw.channels.list.bind(raw.channels);
		let lists = 0;
		raw.channels.list = async (options?: never) => {
			if (++lists === 3) throw new Error('D1_ERROR: D1 DB is overloaded');
			return list(options);
		};
		await assert.rejects(runOwnershipPass(raw as never, 'channel', { maxPages: 5, pageSize: 1 }));
		const saved = JSON.parse((db.db.prepare("SELECT value FROM search_meta WHERE key = 'ownership:sweep:channel'").get() as { value: string }).value);
		assert.equal(saved.stored, 2, 'a and b are not walked again');
		const rest = await runOwnershipPass(raw as never, 'channel', { maxPages: 5, pageSize: 1 });
		assert.equal(rest.pages, 1);
		assert.equal(rest.complete, true);
	});

	it('a finishing pass releases only its own lease, never one taken after it', async () => {
		const { db, raw } = ownershipEnv({ channels: { a: channel('a') } });
		await withOwnershipLease(raw as never, 'channel', async () => {
			// While this pass runs, its lease is replaced (it overran, or an operator holds the index)
			db.db.prepare("UPDATE search_meta SET updated_at = ? WHERE key = 'ownership:heal:channel'").run(Date.now() + 3_600_000);
		});
		assert.ok(db.db.prepare("SELECT 1 FROM search_meta WHERE key = 'ownership:heal:channel'").get(), 'the newer lease survives');
	});

	it('applies moderation made outside api-videos', async () => {
		const { db } = ownershipEnv();
		await syncOwnership(db, 'video', 'v1', videoFixture({ id: 'v1' }));
		await applyOwnershipModeration(db, 'video', 'v1', { hidden: true, deleted: true });
		assert.equal(rows(db, 'video')[0].is_hidden, 1);
		assert.equal(rows(db, 'video')[0].is_deleted, 1);
	});

	it('POST /internal/search/ownership-backfill advances the pass', async () => {
		const { db, raw } = ownershipEnv({ videos: { v1: videoFixture({ id: 'v1' }) } });
		const app = buildApp(r => r.post('/internal/search/ownership-backfill', OwnershipBackfillPost));
		const res = await app.request('/internal/search/ownership-backfill?entity=video&pages=2', { method: 'POST' }, raw);
		assert.equal(res.status, 200);
		const body = await res.json() as any;
		assert.equal(body.done, true);
		assert.equal(body.complete, true);
		assert.equal(await isOwnershipComplete(db, 'video'), true);
		assert.equal((await app.request('/internal/search/ownership-backfill?entity=video', { method: 'POST' }, { ...raw, SEARCH_DB: undefined })).status, 503);
	});
});

describe('endpoints served from the ownership index', () => {
	/** Same data twice: one env without SEARCH_DB (old scan path) and one with a complete index. */
	async function pair() {
		const data = populated();
		const scan = { videos: new MemoryBucket(data.videos), channels: new MemoryBucket(data.channels), queue: new MemoryQueue() };
		const indexed = ownershipEnv(data);
		await completeIndex(indexed.raw);
		indexed.raw.videos.calls = 0;
		indexed.raw.channels.calls = 0;
		indexed.db.queries = 0;
		return { scan, indexed: indexed.raw, db: indexed.db };
	}

	it('GET /api/channels ("mine") returns the same channels with O(user channels) reads', async () => {
		const { scan, indexed, db } = await pair();
		const app = buildApp(r => r.get('/api/channels', ChannelsList), { userId: 'owner' });
		const before = await (await app.request('/api/channels?limit=100', {}, scan)).json() as any;
		const after = await (await app.request('/api/channels?limit=100', {}, indexed)).json() as any;
		// videosCount differs on purpose: the index counts the channel's public
		// published videos, the scan path keeps the stored (never updated) array
		const strip = (body: any) => ({ ...body, data: body.data.map(({ videosCount: _v, ...rest }: any) => rest) });
		assert.deepEqual(strip(after), strip(before));
		assert.deepEqual(after.data.map((c: any) => c.id), ['mine1', 'mine2']);
		const requestQueries = db.queries;
		for (const channel of after.data) {
			const totals = await channelTotalsFromIndex(indexed as never, channel.id);
			assert.equal(channel.videosCount, totals?.videosCount, `${channel.id} count from the index`);
		}
		assert.ok(scan.channels.calls > 250, `scan read ${scan.channels.calls} objects`);
		assert.equal(indexed.channels.calls, 2, 'one GET per owned, non-deleted channel; no list');
		assert.equal(requestQueries, 4, 'completeness check + id lookup + video completeness + one count query');
	});

	it('GET /api/channels ("mine") falls back to the scan and heals while the index is incomplete', async () => {
		const data = populated();
		const { raw, db } = ownershipEnv(data);
		const app = buildApp(r => r.get('/api/channels', ChannelsList), { userId: 'owner' });
		const background: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => { background.push(p); }, passThroughOnException: () => undefined };
		const res = await app.request('/api/channels?limit=100', {}, raw, ctx as never);
		assert.deepEqual(((await res.json()) as any).data.map((c: any) => c.id), ['mine1', 'mine2']);
		assert.equal(background.length, 1, 'the fallback scheduled a heal');
		await Promise.all(background);
		assert.equal(raw.ADMIN_JOBS_QUEUE.sent.length, 1, 'the heal is a queued job');
		await drainJobs(raw as never);
		assert.equal(await isOwnershipComplete(db, 'channel'), true);
		assert.deepEqual(await ownedChannelIds(raw as never, 'owner'), ['mine1', 'mine2']);
	});

	it('GET /api/channels/:id/videos pages from the index with the same filters', async () => {
		const { scan, indexed } = await pair();
		const owner = buildApp(r => r.get('/api/channels/:id/videos', ChannelVideosList), { userId: 'owner' });
		const visitor = buildApp(r => r.get('/api/channels/:id/videos', ChannelVideosList), null);

		for (const sort of ['latest', 'popular', 'oldest']) {
			const before = await (await owner.request(`/api/channels/mine1/videos?limit=12&sort=${sort}`, {}, scan)).json() as any;
			const after = await (await owner.request(`/api/channels/mine1/videos?limit=12&sort=${sort}`, {}, indexed)).json() as any;
			assert.deepEqual(after.data.map((v: any) => v.id), before.data.map((v: any) => v.id), sort);
			assert.deepEqual(after.data, before.data);
		}
		const publicView = await (await visitor.request('/api/channels/mine1/videos?limit=12', {}, indexed)).json() as any;
		// m-g is still processing: listed to its owner only (no playlist yet)
		assert.deepEqual(publicView.data.map((v: any) => v.id), ['m-a', 'm-b']);

		const page1 = await (await owner.request('/api/channels/mine1/videos?limit=2', {}, indexed)).json() as any;
		assert.deepEqual(page1.data.map((v: any) => v.id), ['m-f', 'm-c']);
		assert.match(page1.cursor, /^ks:/, 'keyset cursor (sort key and id of the last row)');
		const page2 = await (await owner.request(`/api/channels/mine1/videos?limit=2&cursor=${page1.cursor}`, {}, indexed)).json() as any;
		assert.deepEqual(page2.data.map((v: any) => v.id), ['m-a', 'm-b']);
		const page3 = await (await owner.request(`/api/channels/mine1/videos?limit=2&cursor=${page2.cursor}`, {}, indexed)).json() as any;
		assert.deepEqual(page3.data.map((v: any) => v.id), ['m-g']);
		assert.equal(page3.cursor, '');
	});

	it('GET /api/channels/:id/videos for a channel with no videos reads no video objects', async () => {
		const { indexed } = await pair();
		const app = buildApp(r => r.get('/api/channels/:id/videos', ChannelVideosList), null);
		const body = await (await app.request('/api/channels/empty/videos', {}, indexed)).json() as any;
		assert.deepEqual(body.data, []);
		assert.equal(indexed.videos.calls, 0);
	});

	/** Shorts and streams whose keys sort after the first bucket slice (the #296 repro). */
	async function lateKeys() {
		const data = populated();
		const late = [
			videoFixture({ id: 'zz-short-new', title: 'New short', channelId: 'mine1', duration: 6, width: 1080, height: 1920, views: 2, dateCreated: '2026-06-01T00:00:00.000Z' }),
			videoFixture({ id: 'zz-short-old', title: 'Old short', channelId: 'mine1', duration: 45, width: 1080, height: 1920, views: 90, dateCreated: '2026-01-02T00:00:00.000Z' }),
			videoFixture({ id: 'zz-short-private', title: 'Private short', channelId: 'mine1', duration: 20, width: 1080, height: 1920, isPublic: false }),
			videoFixture({ id: 'zz-short-hidden', title: 'Hidden short', channelId: 'mine1', duration: 20, width: 1080, height: 1920, isHidden: true }),
			videoFixture({ id: 'zz-short-live', title: 'Short live', channelId: 'mine1', duration: 20, width: 1080, height: 1920, isLive: true, dateCreated: '2026-07-01T00:00:00.000Z' }),
			videoFixture({ id: 'zz-no-duration', title: 'Unknown length', channelId: 'mine1' }),
			// Under 3 min but landscape: a video, not a Short (shared rule)
			videoFixture({ id: 'zz-landscape-2min', title: 'Landscape clip', channelId: 'mine1', duration: 120, width: 1920, height: 1080 }),
			// Vertical and short, but the uploader chose "Upload as video"
			videoFixture({ id: 'zz-vertical-as-video', title: 'Vertical as video', channelId: 'mine1', duration: 60, width: 1080, height: 1920, format: 'video' }),
		];
		for (const v of late) data.videos[v.id] = v;
		const scan = { videos: new MemoryBucket(data.videos), channels: new MemoryBucket(data.channels), queue: new MemoryQueue() };
		const indexed = ownershipEnv(data);
		await completeIndex(indexed.raw);
		return { scan, indexed: indexed.raw };
	}

	it('GET /api/channels/:id/shorts finds shorts outside the first bucket slice (#296)', async () => {
		const { scan, indexed } = await lateKeys();
		const visitor = buildApp(r => r.get('/api/channels/:id/shorts', ChannelShortsList), null);
		const owner = buildApp(r => r.get('/api/channels/:id/shorts', ChannelShortsList), { userId: 'owner' });

		const scanned = await (await visitor.request('/api/channels/mine1/shorts', {}, scan)).json() as any;
		assert.deepEqual(scanned.data.map((v: any) => v.id), ['m-d'], 'the old bucket slice misses the late shorts');

		const latest = await (await visitor.request('/api/channels/mine1/shorts', {}, indexed)).json() as any;
		assert.deepEqual(latest.data.map((v: any) => v.id), ['zz-short-new', 'zz-short-old', 'm-d']);
		assert.equal(latest.data[0].channelName, 'Channel mine1');
		const popular = await (await visitor.request('/api/channels/mine1/shorts?sort=popular', {}, indexed)).json() as any;
		assert.deepEqual(popular.data.map((v: any) => v.id), ['m-d', 'zz-short-old', 'zz-short-new']);
		const mine = await (await owner.request('/api/channels/mine1/shorts', {}, indexed)).json() as any;
		assert.ok(mine.data.some((v: any) => v.id === 'zz-short-private'), 'the owner sees private shorts');

		const page1 = await (await visitor.request('/api/channels/mine1/shorts?limit=2', {}, indexed)).json() as any;
		assert.deepEqual(page1.data.map((v: any) => v.id), ['zz-short-new', 'zz-short-old']);
		const page2 = await (await visitor.request(`/api/channels/mine1/shorts?limit=2&cursor=${page1.cursor}`, {}, indexed)).json() as any;
		assert.deepEqual(page2.data.map((v: any) => v.id), ['m-d']);
		assert.equal(page2.cursor, '');
	});

	it('Videos and Shorts tabs split by the shared rule: shape, length and the uploader choice', async () => {
		const { scan, indexed } = await lateKeys();
		const app = buildApp(r => { r.get('/api/channels/:id/videos', ChannelVideosList); r.get('/api/channels/:id/shorts', ChannelShortsList); }, null);
		const ids = async (tab: string, e: unknown) =>
			((await (await app.request(`/api/channels/mine1/${tab}?limit=50`, {}, e as never)).json()) as any).data.map((v: any) => v.id) as string[];
		const videos = await ids('videos', indexed);
		const shorts = await ids('shorts', indexed);
		assert.ok(videos.includes('zz-landscape-2min'), 'a 2-minute landscape video is a video');
		assert.ok(videos.includes('zz-vertical-as-video'), '"Upload as video" wins over a vertical 1-minute clip');
		assert.ok(videos.includes('zz-no-duration'), 'unknown length: a video until detected');
		for (const id of ['zz-short-new', 'zz-short-old', 'm-d']) {
			assert.ok(shorts.includes(id), `${id} is a Short`);
			assert.ok(!videos.includes(id), `${id} is not under Videos`);
		}
		for (const id of ['zz-landscape-2min', 'zz-vertical-as-video', 'zz-no-duration']) assert.ok(!shorts.includes(id), `${id} is not a Short`);
		// The R2 scan fallback applies the same rule as the index
		const scanned = await ids('videos', scan);
		assert.ok(!scanned.includes('m-d'), 'scan: the vertical 30 s clip is a Short');
	});

	it('GET /api/channels/:id/shorts and /live 404 for deleted and (to others) private channels', async () => {
		const { indexed } = await lateKeys();
		const visitor = buildApp(r => { r.get('/api/channels/:id/shorts', ChannelShortsList); r.get('/api/channels/:id/live', ChannelLiveList); }, null);
		const owner = buildApp(r => { r.get('/api/channels/:id/shorts', ChannelShortsList); r.get('/api/channels/:id/live', ChannelLiveList); }, { userId: 'owner' });
		for (const tab of ['shorts', 'live']) {
			assert.equal((await visitor.request(`/api/channels/mine3/${tab}`, {}, indexed)).status, 404, `${tab}: deleted`);
			assert.equal((await visitor.request(`/api/channels/mine2/${tab}`, {}, indexed)).status, 404, `${tab}: private`);
			assert.equal((await owner.request(`/api/channels/mine2/${tab}`, {}, indexed)).status, 200, `${tab}: private, owner`);
		}
	});

	it('a clip that carries the old isLive flag is on the Videos tab: the Live tab holds streams', async () => {
		const { indexed } = await lateKeys();
		const app = buildApp(r => { r.get('/api/channels/:id/live', ChannelLiveList); r.get('/api/channels/:id/videos', ChannelVideosList); }, null);
		const body = await (await app.request('/api/channels/mine1/live', {}, indexed)).json() as any;
		assert.deepEqual(body.data, []);
		const videos = await (await app.request('/api/channels/mine1/videos?limit=50', {}, indexed)).json() as any;
		assert.ok(videos.data.some((v: any) => v.id === 'zz-short-live'));
	});

	it('GET /api/channels/:id counts videos from the index, not channel.videos', async () => {
		const { indexed } = await lateKeys();
		const app = buildApp(r => r.get('/api/channels/:id', ChannelFetch), null);
		const body = await (await app.request('/api/channels/mine1', {}, indexed)).json() as any;
		const view = body.result ?? body;
		// m-a, m-b, m-d + zz-short-new, zz-short-old, zz-short-live, zz-no-duration, zz-landscape-2min, zz-vertical-as-video;
		// m-g is still processing, so it is not counted until it is ready
		assert.equal(view.videosCount, 9);
	});

	it('GET /api/channels/:id/about totals match the scan without reading the videos bucket', async () => {
		const { scan, indexed, db } = await pair();
		const app = buildApp(r => r.get('/api/channels/:id/about', ChannelAbout), null);
		const before = await (await app.request('/api/channels/mine1/about', {}, scan)).json() as any;
		const after = await (await app.request('/api/channels/mine1/about', {}, indexed)).json() as any;
		// The scan fallback reads at most FALLBACK_SCAN_OBJECTS and says its totals may be partial (AV-16)
		assert.equal(before.result.statsPartial, true);
		assert.deepEqual({ ...after, result: { ...after.result, statsPartial: true } }, before);
		assert.equal(after.result.videosCount, 3, 'm-a, m-b and m-d (short) count; m-g (processing), private, hidden and scheduled do not');
		assert.equal(after.result.totalViews, 1055);
		assert.equal(after.result.statsPartial, false);
		assert.equal(indexed.videos.calls, 0);
		assert.equal(db.queries, 2);
		assert.deepEqual(await channelTotalsFromIndex(indexed as never, 'nope'), { totalViews: 0, videosCount: 0, partial: false });
	});

	it('GET /api/videos/search?channelIds= loads only the channels’ videos and returns the same results', async () => {
		const { scan, indexed } = await pair();
		const app = buildApp(r => r.get('/api/videos/search', VideoSearch), { userId: 'owner' });
		for (const query of ['channelIds=mine1', 'channelIds=mine1,ch001&sort=views', 'channelIds=mine1&q=tafsir', 'channelIds=mine1&isOwner=true&scheduleFilter=scheduled', 'channelIds=empty']) {
			const before = await (await app.request(`/api/videos/search?${query}`, {}, scan)).json() as any;
			const after = await (await app.request(`/api/videos/search?${query}`, {}, indexed)).json() as any;
			delete before.searchTime;
			delete after.searchTime;
			assert.deepEqual(after, before, query);
		}
		assert.ok(indexed.videos.calls < 60, `index path read ${indexed.videos.calls} video objects`);
	});

	it('GET /api/analytics/summary and /channels/:id read only the owner’s objects and return the same totals', async () => {
		const { scan, indexed } = await pair();
		const app = buildApp(r => {
			r.get('/api/analytics/summary', AnalyticsSummaryGet);
			r.get('/api/analytics/channels/:channelId', AnalyticsChannelGet);
		}, { userId: 'owner' });
		for (const path of ['/api/analytics/summary', '/api/analytics/summary?channelId=mine1', '/api/analytics/channels/mine1']) {
			const before = await (await app.request(path, {}, scan)).json() as any;
			const after = await (await app.request(path, {}, indexed)).json() as any;
			assert.deepEqual(after, before, path);
			assert.equal(after.totalVideos, 7, `${path}: hidden, private, scheduled and processing videos count for the owner`);
		}
		assert.ok(scan.videos.calls > 300, `scan read ${scan.videos.calls} video objects`);
		assert.equal(indexed.videos.calls, 7, 'one GET per owned video for the overview; one channel\'s requests use the tallies the index pass kept; no list');
		assert.equal(indexed.channels.calls, 2 + 1 + 1, 'the overview reads each owned channel, one channel\'s requests only that one; no list');
	});
});

describe('owner lookups and the D1 planner', () => {
	it('send no ORDER BY id (D1 then scanned every row of the kind, #859) and still answer in key order', async () => {
		const { db, raw } = ownershipEnv({ channels: { c: channel('c'), a: channel('a'), b: channel('b', { userId: 'u2' }), d: channel('d') } });
		await runOwnershipPass(raw as never, 'channel');
		const seen: string[] = [];
		const prepare = db.prepare.bind(db);
		(db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
			seen.push(sql);
			return prepare(sql);
		};
		assert.deepEqual(await ownedChannelIds(raw as never, 'owner'), ['a', 'c', 'd']);
		const lookup = seen.filter((sql) => /owner_id = \?/.test(sql));
		assert.ok(lookup.length > 0);
		for (const sql of lookup) assert.doesNotMatch(sql, /ORDER BY id/);
	});
});

describe('ownership upsert write cost', () => {
	it('an unchanged row at the same version is not rewritten (a pass re-reading it); a newer version always is; an older one never', async () => {
		const db = new SqliteD1();
		const row = projectOwnership('channel', 'c1', channel('c1'))!;
		// 1 when the row was written: `changes` itself counts what the table's triggers write too
		const write = async (r: typeof row, version: number) =>
			Number(((await ownershipUpsertStatement(db as never, r, NOW, version).run()) as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0 ? 1 : 0;
		assert.equal(await write(row, 100), 1, 'first write inserts');
		// QA 2026-11-11: every pass rewrote every unchanged row and its index entries (442k row writes an hour)
		assert.equal(await write(row, 100), 0, 'same data, same version: nothing written');
		assert.equal(await write(row, 200), 1, 'same data, newer version: the version moves forward');
		const renamed = projectOwnership('channel', 'c1', channel('c1', { name: 'Older name' }))!;
		assert.equal(await write(renamed, 150), 0, 'an older snapshot never overwrites a newer one, even with different data');
		assert.equal(rows(db, 'channel')[0].source_version, 200);
		const newer = projectOwnership('channel', 'c1', channel('c1', { name: 'New name' }))!;
		assert.equal(await write(newer, 200), 1, 'changed data at the same version is written');
		assert.equal(rows(db, 'channel')[0].admin_title, 'New name');
	});
});



describe('channel tab permissions', () => {
	it('lists private items by current role on the video and playlist tabs, with and without the index', async () => {
		const members = [{ userId: 'admin', role: 'admin' }, { userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' }];
		const kinds = { videos: { duration: 900 }, shorts: { format: 'short' } };
		const videoStates = {
			public: {}, private: { isPublic: false },
			scheduled: { isPublic: false, scheduledPublishStatus: 'scheduled' }, processing: { uploadStatus: 'processing' },
			hidden: { isHidden: true }, deleted: { isDeleted: true },
		};
		const videos = Object.fromEntries(Object.entries(kinds).flatMap(([tab, fields]) =>
			Object.entries(videoStates).map(([state, visibility]) => {
				const id = `${tab}-${state}`;
				return [id, videoFixture({ id, userId: 'previous-owner', channelId: 'ch1', ...fields, ...visibility })];
			})));
		const { raw } = ownershipEnv({ channels: { ch1: channel('ch1', { members }) }, videos });
		for (const [state, visibility] of Object.entries({ public: {}, private: { isPublic: false }, hidden: { isHidden: true }, deleted: { isDeleted: true } })) {
			const id = `playlists-${state}`;
			await raw.playlists.put(id, JSON.stringify({ id, title: id, userId: 'previous-owner', channelId: 'ch1', dateCreated: '2026-01-01T00:00:00Z', ...visibility }));
		}
		await completeIndex(raw);
		await runOwnershipPass(raw as never, 'playlist', { maxPages: 10 });
		const scan = { ...raw, SEARCH_DB: undefined };
		const privateChannel = { ...raw, channels: new MemoryBucket({ ch1: channel('ch1', { members, isPrivate: true }) }) };

		for (const [userId, canViewPrivate] of [['owner', true], ['admin', true], ['editor', true], ['moderator', false], ['previous-owner', false], [null, false]] as const) {
			const app = buildApp(r => {
				r.get('/api/channels/:id/videos', ChannelVideosList);
				r.get('/api/channels/:id/shorts', ChannelShortsList);
				r.get('/api/channels/:id/playlists', ChannelPlaylistsList);
			}, userId ? { userId } : null);
			for (const tab of ['videos', 'shorts', 'playlists']) {
				const states = !canViewPrivate ? ['public'] : tab === 'playlists' ? ['private', 'public'] : ['private', 'processing', 'public', 'scheduled'];
				for (const env of [raw, scan]) {
					const res = await app.request(`/api/channels/ch1/${tab}`, {}, env);
					assert.equal(res.status, 200);
					const body = await res.json() as { data: Array<{ id: string }> };
					assert.deepEqual(body.data.map(v => v.id).sort(), states.map(state => `${tab}-${state}`), `${userId} / ${tab} / ${env === raw ? 'index' : 'scan'}`);
				}
				const privateRes = await app.request(`/api/channels/ch1/${tab}`, {}, privateChannel);
				assert.equal(privateRes.status, userId === 'owner' || userId === 'admin' ? 200 : 404, `${userId} / ${tab} / private channel`);
			}
		}
	});
});
