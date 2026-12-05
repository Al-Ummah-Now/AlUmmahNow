/**
 * Analytics series read the processor's D1 counters (SCALABILITY-AUDIT PR-1)
 * plus legacy R2 rollup documents that are not imported yet, never both.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDailySeries, buildTraffic, loadRollups, totalsUpdatedAt } from '../src/lib/analytics';
import { MemoryBucket } from './helpers';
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
