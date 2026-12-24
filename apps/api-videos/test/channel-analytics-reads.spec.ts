/**
 * GET /api/analytics/channels/:id keeps its videos' numbers between requests (lib/videoTallies.ts):
 * the answer is the one built from the stored videos, without reading each of them every time, and
 * the caller's role is checked on the live channel before anything kept is looked up.
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncVideoViews } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { AnalyticsChannelGet, AnalyticsMetricsGet, AnalyticsSummaryGet } from '../src/endpoints/analytics/analyticsOwner';
import {
	attachSubscriberStats, buildDailySeries, buildSummary, buildTraffic, engagementRate, loadLifetimeRollupViews,
	loadOwnedChannels, loadOwnedVideos, loadRollups, parseRange, rankTopVideos, reconcileLifetimeViews, sumSeries, totalsUpdatedAt,
} from '../src/lib/analytics';
import { withSearchSync } from '../src/lib/search/sync';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { TALLY_REFRESH_READS, VIDEO_TALLY_TTL_SECONDS } from '../src/lib/videoTallies';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Record_ = Record<string, any>;

const BASE = 'https://videos.api.test';
const PATH = '/api/analytics/channels/c1';
const RANGE = 'dateFrom=2026-11-25&dateTo=2026-12-22';

/** The Cache API, with every lookup recorded. */
class KeptCache {
	entries = new Map<string, string>();
	lookups: string[] = [];
	async match(url: string) {
		this.lookups.push(url);
		const body = this.entries.get(url);
		return body === undefined ? undefined : new Response(body);
	}
	async put(url: string, response: Response) {
		this.entries.set(url, await response.text());
	}
	async delete(url: string) {
		return this.entries.delete(url);
	}
}

/** Counts the bucket's object reads; `failing` keys throw. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	failing = new Set<string>();
	async get(key: string) {
		this.reads.push(key);
		if (this.failing.has(key)) throw new Error('R2 is unavailable');
		return super.get(key);
	}
}

const realCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
const realNow = Date.now;
let cache: KeptCache;
beforeEach(() => {
	cache = new KeptCache();
	Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
});
afterEach(() => {
	Date.now = realNow;
	if (realCaches) Object.defineProperty(globalThis, 'caches', realCaches);
	else Reflect.deleteProperty(globalThis, 'caches');
});

const iso = (ms: number) => new Date(ms).toISOString();
const START = Date.UTC(2026, 11, 1, 3, 7, 9);
const within = (minutes: number) => iso(START + (minutes * 60_000) % (21 * 86_400_000));
const video = (id: string, overrides: Record_ = {}) => videoFixture({ id, title: `Talk ${id}`, channelId: 'c1', userId: 'owner', ...overrides });

/** `n` videos of the channel, some private, hidden or deleted, with missing and oddly shaped reactions. */
function library(n: number): Record_[] {
	return Array.from({ length: n }, (_, i) => video(`v${i}`, {
		// A video names whoever uploaded it; the channel decides whose it is
		userId: i % 7 ? 'owner' : 'uploader',
		views: (i * 37) % 501,
		...(i % 3 ? { titleLocalized: { ar: `حديث ${i}` }, thumbnailUrl: `https://cdn.test/${i}.jpg` } : {}),
		isPublic: i % 5 !== 0, isHidden: i % 11 === 0, isDeleted: i % 13 === 12,
		likes: i % 17 === 3 ? undefined : Array.from({ length: i % 6 }, (_, k) => ({ userId: 'secret-liker', dateCreated: k === 4 ? 'nonsense' : within(i * 97 + k * 1301) })),
		dislikes: Array.from({ length: i % 3 }, () => ({ userId: 'x' })),
		comments: Array.from({ length: i % 5 }, (_, k) => (k === 3 ? null : { id: `k${k}`, text: 'private words', isDeleted: k === 1, dateCreated: within(i * 61 + k * 907) })),
	}));
}

/** The Worker's own wiring: writes to the buckets update the index, on the real tables. */
async function setup(videos: Record_[], { complete = true } = {}) {
	const search = new SqliteD1();
	const notifications = createSqliteD1();
	const stored = new CountingBucket();
	const channels = new CountingBucket();
	const pending: Promise<unknown>[] = [];
	const env = withSearchSync({
		SEARCH_DB: search, NOTIFICATIONS_DB: notifications, videos: stored, channels, queue: new MemoryQueue(), global_settings: new MemoryBucket(),
		analytics_rollups: new MemoryBucket({ 'analytics/rollups/channel/c1/2026-11.json': { days: { '2026-11-30': { views: 3, watchTime: 40 } } } }),
	} as Record_, { waitUntil: (p: Promise<unknown>) => void pending.push(p) }) as Record_;
	const settle = async () => { while (pending.length) await pending.shift(); };

	const c1 = { id: 'c1', name: 'One', userId: 'owner', members: [{ userId: 'admin', role: 'admin' }, { userId: 'editor', role: 'editor' }] };
	for (const channel of [c1, { id: 'c2', name: 'Two', userId: 'owner' }, { id: 'gone', userId: 'owner', isDeleted: true }]) await env.channels.put(channel.id, JSON.stringify(channel));
	for (const v of videos) await env.videos.put(v.id, JSON.stringify(v));
	await settle();
	if (complete) await search.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES ('ownership:complete:v2:video','1',1), ('ownership:complete:v2:channel','1',1)").run();
	const insert = notifications.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?,?,?,?,?,?)');
	for (let d = 1; d <= 22; d++) {
		const day = `2026-12-${String(d).padStart(2, '0')}`;
		for (const [metric, dim, value] of [['views', '', d * 4], ['watch_time', '', d * 301], ['traffic', 'search', d], ['country', 'EG', d * 3]] as const) insert.run('channel', 'c1', day, metric, dim, value);
	}
	stored.reads = [];
	channels.reads = [];
	return {
		env, stored, channels, search, settle,
		/** Writes the video as the API does: the record, then its index row. */
		change: async (id: string, by: (v: Record_) => Record_) => {
			const now = JSON.parse(stored.store.get(id)!);
			await env.videos.put(id, JSON.stringify({ ...now, ...by(now) }));
			await settle();
		},
		/** The view counter's flush: the record without its version, then the views in the index. */
		countViews: async (id: string, views: number) => {
			await stored.put(id, JSON.stringify({ ...JSON.parse(stored.store.get(id)!), views }));
			await syncVideoViews(search as never, id, views);
		},
	};
}
type World = Awaited<ReturnType<typeof setup>>;

async function ask(w: World, { path = `${PATH}?${RANGE}`, userId = 'owner', origin = BASE }: { path?: string; userId?: string; origin?: string } = {}) {
	w.stored.reads = [];
	w.channels.reads = [];
	cache.lookups = [];
	const app = buildApp((r: any) => {
		r.get('/api/analytics/channels/:channelId', AnalyticsChannelGet);
		r.get('/api/analytics/summary', AnalyticsSummaryGet);
		r.get('/api/analytics/metrics', AnalyticsMetricsGet);
	}, { userId });
	const res = await app.request(`${origin}${path}`, {}, w.env);
	const body = await res.json() as Record_;
	await new Promise((resolve) => setImmediate(resolve));
	return { status: res.status, body, reads: [...w.stored.reads], lookups: [...cache.lookups] };
}

/** The answer as it was made before the numbers were kept: from every stored video of the channel. */
async function fromStorage(w: World, { tz, lifetime = true }: { tz?: string; lifetime?: boolean } = {}) {
	const lookup = { env: w.env as never, waitUntil: null };
	const range = parseRange('2026-11-25', '2026-12-22', undefined, tz);
	const channel = (await loadOwnedChannels(w.env.channels, 'owner', lookup)).find((c) => c.id === 'c1')!;
	const videos = await loadOwnedVideos(w.env.videos, 'owner', new Set(['c1']), undefined, lookup);
	const channels = await attachSubscriberStats(w.env, [channel], range);
	const rollups = await loadRollups(w.env as never, 'channel', ['c1'], range);
	const summary = buildSummary(videos, channels);
	const recentMetrics = buildDailySeries(range, videos, channels, rollups);
	const totalViews = reconcileLifetimeViews(summary.totalViews, lifetime ? await loadLifetimeRollupViews(w.env as never, 'channel', ['c1']) : 0, sumSeries(recentMetrics).views);
	return JSON.parse(JSON.stringify({
		channelId: 'c1',
		channelName: 'One',
		totalViews,
		totalVideos: summary.totalVideos,
		totalSubscribers: summary.totalSubscribers,
		totalLikes: summary.totalLikes,
		totalComments: summary.totalComments,
		avgViewsPerVideo: summary.totalVideos ? Math.round(totalViews / summary.totalVideos) : 0,
		avgEngagementRate: engagementRate(totalViews, summary.totalLikes, summary.totalComments),
		topPerformingVideos: rankTopVideos(videos, 10),
		recentMetrics,
		traffic: buildTraffic(rollups, range),
		totalsUpdatedAt: totalsUpdatedAt(rollups),
	}));
}

describe('channel analytics without reading every video', () => {
	for (const n of [0, 5, 230]) {
		it(`${n} videos: the same answer as from storage, read once and not again`, async () => {
			const w = await setup([
				...library(n),
				video('loose', { channelId: undefined, views: 9, likes: [{ dateCreated: within(5) }] }),
				video('elsewhere', { channelId: 'c2', views: 900 }),
				...(n ? [video('lost', { views: 77 })] : []),
			]);
			w.stored.store.delete('lost'); // in the index, not in storage
			const listed = library(n).filter((v) => !v.isDeleted).map((v) => v.id).concat('loose', n ? 'lost' : []).sort();

			const first = await ask(w);
			assert.equal(first.status, 200);
			assert.deepEqual(first.reads.sort(), listed);
			assert.deepEqual(first.body, await fromStorage(w));
			assert.equal(first.body.totalVideos, listed.length - (n ? 1 : 0));

			const again = await ask(w);
			assert.deepEqual(again.reads, []);
			assert.deepEqual(w.channels.reads, ['c1']);
			assert.deepEqual(again.body, first.body);
			// One entry serves every period, zone and person who may see the channel
			for (const tz of ['America/New_York', 'Asia/Kathmandu', 'Australia/Lord_Howe']) {
				const local = await ask(w, { path: `${PATH}?${RANGE}&tz=${tz}` });
				assert.deepEqual(local.reads, []);
				assert.deepEqual(local.body, await fromStorage(w, { tz }), tz);
			}
			const short = await ask(w, { path: `${PATH}?${RANGE}&includeLifetime=false`, userId: 'admin' });
			assert.deepEqual(short.reads, []);
			assert.deepEqual(short.body, await fromStorage(w, { lifetime: false }));
			assert.equal(cache.entries.size, 1);
		});
	}

	it('a channel with nothing to list keeps nothing', async () => {
		const w = await setup([]);
		const { body, reads, lookups } = await ask(w);
		assert.deepEqual([body.totalVideos, body.topPerformingVideos, reads, lookups], [0, [], [], []]);
		assert.deepEqual(body, await fromStorage(w));
	});

	it('the summary and the daily metrics of one channel use the same entry', async () => {
		const w = await setup(library(20));
		const channel = (await ask(w)).body;
		const summary = await ask(w, { path: `/api/analytics/summary?channelId=c1&${RANGE}` });
		const metrics = await ask(w, { path: `/api/analytics/metrics?channelId=c1&${RANGE}` });
		assert.deepEqual([summary.reads, metrics.reads], [[], []]);
		assert.equal(summary.body.totalLikes, channel.totalLikes);
		assert.deepEqual(metrics.body, channel.recentMetrics);
	});

	it('a like, a comment, an edit or a removed like reads that video only, and shows at once', async () => {
		const w = await setup(library(12));
		const first = (await ask(w)).body;
		const changes: Array<[string, (v: Record_) => Record_]> = [
			['v1', (v) => ({ likes: [...(v.likes ?? []), { userId: 'fan', dateCreated: '2026-12-20T10:00:00.000Z' }] })],
			['v2', (v) => ({ comments: [...(v.comments ?? []), { id: 'new', text: 'hi', dateCreated: '2026-12-20T10:00:00.000Z' }] })],
			['v3', () => ({ title: 'New title', isPublic: false })],
			['v1', () => ({ likes: [] })],
		];
		for (const [id, by] of changes) {
			await w.change(id, by);
			const { body, reads } = await ask(w);
			assert.deepEqual(reads, [id]);
			assert.deepEqual(body, await fromStorage(w));
			assert.deepEqual((await ask(w)).reads, []);
		}
		assert.notDeepEqual((await ask(w)).body, first);
	});

	it('new views show at once and read nothing', async () => {
		const w = await setup(library(12));
		await ask(w);
		await w.countViews('v5', 4_321);
		const { body, reads } = await ask(w);
		assert.deepEqual(reads, []);
		assert.equal(body.topPerformingVideos[0].views, 4_321);
		assert.deepEqual(body, await fromStorage(w));
	});

	it('a deleted, moved or added video leaves and joins at once', async () => {
		const w = await setup(library(6));
		const before = (await ask(w)).body.totalVideos;
		await w.change('v1', () => ({ isDeleted: true }));
		await w.change('v2', () => ({ channelId: 'c2' }));
		const fewer = await ask(w);
		assert.deepEqual([fewer.reads, fewer.body.totalVideos], [[], before - 2]);
		assert.deepEqual(fewer.body, await fromStorage(w));
		await w.env.videos.put('added', JSON.stringify(video('added')));
		await w.settle();
		const more = await ask(w);
		assert.deepEqual([more.reads, more.body.totalVideos], [['added'], before - 1]);
		// Back on the channel: its row is newer than what was kept
		await w.change('v2', () => ({ channelId: 'c1' }));
		assert.deepEqual((await ask(w)).body, await fromStorage(w));
	});

	it('everything is read again after the time it may be kept, whatever the index says', async () => {
		const w = await setup(library(6));
		const { reads } = await ask(w);
		// The record changed and its index write was lost
		await w.stored.put('v1', JSON.stringify(video('v1', { title: 'Index never heard', views: 9_999 })));
		assert.deepEqual((await ask(w)).reads, []);
		Date.now = () => realNow() + VIDEO_TALLY_TTL_SECONDS * 1000 + 1;
		const later = await ask(w);
		assert.deepEqual(later.reads.sort(), reads.sort());
		assert.equal(later.body.topPerformingVideos[0].title, 'Index never heard');
	});

	it('a video whose record left the channel or was deleted does not count while its row is behind', async () => {
		const w = await setup(library(6));
		await w.stored.put('v1', JSON.stringify(video('v1', { channelId: 'c2' })));
		await w.stored.put('v2', JSON.stringify(video('v2', { isDeleted: true })));
		const { body } = await ask(w);
		assert.equal(body.totalVideos, 4);
		assert.deepEqual(body, await fromStorage(w));
	});

	it('two channels do not push each other out', async () => {
		const w = await setup([...library(6), video('elsewhere', { channelId: 'c2' })]);
		const second = { path: `/api/analytics/channels/c2?${RANGE}` };
		await ask(w);
		assert.deepEqual((await ask(w, second)).reads, ['elsewhere']);
		assert.deepEqual([(await ask(w)).reads, (await ask(w, second)).reads], [[], []]);
	});

	it('a row without a version is read from storage every time', async () => {
		const w = await setup(library(6));
		await w.search.prepare("UPDATE content_ownership SET source_version = 0 WHERE id = 'v1'").run();
		await ask(w);
		assert.deepEqual((await ask(w)).reads, ['v1']);
	});

	it('keeps numbers, not who reacted or what they wrote', async () => {
		const w = await setup(library(30));
		await ask(w);
		const [entry] = cache.entries.values();
		assert.match(entry, /likeSlots/);
		assert.doesNotMatch(entry, /secret-liker|private words/);
	});
});

describe('the first request of a location', () => {
	const elsewhere = () => cache.entries.clear();
	const tallies = (w: World) => w.search.db.prepare('SELECT video_id AS id, version, read_at, video FROM analytics_video_tallies ORDER BY video_id').all() as Array<{ id: string; version: number; read_at: number; video: string }>;

	it('reads no record that another location read', async () => {
		const w = await setup(library(1230));
		const first = await ask(w);
		assert.equal(first.reads.length, library(1230).filter((v) => !v.isDeleted).length);
		elsewhere();
		const other = await ask(w);
		assert.deepEqual(other.reads, []);
		assert.deepEqual(other.body, first.body);
		assert.deepEqual(other.body, await fromStorage(w));
		assert.deepEqual((await ask(w)).reads, [], 'kept there too');
	});

	it('reads what changed since, and shows the new views', async () => {
		const w = await setup(library(12));
		await ask(w);
		await w.change('v1', () => ({ title: 'New title', likes: [] }));
		await w.countViews('v5', 4_321);
		elsewhere();
		const { body, reads } = await ask(w);
		assert.deepEqual(reads, ['v1']);
		assert.deepEqual(body, await fromStorage(w));
	});

	it('reads a few of the oldest again once their time ran out, not all of them', async () => {
		const w = await setup(library(230));
		await ask(w);
		await w.search.prepare("UPDATE analytics_video_tallies SET read_at = read_at - 1 WHERE video_id = 'v1'").run();
		// The record changed and its index write was lost
		await w.stored.put('v1', JSON.stringify(video('v1', { title: 'Index never heard' })));
		Date.now = () => realNow() + VIDEO_TALLY_TTL_SECONDS * 1000 + 1;
		const later = await ask(w);
		assert.equal(later.reads.length, TALLY_REFRESH_READS);
		assert.ok(later.reads.includes('v1'));
		assert.deepEqual(later.body, await fromStorage(w));
		assert.deepEqual((await ask(w)).reads, []);
	});

	it('reads no record at all once the index pass went over them', async () => {
		const w = await setup([...library(230), video('loose', { channelId: undefined })]);
		assert.equal((await runOwnershipPass(w.env as never, 'video', { maxPages: 100 })).done, true);
		const { body, reads } = await ask(w);
		assert.deepEqual(reads, []);
		assert.deepEqual(body, await fromStorage(w));

		// The next pass writes only what changed
		const before = tallies(w);
		Date.now = () => realNow() + 60_000;
		await w.change('v1', () => ({ title: 'New title' }));
		await runOwnershipPass(w.env as never, 'video', { maxPages: 100 });
		assert.deepEqual(tallies(w).filter((t, i) => t.read_at !== before[i].read_at).map((t) => t.id), ['v1']);
		elsewhere();
		assert.deepEqual((await ask(w)).reads, []);
	});

	it('keeps numbers only, and drops them with the video', async () => {
		const w = await setup(library(12));
		await ask(w);
		assert.doesNotMatch(JSON.stringify(tallies(w)), /secret-liker|private words/);
		await w.env.videos.delete('v3');
		await w.settle();
		assert.ok(!tallies(w).some((t) => t.id === 'v3') && tallies(w).some((t) => t.id === 'v4'));
	});

	it('reads the records when the shared tallies cannot be read', async () => {
		const w = await setup(library(12));
		await ask(w);
		w.search.db.exec('DROP TABLE analytics_video_tallies');
		elsewhere();
		const { status, body, reads } = await ask(w);
		assert.deepEqual([status, reads.length], [200, 12]);
		assert.deepEqual(body, await fromStorage(w));
	});
});

describe('who may see a channel\'s analytics', () => {
	it('is decided on the live channel before anything kept is looked up', async () => {
		const w = await setup(library(6));
		await ask(w);
		assert.equal(cache.entries.size, 1);
		for (const [userId, path, status] of [
			['stranger', PATH, 403], ['editor', PATH, 403],
			['owner', '/api/analytics/channels/gone', 404], ['owner', '/api/analytics/channels/nope', 404], ['stranger', '/api/analytics/channels/gone', 404],
		] as const) {
			const refused = await ask(w, { userId, path: `${path}?${RANGE}` });
			assert.deepEqual([refused.status, refused.body.success, refused.lookups, refused.reads], [status, false, [], []], `${userId} ${path}`);
		}
	});

	it('follows a removed channel admin and a new owner on the next request', async () => {
		const w = await setup([...library(6), video('loose', { channelId: undefined }), video('theirs', { channelId: undefined, userId: 'next', views: 5 })]);
		const mine = (await ask(w)).body;
		assert.equal((await ask(w, { userId: 'admin' })).status, 200);
		const channel = JSON.parse(w.channels.store.get('c1')!);
		await w.env.channels.put('c1', JSON.stringify({ ...channel, userId: 'next', members: [] }));
		await w.settle();
		for (const userId of ['admin', 'owner']) assert.deepEqual([(await ask(w, { userId })).status, cache.lookups], [403, []]);
		// Videos without a channel belong to a person: the new owner sees their own, never the last owner's
		const next = await ask(w, { userId: 'next' });
		assert.deepEqual([next.status, next.reads], [200, ['theirs']]);
		const titles = next.body.topPerformingVideos.map((v: Record_) => v.videoId);
		assert.ok(titles.includes('theirs') && !titles.includes('loose'));
		assert.equal(next.body.totalVideos, mine.totalVideos);
	});
});

describe('when storage or the index fails', () => {
	it('an unreadable video is left out, as from storage, and read again next time', async () => {
		const w = await setup(library(6));
		w.stored.failing.add('v1');
		const partial = await ask(w);
		assert.equal(partial.status, 200);
		assert.deepEqual(partial.body, await fromStorage(w));
		w.stored.failing.clear();
		const whole = await ask(w);
		assert.deepEqual(whole.reads, ['v1']);
		assert.equal(whole.body.totalVideos, partial.body.totalVideos + 1);
		assert.deepEqual(whole.body, await fromStorage(w));
	});

	it('an unreadable channel is an error, never someone else\'s answer', async () => {
		const w = await setup(library(6));
		await ask(w);
		w.channels.failing.add('c1');
		const { status, body, lookups } = await ask(w, { userId: 'stranger' });
		assert.deepEqual([status, body.success, lookups], [500, false, []]);
	});

	it('without a complete index the videos come from storage and nothing is kept', async () => {
		const w = await setup(library(6), { complete: false });
		const { status, body, lookups } = await ask(w);
		assert.deepEqual([status, lookups, cache.entries.size], [200, [], 0]);
		assert.equal(body.totalVideos, 6);
		const large = await setup(library(320), { complete: false });
		assert.deepEqual([(await ask(large)).status, (await ask(large)).body.error], [503, 'index_rebuilding']);
	});

	it('works without a cache', async () => {
		Reflect.deleteProperty(globalThis, 'caches');
		const w = await setup(library(6));
		assert.deepEqual((await ask(w)).body, await fromStorage(w));
	});
});

describe('two brands and two environments', () => {
	let remove = () => {};
	before(() => { remove = registerTestTenant(testTenant()); });
	after(() => remove());

	it('keep their videos apart, also with the same channel id on a shared host', async () => {
		const home = await setup([video('v1', { title: 'Home' })]);
		const other = await setup([video('v1', { title: 'Other' })]);
		const origin = 'https://videos.internal';
		const title = (answer: { body: Record_ }) => answer.body.topPerformingVideos[0].title;
		assert.equal(title(await ask(home, { origin })), 'Home');
		assert.equal(title(await runWithTenant('testbrand' as never, () => ask(other, { origin }))), 'Other');
		assert.equal(title(await ask(other, { origin: 'https://videos.other.test' })), 'Other');
		assert.equal(cache.entries.size, 3);
		assert.equal(title(await ask(home, { origin })), 'Home');
	});
});
