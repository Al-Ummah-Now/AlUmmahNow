/** Retention curves and traffic sources for creators (docs/specs/CREATOR-STUDIO.md §8.4). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsChannelGet, AnalyticsRetentionGet, AnalyticsSummaryGet, AnalyticsVideoGet } from '../src/endpoints/analytics/analyticsOwner';
import { MIN_RETENTION_STARTS, buildRetentionCurve, buildTraffic, loadOwnedVideos, parseRange, videoAnalytics } from '../src/lib/analytics';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const range = parseRange('2026-11-01', '2026-11-09');
const buckets = (first: number, second = 0) => [first, second, ...new Array(18).fill(0)];

describe('buildRetentionCurve', () => {
	const day = (starts: number, b: number[]) => ({ starts, buckets: b });

	it('sums the days in range across months', () => {
		const r = parseRange('2026-10-30', '2026-11-02');
		const curve = buildRetentionCurve([
			{ days: { '2026-10-31': day(10, buckets(10, 5)) } },
			{ days: { '2026-11-01': day(10, buckets(10, 5)) } },
		], r);
		assert.equal(curve.starts, 20);
		assert.deepEqual(curve.points?.slice(0, 2), [{ bucket: 0, share: 1 }, { bucket: 1, share: 0.5 }]);
		assert.equal(curve.points?.length, 20);
	});

	it('leaves out days outside the range', () => {
		const curve = buildRetentionCurve([{ days: { '2026-11-20': day(50, buckets(50)), '2026-11-02': day(10, buckets(10)) } }], range);
		assert.equal(curve.starts, 10);
	});

	it('returns no curve under the minimum', () => {
		const curve = buildRetentionCurve([{ days: { '2026-11-02': day(MIN_RETENTION_STARTS - 1, buckets(9)) } }], range);
		assert.equal(curve.starts, MIN_RETENTION_STARTS - 1);
		assert.equal(curve.points, null);
	});

	it('never reports a share above 100%', () => {
		const curve = buildRetentionCurve([{ days: { '2026-11-02': day(10, buckets(10, 12)) } }], range);
		assert.equal(curve.points?.[1].share, 1);
	});

	it('copes with no documents', () => {
		assert.deepEqual(buildRetentionCurve([], range), { starts: 0, points: null });
	});
});

describe('buildTraffic', () => {
	it('adds up sources and sorts external hosts', () => {
		const t = buildTraffic([{ days: {
			'2026-11-01': { views: 3, watchTime: 0, traffic: { search: 1, external: 2 }, externalHosts: { 'a.org': 1, 'b.org': 1 } },
			'2026-11-02': { views: 1, watchTime: 0, traffic: { external: 1 }, externalHosts: { 'b.org': 1 } },
		} }], range);
		assert.deepEqual(t.sources, { search: 1, external: 3 });
		assert.deepEqual(t.externalHosts, [{ host: 'b.org', views: 2 }, { host: 'a.org', views: 1 }]);
		assert.equal(t.totalViews, 4);
	});

	it('counts views from before collection as unknown, so rows add up', () => {
		const t = buildTraffic([{ days: { '2026-11-01': { views: 5, watchTime: 0 }, '2026-11-02': { views: 2, watchTime: 0, traffic: { home: 1 } } } }], range);
		assert.deepEqual(t.sources, { unknown: 6, home: 1 });
		assert.equal(t.totalViews, 7);
	});

	it('leaves out days outside the range', () => {
		const t = buildTraffic([{ days: { '2026-11-20': { views: 5, watchTime: 0, traffic: { home: 5 } } } }], range);
		assert.deepEqual(t.sources, {});
		assert.equal(t.totalViews, 0);
	});
});

function routes(r: any) {
	r.get('/api/analytics/videos/:videoId/retention', AnalyticsRetentionGet);
	r.get('/api/analytics/videos/:videoId', AnalyticsVideoGet);
	r.get('/api/analytics/channels/:channelId', AnalyticsChannelGet);
	r.get('/api/analytics/summary', AnalyticsSummaryGet);
}

const QUERY = '?dateFrom=2026-11-01&dateTo=2026-11-09';
const day = '2026-11-02';

function env() {
	const db = createSqliteD1();
	const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
	insert.run('video', 'v1', day, 'retention_start', '', 20);
	insert.run('video', 'v1', day, 'retention', '0', 20);
	insert.run('video', 'v1', day, 'retention', '1', 10);
	insert.run('video', 'v1', day, 'views', '', 3);
	insert.run('video', 'v1', day, 'traffic', 'search', 3);
	insert.run('channel', 'c1', day, 'views', '', 4);
	insert.run('channel', 'c1', day, 'traffic', 'home', 4);
	insert.run('video', 'v1', '2026-10-01', 'retention_start', '', 99); // outside the range
	return {
		NOTIFICATIONS_DB: db,
		videos: new MemoryBucket({
			v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1' }),
			gone: videoFixture({ id: 'gone', userId: 'owner', isDeleted: true }),
		}),
		channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner', name: 'C' } }),
	};
}

describe('GET /api/analytics/videos/:videoId/retention', () => {
	const get = (user: string, id = 'v1') => buildApp(routes, { userId: user }).request(`/api/analytics/videos/${id}/retention${QUERY}`, {}, env());

	it('returns the curve to the owner', async () => {
		const res = await get('owner');
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as any;
		assert.equal(body.starts, 20);
		assert.deepEqual(body.points[1], { bucket: 1, share: 0.5 });
	});

	it('refuses anyone else', async () => {
		assert.equal((await get('someone')).status, 403);
	});

	it('gives 404 for a deleted video', async () => {
		assert.equal((await get('owner', 'gone')).status, 404);
	});
});

describe('traffic on the analytics responses', () => {
	it('is on the video response', async () => {
		const res = await buildApp(routes, { userId: 'owner' }).request(`/api/analytics/videos/v1${QUERY}`, {}, env());
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as any;
		assert.deepEqual(body.traffic.sources, { search: 3 });
		assert.equal(body.watchTime, 0, 'traffic counts never add to watch time');
	});

	it('is on the channel response', async () => {
		const res = await buildApp(routes, { userId: 'owner' }).request(`/api/analytics/channels/c1${QUERY}`, {}, env());
		assert.equal(res.status, 200, await res.clone().text());
		assert.deepEqual(((await res.json()) as any).traffic.sources, { home: 4 });
	});
});

describe('small audience groups on the analytics responses', () => {
	for (const [entity, id, path] of [['video', 'v1', 'videos/v1'], ['channel', 'c1', 'channels/c1']] as const) {
		it(`${entity}: shown together as other, with the view totals unchanged`, async () => {
			const e = env();
			const insert = e.NOTIFICATIONS_DB.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
			insert.run(entity, id, '2026-11-03', 'views', '', 61);
			for (const [metric, big, middle, small] of [['country', 'EG', 'SA', 'PS'], ['device', 'phone', 'desktop', 'tv'], ['surface', 'web', 'ios', 'apple_tv']]) {
				insert.run(entity, id, '2026-11-03', metric, big, 40);
				insert.run(entity, id, '2026-11-03', metric, middle, 20);
				insert.run(entity, id, '2026-11-03', metric, small, 1);
			}
			insert.run(entity, id, '2026-11-03', 'language', 'ar', 41);
			insert.run(entity, id, '2026-11-03', 'language', 'en', 20);
			const res = await buildApp(routes, { userId: 'owner' }).request(`/api/analytics/${path}${QUERY}`, {}, e);
			assert.equal(res.status, 200, await res.clone().text());
			const body = (await res.json()) as any;
			assert.deepEqual(body.traffic.countries, { EG: 40, other: 21 });
			assert.deepEqual(body.traffic.devices, { phone: 40, other: 21 });
			assert.deepEqual(body.traffic.surfaces, { web: 40, other: 21 });
			assert.deepEqual(body.traffic.languages, { ar: 41, en: 20 });
			const total = entity === 'video' ? 64 : 65;
			assert.equal(body.traffic.totalViews, total);
			assert.equal(body.recentMetrics.reduce((n: number, d: any) => n + d.views, 0), total);
		});
	}
});

describe('localized analytics titles', () => {
	it('carries stored titles through the summary and channel rankings', async () => {
		const e = env();
		const titleLocalized = { en: 'Introduction', ar: 'مقدمة' };
		e.videos = new MemoryBucket({
			v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1', title: 'Intro', titleLocalized, views: 100 }),
			v2: videoFixture({ id: 'v2', userId: 'owner', channelId: 'c1', title: 'Another talk', views: 10 }),
		});
		const app = buildApp(routes, { userId: 'owner' });
		const summary = await app.request('/api/analytics/summary?channelId=c1', {}, e);
		assert.equal(summary.status, 200);
		const { topVideo } = await summary.json() as any;
		assert.equal(topVideo.title, 'Intro');
		assert.deepEqual(topVideo.titleLocalized, titleLocalized);

		const channel = await app.request(`/api/analytics/channels/c1${QUERY}`, {}, e);
		assert.equal(channel.status, 200);
		const { topPerformingVideos: [first, second] } = await channel.json() as any;
		assert.deepEqual(first.titleLocalized, titleLocalized);
		assert.equal(second.title, 'Another talk');
		assert.equal('titleLocalized' in second, false);
	});
});

describe('video analytics for a range', () => {
	it('counts only the days in range from a whole-month document', () => {
		const r = parseRange('2026-11-05', '2026-11-09');
		const result = videoAnalytics(
			videoFixture({ id: 'v1', views: 50 }) as never,
			[{ days: { '2026-11-01': { views: 10, watchTime: 1000 }, '2026-11-06': { views: 2, watchTime: 60 } } }],
			r,
		);
		assert.equal(result.watchTime, 60);
		assert.equal(result.avgViewDuration, 30);
		assert.equal(result.views, 50, 'views stay the lifetime counter');
	});

	it('returns range counts and a zero-filled daily series whose sum is the range total', async () => {
		const e = env();
		e.videos = new MemoryBucket({
			v1: videoFixture({
				id: 'v1', userId: 'owner', channelId: 'c1', views: 40,
				likes: [{ dateCreated: '2026-11-03T10:00:00Z' }, { dateCreated: '2026-10-01T10:00:00Z' }],
				comments: [{ dateCreated: '2026-11-04T10:00:00Z' }, { dateCreated: '2026-11-04T11:00:00Z', isDeleted: true }],
			}),
		});
		const res = await buildApp(routes, { userId: 'owner' }).request(`/api/analytics/videos/v1${QUERY}`, {}, e);
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as any;
		assert.equal(body.views, 40);
		assert.equal(body.likes, 2);
		assert.equal(body.rangeViews, 3);
		assert.equal(body.rangeLikes, 1);
		assert.equal(body.rangeComments, 1);
		assert.equal(body.recentMetrics.length, 9, 'one entry per day, 1 to 9 November');
		assert.equal(body.recentMetrics[0].date, '2026-11-01');
		assert.equal(body.recentMetrics.reduce((sum: number, d: any) => sum + d.views, 0), body.rangeViews);
		assert.equal(body.recentMetrics.find((d: any) => d.date === day).views, 3);
	});

	it('channel series total equals the traffic total', async () => {
		const res = await buildApp(routes, { userId: 'owner' }).request(`/api/analytics/channels/c1${QUERY}`, {}, env());
		const body = (await res.json()) as any;
		assert.equal(body.recentMetrics.reduce((sum: number, d: any) => sum + d.views, 0), body.traffic.totalViews);
	});
});

describe('loadOwnedVideos without the ownership index', () => {
	const bucket = () => new MemoryBucket(Object.fromEntries(
		Array.from({ length: 105 }, (_, i) => [`v${String(i).padStart(3, '0')}`, videoFixture({ id: `v${String(i).padStart(3, '0')}`, userId: 'owner', channelId: 'c1' })]),
	));

	it('says when the bounded scan stopped early, so totals are not served as complete', async () => {
		let incomplete = false;
		const videos = await loadOwnedVideos(bucket() as never, 'owner', new Set(['c1']), 100, undefined, () => { incomplete = true; });
		assert.equal(videos.length, 100);
		assert.equal(incomplete, true);
	});

	it('stays quiet when the scan saw everything', async () => {
		let incomplete = false;
		const videos = await loadOwnedVideos(bucket() as never, 'owner', new Set(['c1']), 300, undefined, () => { incomplete = true; });
		assert.equal(videos.length, 105);
		assert.equal(incomplete, false);
	});
});
