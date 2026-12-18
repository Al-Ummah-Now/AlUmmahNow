/**
 * Analytics series read the processor's D1 counters (SCALABILITY-AUDIT PR-1)
 * plus legacy R2 rollup documents that are not imported yet, never both.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsChannelGet, AnalyticsSummaryGet, AnalyticsVideoGet } from '../src/endpoints/analytics/analyticsOwner';
import { buildDailySeries, buildSummary, buildTraffic, loadLifetimeRollupViews, loadRollups, reconcileLifetimeViews, sumSeries, totalsUpdatedAt } from '../src/lib/analytics';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const range = { from: new Date('2026-10-30T00:00:00Z'), to: new Date('2026-11-02T23:59:59Z') };

function seed(db: ReturnType<typeof createSqliteD1>) {
	const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
	insert.run('video', 'v1', '2026-11-01', 'views', '', 5);
	insert.run('video', 'v1', '2026-11-01', 'watch_time', '', 61.5);
	insert.run('video', 'v1', '2026-11-01', 'source', 'embed', 2); // breakdowns do not count twice
	insert.run('video', 'v1', '2026-11-05', 'views', '', 9); // outside the range
	insert.run('video', 'v2', '2026-11-01', 'views', '', 100); // another video
}

describe('loadRollups', () => {
	it('builds the series from D1 and adds legacy documents not imported yet', async () => {
		const db = createSqliteD1();
		seed(db);
		const bucket = new MemoryBucket({
			'analytics/rollups/video/v1/2026-10.json': { days: { '2026-10-31': { views: 3, watchTime: 10 } } },
			// Already imported into D1 (its delete may not have happened yet): skipped
			'analytics/rollups/video/v1/2026-11.json': { days: { '2026-11-01': { views: 5, watchTime: 61.5 } } },
		});
		db.raw.prepare('INSERT INTO analytics_rollup_imports (r2_key, imported_at) VALUES (?, ?)').run('analytics/rollups/video/v1/2026-11.json', '2026-11-09T00:00:00Z');

		const rollups = await loadRollups({ NOTIFICATIONS_DB: db as never, analytics_rollups: bucket as never }, 'video', ['v1'], range);
		const series = buildDailySeries(range, [], [], rollups);
		const byDay = Object.fromEntries(series.map((d) => [d.date, { views: d.views, watchTime: d.watchTime }]));
		assert.deepEqual(byDay['2026-10-31'], { views: 3, watchTime: 10 });
		assert.deepEqual(byDay['2026-11-01'], { views: 5, watchTime: 62 });
		assert.equal(series.reduce((a, d) => a + d.views, 0), 8);
	});

	it('reads only legacy documents when D1 is not bound', async () => {
		const bucket = new MemoryBucket({ 'analytics/rollups/channel/c1/2026-11.json': { days: { '2026-11-02': { views: 4, watchTime: 0 } } } });
		const rollups = await loadRollups({ analytics_rollups: bucket as never }, 'channel', ['c1'], range);
		assert.equal(buildDailySeries(range, [], [], rollups).reduce((a, d) => a + d.views, 0), 4);
	});

	it('sums several channels', async () => {
		const db = createSqliteD1();
		const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
		insert.run('channel', 'c1', '2026-11-01', 'views', '', 2);
		insert.run('channel', 'c2', '2026-11-01', 'views', '', 3);
		const rollups = await loadRollups({ NOTIFICATIONS_DB: db as never }, 'channel', ['c1', 'c2'], range);
		assert.equal(buildDailySeries(range, [], [], rollups).find((d) => d.date === '2026-11-01')!.views, 5);
	});

	describe('ANALYTICS_SOURCE=lake (wiki AUN-ANALYTICS-LAKE L3)', () => {
		function seedLake(db: ReturnType<typeof createSqliteD1>) {
			seed(db);
			db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', 'v1', '2026-11-01', 'traffic', 'search', 4)").run();
			db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', 'v1', '2026-11-02', 'views', '', 2)").run();
			// The lake has rebuilt 11-01 (it differs from the counters) but not 11-02. Its active generation
			// was written at 12:47; a later run (13:47) found nothing changed; a newer generation is half written
			const day = db.raw.prepare(
				"INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, gen, fingerprint, viewers_gen, viewers_fingerprint, checked_at) VALUES (?, 0, 1, 0, 0, 1, ?, 'fp', ?, 'vfp', ?)",
			);
			day.run('2026-11-01', '2026-11-02T12:47:10.000Z', '2026-11-02T12:47:10.000Z', '2026-11-02T13:47:10.000Z');
			const total = db.raw.prepare('INSERT INTO lake_totals (day, gen, entity_type, entity_id, metric, value) VALUES (?, ?, ?, ?, ?, ?)');
			total.run('2026-11-01', '2026-11-02T12:47:10.000Z', 'video', 'v1', 'views', 6);
			total.run('2026-11-01', '2026-11-02T12:47:10.000Z', 'video', 'v1', 'watch_time', 70);
			total.run('2026-11-01', '2026-11-02T12:47:10.000Z', 'video', 'v2', 'views', 100);
			total.run('2026-11-01', '2026-11-02T14:47:10.000Z', 'video', 'v1', 'views', 999);
		}

		it('takes views and watch time from the lake on rebuilt days, the counters elsewhere, breakdowns always from the counters', async () => {
			const db = createSqliteD1();
			seedLake(db);
			const rollups = await loadRollups({ NOTIFICATIONS_DB: db as never, ANALYTICS_SOURCE: 'lake' }, 'video', ['v1'], range);
			const series = buildDailySeries(range, [], [], rollups);
			const byDay = Object.fromEntries(series.map((d) => [d.date, { views: d.views, watchTime: d.watchTime }]));
			assert.deepEqual(byDay['2026-11-01'], { views: 6, watchTime: 70 });
			assert.deepEqual(byDay['2026-11-02'], { views: 2, watchTime: 0 });
			assert.equal(buildTraffic(rollups, range).sources.search, 4);
			assert.equal(totalsUpdatedAt(rollups), '2026-11-02T13:47:10.000Z', 'when the lake last checked the day');
		});

		it('reads one entity\'s active generation through the entity index, never a scan', () => {
			const db = createSqliteD1();
			const plan = (
				db.raw
					.prepare(
						`EXPLAIN QUERY PLAN SELECT t.day, t.metric, t.value FROM lake_totals AS t JOIN lake_days AS d ON d.day = t.day AND d.gen = t.gen
						 WHERE t.entity_type = ? AND t.entity_id IN (?, ?) AND t.day >= ? AND t.day <= ? AND t.metric IN ('views', 'watch_time')`,
					)
					.all('video', 'v1', 'v2', '2026-11-01', '2026-11-30') as Array<{ detail: string }>
			).map((p) => p.detail);
			assert.ok(plan.some((d) => /SEARCH t USING (COVERING )?INDEX idx_lake_totals_entity/.test(d)), plan.join('\n'));
			assert.ok(plan.some((d) => /SEARCH d USING PRIMARY KEY/.test(d)), plan.join('\n'));
			assert.ok(!plan.some((d) => /^SCAN /.test(d)), plan.join('\n'));
		});

		it('stays on the counters when the switch is off or the lake tables are missing', async () => {
			const db = createSqliteD1();
			seedLake(db);
			const off = await loadRollups({ NOTIFICATIONS_DB: db as never }, 'video', ['v1'], range);
			assert.equal(buildDailySeries(range, [], [], off).find((d) => d.date === '2026-11-01')!.views, 5);
			assert.equal(totalsUpdatedAt(off), null);

			const bare = createSqliteD1();
			seed(bare);
			bare.raw.exec('DROP TABLE lake_days');
			const fallback = await loadRollups({ NOTIFICATIONS_DB: bare as never, ANALYTICS_SOURCE: 'lake' }, 'video', ['v1'], range);
			assert.equal(buildDailySeries(range, [], [], fallback).find((d) => d.date === '2026-11-01')!.views, 5);
			assert.equal(totalsUpdatedAt(fallback), null);
		});
	});
});

describe('lifetime views consistency (#788)', () => {
	it('reads lifetime rollup views through the covering partial index, never a table scan', () => {
		const db = createSqliteD1();
		const plan = (
			db.raw
				.prepare(
					`EXPLAIN QUERY PLAN SELECT entity_id, COALESCE(SUM(value), 0) AS total FROM analytics_daily
					 WHERE entity_type = ? AND entity_id IN (?, ?) AND dim = '' AND metric = 'views' GROUP BY entity_id`,
				)
				.all('channel', 'c1', 'c2') as Array<{ detail: string }>
		).map((p) => p.detail);
		assert.ok(plan.some((d) => /SEARCH analytics_daily USING COVERING INDEX idx_analytics_daily_entity_views/.test(d)), plan.join('\n'));
		assert.ok(!plan.some((d) => /^SCAN /.test(d)), plan.join('\n'));
	});

	it('reconciles channel lifetime views with rollup totals so a 28-day period never exceeds lifetime', async () => {
		const db = createSqliteD1();
		const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
		// Surviving videos sum to 986, while channel rollups hold 11,115 in the last 28 days + 2,500 earlier
		insert.run('channel', 'ch-qa', '2026-09-01', 'views', '', 2500);
		insert.run('channel', 'ch-qa', '2026-11-01', 'views', '', 6115);
		insert.run('channel', 'ch-qa', '2026-11-02', 'views', '', 5000);
		insert.run('channel', 'ch-qa', '2026-11-02', 'traffic', 'search', 5000); // breakdown must not double count

		const videos = [{ id: 'v1', channelId: 'ch-qa', views: 500 }, { id: 'v2', channelId: 'ch-qa', views: 486 }];
		const summary = buildSummary(videos, [{ id: 'ch-qa' }]);
		assert.equal(summary.totalViews, 986);

		const rollups = await loadRollups({ NOTIFICATIONS_DB: db as never }, 'channel', ['ch-qa'], range);
		const periodViews = sumSeries(buildDailySeries(range, videos, [{ id: 'ch-qa' }], rollups)).views;
		const rollupLifetime = await loadLifetimeRollupViews({ NOTIFICATIONS_DB: db as never }, 'channel', ['ch-qa']);
		const lifetimeViews = reconcileLifetimeViews(summary.totalViews, rollupLifetime, periodViews);

		assert.equal(periodViews, 11115);
		assert.equal(rollupLifetime, 13615);
		assert.equal(lifetimeViews, 13615);
		assert.ok(periodViews <= lifetimeViews, `period (${periodViews}) must not exceed lifetime (${lifetimeViews})`);
	});

	it('preserves pre-rollup legacy video counter totals when they exceed rollups', async () => {
		const db = createSqliteD1();
		db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('channel', 'ch-legacy', '2026-11-01', 'views', '', 50)").run();
		const rollupLifetime = await loadLifetimeRollupViews({ NOTIFICATIONS_DB: db as never }, 'channel', ['ch-legacy']);
		const lifetimeViews = reconcileLifetimeViews(5000, rollupLifetime, 50);
		assert.equal(lifetimeViews, 5000);
		assert.ok(50 <= lifetimeViews);
	});

	it('applies active lake totals on rebuilt days and preserves analytics_daily for pruned lake_days (#788)', async () => {
		const db = createSqliteD1();
		const now = new Date('2026-11-02T12:00:00Z');
		const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
		insert.run('channel', 'c1', '2026-09-10', 'views', '', 300); // >35 days old: lake_days still exists, lake_totals pruned
		insert.run('channel', 'c1', '2026-10-01', 'views', '', 400); // older day without lake_days: counters
		insert.run('channel', 'c1', '2026-11-01', 'views', '', 50);  // recent rebuilt day: replaced by lake (75)
		const addDay = db.raw.prepare(
			"INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, gen, fingerprint, viewers_gen, viewers_fingerprint, checked_at) VALUES (?, 1, 75, 0, 0, 1, 'g1', 'fp', 'g1', 'vfp', '2026-11-02T00:00:00Z')",
		);
		addDay.run('2026-09-10'); // pruned from lake_totals (53 days before now)
		addDay.run('2026-11-01'); // retained in lake_totals (1 day before now)
		db.raw.prepare("INSERT INTO lake_totals (day, gen, entity_type, entity_id, metric, value) VALUES ('2026-11-01', 'g1', 'channel', 'c1', 'views', 75)").run();
		db.raw.prepare("INSERT INTO lake_totals (day, gen, entity_type, entity_id, metric, value) VALUES ('2026-11-01', 'g-stale', 'channel', 'c1', 'views', 999)").run();

		const lifetime = await loadLifetimeRollupViews({ NOTIFICATIONS_DB: db as never, ANALYTICS_SOURCE: 'lake' }, 'channel', ['c1'], now);
		assert.equal(lifetime, 775, '300 (pruned lake_days day kept from analytics_daily) + 400 (uncovered day) + 75 (active lake)');
	});

	it('bounds lake_days by PK and aggregates lifetime lake views in SQL without table scans', () => {
		const db = createSqliteD1();
		const boundsPlan = (
			db.raw
				.prepare('EXPLAIN QUERY PLAN SELECT MIN(day) AS minDay, MAX(day) AS maxDay FROM lake_days WHERE day >= ?')
				.all('2026-09-28') as Array<{ detail: string }>
		).map((p) => p.detail);
		assert.ok(!boundsPlan.some((d) => /^SCAN /.test(d)), boundsPlan.join('\n'));

		const counterPlan = (
			db.raw
				.prepare(
					`EXPLAIN QUERY PLAN SELECT entity_id, COALESCE(SUM(value), 0) AS total FROM analytics_daily
					 WHERE entity_type = ? AND entity_id IN (?, ?) AND dim = '' AND metric = 'views'
					   AND NOT EXISTS (SELECT 1 FROM lake_days AS d WHERE d.day = analytics_daily.day AND d.day >= ? AND d.day <= ?) GROUP BY entity_id`,
				)
				.all('channel', 'c1', 'c2', '2026-09-28', '2026-11-02') as Array<{ detail: string }>
		).map((p) => p.detail);
		assert.ok(counterPlan.some((d) => /SEARCH analytics_daily USING COVERING INDEX idx_analytics_daily_entity_views/.test(d)), counterPlan.join('\n'));
		assert.ok(!counterPlan.some((d) => /^SCAN /.test(d)), counterPlan.join('\n'));
	});

	it('adds each channel’s reconciled views in the owner summary', async () => {
		const db = createSqliteD1();
		db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('channel', 'c2', '2026-08-01', 'views', '', 200)").run();
		const env = {
			NOTIFICATIONS_DB: db,
			videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1', views: 100 }) }),
			channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner' }, c2: { id: 'c2', userId: 'owner' } }),
		};
		const app = buildApp((r: any) => r.get('/api/analytics/summary', AnalyticsSummaryGet), { userId: 'owner' });
		const res = await app.request('/api/analytics/summary?dateFrom=2026-11-01&dateTo=2026-11-02', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		assert.equal(((await res.json()) as { totalViews: number }).totalViews, 300);
	});

	it('keeps channel-less views separate from the sole owned channel’s rollups', async () => {
		const db = createSqliteD1();
		db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('channel', 'c1', '2026-08-01', 'views', '', 200)").run();
		const env = {
			NOTIFICATIONS_DB: db,
			videos: new MemoryBucket({ v1: videoFixture({ channelId: null, views: 100 }) }),
			channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner' } }),
		};
		const app = buildApp((r: any) => r.get('/api/analytics/summary', AnalyticsSummaryGet), { userId: 'owner' });
		const res = await app.request('/api/analytics/summary', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		assert.equal(((await res.json()) as { totalViews: number }).totalViews, 300);
	});

	it('reconciles AnalyticsSummaryGet with unimported legacy R2 rollups and the range floor', async () => {
		const db = createSqliteD1();
		const bucket = new MemoryBucket({
			'analytics/rollups/channel/c1/2026-11.json': { days: { '2026-11-01': { views: 250, watchTime: 0 } } },
		});
		const env = {
			NOTIFICATIONS_DB: db,
			analytics_rollups: bucket,
			videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1', views: 40 }) }),
			channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner', name: 'C' } }),
		};
		const app = buildApp((r: any) => r.get('/api/analytics/summary', AnalyticsSummaryGet), { userId: 'owner' });
		const res = await app.request('/api/analytics/summary?channelId=c1&dateFrom=2026-10-30&dateTo=2026-11-02', {}, env);
		assert.equal(res.status, 200, await res.clone().text());
		const body = (await res.json()) as { totalViews: number; avgViewsPerVideo: number };
		assert.equal(body.totalViews, 250);
		assert.equal(body.avgViewsPerVideo, 250);
	});

	it('skips the lifetime D1 rollup lookup when includeLifetime=false on channel and video endpoints', async () => {
		const db = createSqliteD1();
		db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('channel', 'c1', '2026-08-01', 'views', '', 5000)").run();
		db.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', 'v1', '2026-08-01', 'views', '', 5000)").run();
		const queries: string[] = [];
		const trackedDb = {
			prepare(sql: string) {
				queries.push(sql);
				return db.prepare(sql);
			},
			batch: db.batch.bind(db),
		};
		const env = {
			NOTIFICATIONS_DB: trackedDb,
			videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'c1', views: 20 }) }),
			channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner', name: 'C' } }),
		};
		const app = buildApp(
			(r: any) => {
				r.get('/api/analytics/channels/:channelId', AnalyticsChannelGet);
				r.get('/api/analytics/videos/:videoId', AnalyticsVideoGet);
			},
			{ userId: 'owner' },
		);

		const chSkip = await app.request('/api/analytics/channels/c1?dateFrom=2026-11-01&dateTo=2026-11-02&includeLifetime=false', {}, env);
		assert.equal(chSkip.status, 200, await chSkip.clone().text());
		assert.equal(((await chSkip.json()) as { totalViews: number }).totalViews, 20);
		assert.ok(!queries.some((q) => /COALESCE\(SUM\(value\), 0\)/.test(q)), 'no lifetime SUM query when includeLifetime=false');

		const vidSkip = await app.request('/api/analytics/videos/v1?dateFrom=2026-11-01&dateTo=2026-11-02&includeLifetime=false', {}, env);
		assert.equal(vidSkip.status, 200, await vidSkip.clone().text());
		assert.equal(((await vidSkip.json()) as { views: number }).views, 20);
		assert.ok(!queries.some((q) => /COALESCE\(SUM\(value\), 0\)/.test(q)), 'no lifetime SUM query on video when includeLifetime=false');

		const chFull = await app.request('/api/analytics/channels/c1?dateFrom=2026-11-01&dateTo=2026-11-02', {}, env);
		assert.equal(chFull.status, 200);
		assert.equal(((await chFull.json()) as { totalViews: number }).totalViews, 5000);
		assert.ok(queries.some((q) => /COALESCE\(SUM\(value\), 0\)/.test(q)), 'lifetime SUM query runs by default');
	});
});
