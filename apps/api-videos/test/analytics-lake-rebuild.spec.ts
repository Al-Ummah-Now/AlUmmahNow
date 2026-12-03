/**
 * The hourly analytics lake rebuild (wiki AUN-ANALYTICS-LAKE): raw batch files in an in-memory
 * bucket, the notifications DB on node:sqlite with the processor's migrations, the job's steps run
 * the way the admin-jobs queue runs them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compactShardPrefix, gzipText, putLakeObject, readLakeObject, LAKE_SCHEMA_VERSION, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
import {
	aggregateEvents,
	aggregatePairs,
	compactClosedHours,
	compareText,
	emptyAggregate,
	rebuildDays,
	reconcileNeedsActionKey,
	runLakeRebuildJob,
	startLakeRebuild,
	totalKey,
	AGG_READS,
	COMPACT_READS,
	LAKE_QUARANTINE_PREFIX,
	LAKE_REJECTED_KEY,
	LAKE_STARTED_KEY,
	STAGE_PAGE,
} from '../src/lib/analytics/lake-rebuild';
import { createSqliteD1 } from './sqlite-d1';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-03T14:25:00Z');

class Bucket implements LakeBucket {
	objects = new Map<string, Uint8Array>();
	failDeletes = 0;
	gets = 0;
	lists = 0;
	async put(key: string, value: string | ArrayBuffer | ArrayBufferView, options: { onlyIf?: { etagDoesNotMatch?: string } } = {}) {
		if (options.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		this.objects.set(key, new Uint8Array(bytes));
		return {};
	}
	async get(key: string) {
		this.gets++;
		const bytes = this.objects.get(key);
		if (!bytes) return null;
		const copy = bytes.slice();
		return { arrayBuffer: async () => copy.buffer, text: async () => new TextDecoder().decode(copy) };
	}
	async list(options: { prefix?: string; cursor?: string; startAfter?: string; limit?: number; delimiter?: string } = {}) {
		this.lists++;
		const all = [...this.objects.keys()].filter((k) => k.startsWith(options.prefix ?? '') && (!options.startAfter || k > options.startAfter)).sort();
		if (options.delimiter) {
			const prefixes = [...new Set(all.map((k) => k.slice((options.prefix ?? '').length)).filter((rest) => rest.includes(options.delimiter!)).map((rest) => `${options.prefix ?? ''}${rest.slice(0, rest.indexOf(options.delimiter!) + 1)}`))];
			return { objects: [], truncated: false, delimitedPrefixes: prefixes };
		}
		const start = Number(options.cursor ?? 0);
		const limit = options.limit ?? 1000;
		const truncated = start + limit < all.length;
		return { objects: all.slice(start, start + limit).map((key) => ({ key })), truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
	}
	async delete(keys: string | string[]) {
		if (this.failDeletes > 0) {
			this.failDeletes--;
			throw new Error('R2 delete failed');
		}
		for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
	}
	keys(prefix: string) {
		return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
	}
}

const base = { v: LAKE_SCHEMA_VERSION, received_at: new Date(NOW).toISOString(), ts: new Date(NOW).toISOString() } as const;
const view = (id: string, day: string, extra: Partial<LakeEvent> = {}): LakeEvent => ({ ...base, event_id: id, type: 'view', day, video_id: 'v1', channel_id: 'c1', traffic: 'unknown', autoplay: false, rank_ok: false, ...extra });
const watch = (id: string, day: string, seconds: number): LakeEvent => ({ ...base, event_id: id, type: 'watch_time', day, video_id: 'v1', channel_id: 'c1', watch_s: seconds });
const visit = (id: string, day: string): LakeEvent => ({ ...base, event_id: id, type: 'visit', day, site: 'videos', landing: 'home', source: 'direct' });

/** A raw batch file the way the processor names it, arriving at `at`. */
async function batch(bucket: Bucket, at: number, events: LakeEvent[], n = 0) {
	const iso = new Date(at).toISOString();
	const key = `events/v1/dt=${iso.slice(0, 10)}/hr=${iso.slice(11, 13)}/${String(at).padStart(13, '0')}-b${n}.ndjson.gz`;
	await putLakeObject(bucket, key, events);
	return key;
}

function jobOf(params: Record<string, unknown> = {}) {
	return { id: 'job-1', kind: 'analytics.lake-rebuild', targetKind: 'video', targetId: 'analytics-lake', params, status: 'running', attempts: 1, maxAttempts: 4, nextRunAt: null, lastError: null, result: null, actorId: 'system', createdAt: '', updatedAt: '', finishedAt: null } as never;
}

/** Runs the job's steps until done, the way the admin-jobs consumer does. */
type Outcome = { done: boolean; params?: Record<string, unknown>; result?: Record<string, unknown> };

async function runJob(env: Record<string, unknown>, now: number, params: Record<string, unknown> = { now }, onStep?: (params: Record<string, unknown>) => Promise<void> | void) {
	for (let step = 0; step < 400; step++) {
		const outcome = (await runLakeRebuildJob(env as never, jobOf(params), now)) as Outcome;
		if (outcome.done) return outcome.result as any;
		params = outcome.params!;
		await onStep?.(params);
	}
	throw new Error('job did not finish');
}

/** Errors page posts (needs-action items and resolutions) of the code under test. */
function captureReports() {
	const posts: Array<{ events?: Array<{ action?: { key?: string }; message?: string }>; resolved?: Array<{ key: string }> }> = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		posts.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}', { status: 200 });
	}) as typeof fetch;
	return {
		env: { ERRORS_INGEST_URL: 'https://admin.example.test/internal/errors', INTERNAL_API_KEY: 'test-key' },
		reported: () => posts.flatMap((p) => (p.events ?? []).map((e) => e.action?.key)),
		resolved: () => posts.flatMap((p) => (p.resolved ?? []).map((r) => r.key)),
		settle: () => new Promise((r) => setTimeout(r, 20)),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

async function totalsOf(db: ReturnType<typeof createSqliteD1>) {
	return (await db.prepare('SELECT day, entity_type, entity_id, metric, value FROM lake_totals ORDER BY day, entity_type, entity_id, metric').all()).results;
}

describe('analytics lake rebuild', () => {
	it('rebuilds today and the four days before, the oldest final', () => {
		assert.deepEqual(rebuildDays(NOW), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
	});

	it('aggregates each event id once, per video and channel, with distinct qualified viewers', () => {
		const seen = new Set<string>();
		const agg = aggregateEvents(
			[
				view('a', '2026-12-03', { rank_ok: true, viewer_key: 'k1', watch_s: 5 }),
				view('a', '2026-12-03', { watch_s: 5 }), // redelivered after its viewer key expired: unranked
				view('b', '2026-12-03', { rank_ok: true, viewer_key: 'k1' }), // same viewer again
				view('c', '2026-12-03', { rank_ok: true, viewer_key: 'k2' }),
				watch('d', '2026-12-03', 60),
				visit('e:0', '2026-12-03'),
				view('f', '2026-11-01'), // another day's partition: not this one's
				{ ...view('g', '2026-12-03'), v: 9 } as unknown as LakeEvent,
			],
			'2026-12-03',
			seen,
		);
		assert.equal(agg.events, 5);
		assert.equal(agg.duplicates, 1);
		assert.equal(agg.unknownSchema, 2);
		assert.equal(agg.totals.get(totalKey('video', 'v1', 'views')), 3);
		assert.equal(agg.totals.get(totalKey('channel', 'c1', 'views')), 3);
		assert.equal(agg.totals.get(totalKey('video', 'v1', 'watch_time')), 65);
		assert.equal(agg.totals.get(totalKey('site', 'videos', 'visits')), 1);
		// Viewers come from the pairs: repeated pairs change nothing
		const pairs = emptyAggregate();
		const pair = (video: string, key: string, day = '2026-12-03') => ({ v: LAKE_SCHEMA_VERSION, day, video_id: video, viewer_key: key }) as unknown as LakeEvent;
		assert.equal(aggregatePairs([pair('v1', 'k1'), pair('v1', 'k1'), pair('v1', 'k2'), pair('v2', 'k1'), pair('v1', 'k3', '2026-12-02')], '2026-12-03', pairs), 3);
		assert.equal(pairs.viewers.get('v1')!.size, 2);
		assert.equal(pairs.unknownSchema, 1);
	});

	it('orders text like SQLite (code points), not like UTF-16', () => {
		assert.ok(compareText('a', 'b') < 0);
		assert.ok(compareText('ab', 'a') > 0);
		assert.ok(compareText('\u{1F600}', '\uFFFD') > 0, 'an astral character sorts after U+FFFD');
		assert.equal(compareText('x', 'x'), 0);
	});

	it('compacts closed hours by day and shard, rebuilds exact totals, writes only changes and reconciles both ways', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		// The lake began before 2026-11-29 (a file 6 days back)
		await batch(bucket, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
		// 2026-11-29 (becomes final): two views, one redelivered an hour later, one late arrival on 12-01
		await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29', { watch_s: 10 }), view('p2', '2026-11-29')], 1);
		await batch(bucket, Date.parse('2026-11-29T11:05:00Z'), [view('p2', '2026-11-29')], 2);
		await batch(bucket, Date.parse('2026-12-01T09:00:00Z'), [view('p3', '2026-11-29')], 3);
		// Today: a closed hour and the open one (not read until it closes)
		await batch(bucket, Date.parse('2026-12-03T13:10:00Z'), [view('t1', '2026-12-03', { rank_ok: true, viewer_key: 'k1' }), visit('t2:0', '2026-12-03')], 4);
		await batch(bucket, Date.parse('2026-12-03T14:10:00Z'), [view('t3', '2026-12-03')], 5);
		// The counters agree on 11-29 views, not on its watch time, and count a video the lake never saw
		const insert = db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)');
		insert.run('video', 'v1', '2026-11-29', 'views', '', 3);
		insert.run('video', 'v1', '2026-11-29', 'watch_time', '', 7);
		insert.run('video', 'lost', '2026-11-29', 'views', '', 4);
		insert.run('video', 'lost', '2026-11-29', 'traffic', 'search', 4); // a breakdown: out of scope
		insert.run('post', 'p9', '2026-11-29', 'views', '', 2); // posts: out of scope

		const summary = await runJob(env, NOW);
		// Closed hours compacted; the open hour's raw file stays
		assert.deepEqual(bucket.keys('events/v1/'), [bucket.keys('events/v1/dt=2026-12-03/hr=14/')[0]]);
		assert.equal(summary.compactedObjects, 5);
		assert.ok(bucket.keys('compact/v1/day=2026-11-27/').length > 0, 'old events keep their own day');
		assert.ok(bucket.keys('compact/v1/').every((k) => /^compact\/v1\/day=\d{4}-\d{2}-\d{2}\/(shard|viewers)=\d\/\d{13}-[0-9a-f]{16}-0\.ndjson\.gz$/.test(k)));
		assert.equal(bucket.keys('compact/v1/day=2026-12-03/viewers=').length, 1, 'the ranked view wrote its viewer pair');
		assert.ok(bucket.objects.has(LAKE_STARTED_KEY));
		assert.ok(bucket.keys(`state/v1/run=${NOW}/`).length > 0, 'checkpoints stay until the run can no longer resume');
		assert.equal(summary.rejectedLines, 0);
		assert.deepEqual(await db.prepare('SELECT COUNT(*) AS n FROM lake_stage').first(), { n: 0 }, 'the switch deletes the staged rows');

		assert.deepEqual(await totalsOf(db), [
			{ day: '2026-11-29', entity_type: 'channel', entity_id: 'c1', metric: 'views', value: 3 },
			{ day: '2026-11-29', entity_type: 'channel', entity_id: 'c1', metric: 'watch_time', value: 10 },
			{ day: '2026-11-29', entity_type: 'video', entity_id: 'v1', metric: 'views', value: 3 },
			{ day: '2026-11-29', entity_type: 'video', entity_id: 'v1', metric: 'watch_time', value: 10 },
			{ day: '2026-12-03', entity_type: 'channel', entity_id: 'c1', metric: 'views', value: 1 },
			{ day: '2026-12-03', entity_type: 'site', entity_id: 'videos', metric: 'visits', value: 1 },
			{ day: '2026-12-03', entity_type: 'video', entity_id: 'v1', metric: 'views', value: 1 },
		]);
		const viewers = await db.prepare('SELECT day, video_id, viewers FROM lake_viewer_days').all();
		assert.deepEqual(viewers.results, [{ day: '2026-12-03', video_id: 'v1', viewers: 1 }]);

		const final = summary.days.find((d: any) => d.day === '2026-11-29');
		assert.equal(final.final, true);
		assert.equal(final.duplicates, 1);
		assert.equal(final.published, true);
		assert.equal(final.reconcile.covered, true);
		// lake → counters: 4 totals (channel views and watch time have no counter rows, video watch time differs);
		// counters → lake: video 'lost' has views the lake lacks
		assert.equal(final.reconcile.checked, 5);
		assert.equal(final.reconcile.mismatched, 4);
		assert.ok(final.reconcile.sample.some((s: any) => s.entity === 'video:v1' && s.metric === 'watch_time' && s.lake === 10 && s.counters === 7));
		assert.ok(final.reconcile.sample.some((s: any) => s.entity === 'video:lost' && s.metric === 'views' && s.lake === 0 && s.counters === 4));
		const dayRow = (await db.prepare("SELECT final, events, duplicates, reconcile FROM lake_days WHERE day = '2026-11-29'").first()) as any;
		assert.deepEqual({ final: dayRow.final, events: dayRow.events, duplicates: dayRow.duplicates }, { final: 1, events: 3, duplicates: 1 });
		assert.equal(JSON.parse(dayRow.reconcile).mismatched, 4);
		assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').reconcile, undefined, 'only the final day is reconciled');

		// The next hour: the open hour closed; nothing else changed, so only today's rows are written
		const next = await runJob(env, NOW + HOUR);
		assert.equal(next.compactedObjects, 1);
		const today = next.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(today.events, 3);
		assert.equal(today.written, 2); // video and channel views 1 → 2
		assert.equal(next.days.find((d: any) => d.day === '2026-12-01').written, 0);
		assert.ok(bucket.keys(`state/v1/run=${NOW}/`).length > 0);
		// Once a run can no longer resume (over 3 hours), a later run deletes its checkpoints
		await runJob(env, NOW + 4 * HOUR);
		assert.deepEqual(bucket.keys(`state/v1/run=${NOW}/`), []);
		assert.ok(bucket.keys(`state/v1/run=${NOW + HOUR}/`).length > 0, 'a run 3 hours old could still be finishing a step');
	});

	it('never loses events when compactions overlap or a delete fails', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const at = Date.parse('2026-12-03T10:00:00Z');
		const rawA = await batch(bucket, at, [view('a', '2026-12-03')], 1);
		const bytesA = bucket.objects.get(rawA)!.slice();
		await batch(bucket, at + 1, [view('b', '2026-12-03')], 2);
		// Delivery 2 compacts A and B and deletes them
		await compactClosedHours(bucket, NOW);
		assert.deepEqual(bucket.keys('events/'), []);
		const full = bucket.keys('compact/');
		// Delivery 1 had read A before that, then found B gone: it writes a part of A alone, never over delivery 2's
		bucket.objects.set(rawA, bytesA);
		await compactClosedHours(bucket, NOW);
		for (const key of full) assert.ok(bucket.objects.has(key), 'a compact part is never replaced');
		const ids = (await Promise.all(bucket.keys('compact/').map((k) => readLakeObject(bucket, k)))).flatMap((r) => r!.events.map((e) => e.event_id)).sort();
		assert.deepEqual(ids, ['a', 'a', 'b'], 'a duplicate at worst');

		// A delete that fails after the parts were stored: the rerun names the same parts and only deletes
		const rawC = await batch(bucket, at + 2, [view('c', '2026-12-03')], 3);
		bucket.failDeletes = 1;
		await assert.rejects(compactClosedHours(bucket, NOW), /R2 delete failed/);
		const parts = bucket.keys('compact/').length;
		await compactClosedHours(bucket, NOW);
		assert.equal(bucket.keys('compact/').length, parts);
		assert.ok(!bucket.objects.has(rawC));

		const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db }, NOW);
		assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, 3);
		const views = await db.prepare("SELECT value FROM lake_totals WHERE day = '2026-12-03' AND entity_type = 'video' AND metric = 'views'").first<{ value: number }>();
		assert.equal(views!.value, 3);
	});

	it('never publishes an older snapshot over a newer one; a run older than two hours starts again', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		await batch(bucket, Date.parse('2026-12-03T12:10:00Z'), [view('x1', '2026-12-03')], 1);
		await batch(bucket, Date.parse('2026-12-03T13:10:00Z'), [view('x2', '2026-12-03')], 2);
		const newer = await runJob(env, NOW);
		assert.equal(newer.days.find((d: any) => d.day === '2026-12-03').events, 2);
		// An older snapshot (its cutoff before 13:00) replayed afterwards: it sees one view and must not publish it
		const older = await runJob(env, Date.parse('2026-12-03T13:05:00Z'), { now: Date.parse('2026-12-03T13:05:00Z') });
		const day = older.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(day.published, false);
		const views = await db.prepare("SELECT value FROM lake_totals WHERE day = '2026-12-03' AND entity_type = 'video' AND metric = 'views'").first<{ value: number }>();
		assert.equal(views!.value, 2);
		const row = await db.prepare("SELECT rebuilt_at FROM lake_days WHERE day = '2026-12-03'").first<{ rebuilt_at: string }>();
		assert.equal(row!.rebuilt_at, new Date(NOW).toISOString());

		// A Retry three hours after its snapshot: the run starts over from a fresh one
		const later = NOW + 3 * HOUR;
		const outcome = (await runLakeRebuildJob(env as never, jobOf({ now: NOW, phase: 'publish', cursor: 2 }), later)) as any;
		assert.equal(outcome.params.now, later);
		assert.equal(outcome.params.restarted, 1);
		assert.equal(outcome.params.phase, 'aggregate');
	});

	it('compacts in bounded steps when many batch files wait', async () => {
		const bucket = new Bucket();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: createSqliteD1() };
		const at = Date.parse('2026-12-03T10:00:00Z');
		for (let i = 0; i < COMPACT_READS + 5; i++) await batch(bucket, at + i, [view(`e${i}`, '2026-12-03')], i);
		const first = (await runLakeRebuildJob(env as never, jobOf({ now: NOW }), NOW)) as any;
		assert.equal(first.done, false);
		assert.equal(first.params.phase, undefined);
		assert.equal(first.params.compactedObjects, COMPACT_READS);
		const summary = await runJob(env, NOW);
		assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, COMPACT_READS + 5);
	});

	it('reads the counters side through the partial index, never a scan', async () => {
		const db = createSqliteD1();
		const plan = db.raw
			.prepare(
				`EXPLAIN QUERY PLAN SELECT a.entity_type FROM analytics_daily AS a INDEXED BY idx_analytics_daily_day_totals
				 WHERE a.day = ?1 AND a.dim = '' AND a.metric IN ('views', 'watch_time', 'visits', 'clicks') AND (a.entity_type, a.entity_id, a.metric) > (?2, ?3, ?4)
				 ORDER BY a.entity_type, a.entity_id, a.metric LIMIT 10`,
			)
			.all('2026-12-01', '', '', '') as Array<{ detail: string }>;
		assert.ok(plan.some((p) => /USING (COVERING )?INDEX idx_analytics_daily_day_totals/.test(p.detail)), JSON.stringify(plan));
		assert.ok(!plan.some((p) => /^SCAN a\b/.test(p.detail) && !/INDEX/.test(p.detail)));
	});

	it('counts a view once when one copy is ranked and a redelivery after key expiry is not', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		// The ranked copy, then the same event redelivered without its viewer key (key window closed)
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), [view('r1', '2026-12-03', { rank_ok: true, viewer_key: 'k-expiring', watch_s: 30 })], 1);
		await batch(bucket, Date.parse('2026-12-03T11:05:00Z'), [view('r1', '2026-12-03', { watch_s: 30 })], 2);
		const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db }, NOW);
		const today = summary.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(today.events, 1);
		assert.equal(today.duplicates, 1);
		const totals = (await totalsOf(db)).filter((r: any) => r.day === '2026-12-03' && r.entity_type === 'video');
		assert.deepEqual(totals.map((r: any) => [r.metric, r.value]), [['views', 1], ['watch_time', 30]]);
		assert.deepEqual((await db.prepare("SELECT viewers FROM lake_viewer_days WHERE day = '2026-12-03'").all()).results, [{ viewers: 1 }], 'the ranked copy counts the viewer');
	});

	it('copies unreadable raw lines to quarantine and raises an Errors page item instead of dropping them silently', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const at = Date.parse('2026-12-03T10:05:00Z');
			const key = `events/v1/dt=2026-12-03/hr=10/${String(at).padStart(13, '0')}-bad.ndjson.gz`;
			const lines = [JSON.stringify(view('ok', '2026-12-03')), 'not json', JSON.stringify({ ...view('x', '2026-12-03'), event_id: '' })].join('\n') + '\n';
			await bucket.put(key, await gzipText(lines));
			const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env }, NOW);
			await reports.settle();
			assert.equal(summary.rejectedLines, 2);
			assert.equal(summary.quarantined, 1);
			assert.ok(bucket.objects.has(`${LAKE_QUARANTINE_PREFIX}${key}`), 'the raw file is kept aside');
			assert.ok(!bucket.objects.has(key));
			assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, 1);
			assert.ok(reports.reported().includes(LAKE_REJECTED_KEY));
		} finally {
			reports.restore();
		}
	});

	it('aggregates a shard of many parts across deliveries within the read budget, exactly', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const day = '2026-12-03';
		const hour = Date.parse('2026-12-03T10:00:00Z');
		const parts = AGG_READS + 50;
		// One shard with many tiny parts; the first and the last hold the same event
		for (let i = 0; i < parts; i++) {
			const id = i === parts - 1 ? 'e0' : `e${i}`;
			await putLakeObject(bucket, `${compactShardPrefix(day, 3)}${String(hour).padStart(13, '0')}-${String(i).padStart(16, '0')}-0.ndjson.gz`, [view(id, day)], { createOnly: true });
		}
		let params: Record<string, unknown> = { now: NOW };
		let resumed = 0;
		for (let step = 0; step < 100; step++) {
			bucket.gets = 0;
			bucket.lists = 0;
			const outcome = (await runLakeRebuildJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db } as never, jobOf(params), NOW)) as Outcome;
			if ((params.phase ?? 'compact') === 'aggregate') {
				assert.ok(bucket.gets <= AGG_READS + 1, `a delivery read ${bucket.gets} objects`);
				if (outcome.params?.shardPartial) resumed++;
			}
			if (outcome.done) {
				const today = (outcome.result as any).days.find((d: any) => d.day === day);
				assert.equal(today.events, parts - 1);
				assert.equal(today.duplicates, 1, 'the duplicate across deliveries is dropped');
				assert.equal(today.parts, parts);
				assert.ok(resumed > 0, 'the shard was resumed from its checkpoint');
				const views = await db.prepare("SELECT value FROM lake_totals WHERE day = ?1 AND entity_type = 'video' AND metric = 'views'").bind(day).first<{ value: number }>();
				assert.equal(views!.value, parts - 1);
				return;
			}
			params = outcome.params!;
		}
		assert.fail('job did not finish');
	});

	it('stages a large day in pages and switches it in at once; a publish in between makes it stage again', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		const videos = 5 * STAGE_PAGE + 100;
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), Array.from({ length: videos }, (_, i) => view(`s${i}`, '2026-12-03', { video_id: `v${String(i).padStart(5, '0')}` })), 1);
		const count = async () => (await db.prepare("SELECT COUNT(*) AS n FROM lake_totals WHERE day = '2026-12-03'").first<{ n: number }>())!.n;
		let midStage = 0;
		let interfered = false;
		const summary = await runJob(env, NOW, { now: NOW }, async (params) => {
			if (params.phase === 'publish' && params.stage && (params.stage as any).after) {
				midStage++;
				assert.equal(await count(), interfered ? 1 : 0, 'readers never see a half-written day');
				if (!interfered) {
					// Another (older) run publishes the day while this one stages it
					interfered = true;
					await db.prepare("INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, rebuilt_at) VALUES ('2026-12-03', 0, 1, 0, 0, 1, '2026-12-03T13:00:00.000Z')").run();
					await db.prepare("INSERT INTO lake_totals (day, entity_type, entity_id, metric, value) VALUES ('2026-12-03', 'video', 'gone', 'views', 9)").run();
				}
			}
		});
		assert.ok(midStage >= 2, `staged over ${midStage} deliveries`);
		const today = summary.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(today.published, true);
		assert.equal(today.written, videos + 1); // every video and the channel
		assert.equal(today.deleted, 1, 'the other run\'s row is replaced, not left behind');
		assert.equal(await count(), videos + 1);
		assert.equal((await db.prepare("SELECT value FROM lake_totals WHERE day = '2026-12-03' AND entity_type = 'channel'").first<{ value: number }>())!.value, videos);
		assert.deepEqual(await db.prepare('SELECT COUNT(*) AS n FROM lake_stage').first(), { n: 0 });

		// The next hour changes nothing: nothing is written
		const again = await runJob(env, NOW + HOUR);
		assert.equal(again.days.find((d: any) => d.day === '2026-12-03').written, 0);
	});

	it('abandons a reconcile when the day is published again meanwhile, and reports only a verdict that landed', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			await batch(bucket, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
			await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29')], 1);
			db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)').run('video', 'v1', '2026-11-29', 'views', '', 5);
			const summary = await runJob(env, NOW, { now: NOW }, async (params) => {
				// A newer run publishes 2026-11-29 while this one compares it
				if (params.phase === 'reconcile') await db.prepare("UPDATE lake_days SET rebuilt_at = '2026-12-03T15:00:00.000Z' WHERE day = '2026-11-29'").run();
			});
			await reports.settle();
			const final = summary.days.find((d: any) => d.day === '2026-11-29');
			assert.equal(final.reconcile.superseded, true);
			assert.equal((await db.prepare("SELECT reconcile FROM lake_days WHERE day = '2026-11-29'").first<{ reconcile: string | null }>())!.reconcile, null);
			assert.ok(!reports.reported().includes(reconcileNeedsActionKey('2026-11-29')), 'no alert from an abandoned comparison');
			assert.ok(!reports.resolved().includes(reconcileNeedsActionKey('2026-11-29')), 'and no resolution either');

			// Undisturbed, the same mismatch is written and then reported
			const clean = createSqliteD1();
			const bucket2 = new Bucket();
			await batch(bucket2, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
			await batch(bucket2, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29')], 1);
			clean.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)').run('video', 'v1', '2026-11-29', 'views', '', 5);
			const ok = await runJob({ ANALYTICS_LAKE: bucket2, NOTIFICATIONS_DB: clean, ...reports.env }, NOW);
			await reports.settle();
			assert.equal(ok.days.find((d: any) => d.day === '2026-11-29').reconcile.mismatched, 2);
			assert.ok(reports.reported().includes(reconcileNeedsActionKey('2026-11-29')));
		} finally {
			reports.restore();
		}
	});

	it('finishes again when the job runner failed to record its success', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		await batch(bucket, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
		await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29')], 1);
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), [view('t1', '2026-12-03')], 2);
		let last: Record<string, unknown> = { now: NOW };
		let first: any;
		for (let step = 0; step < 200 && !first; step++) {
			const outcome = (await runLakeRebuildJob(env as never, jobOf(last), NOW)) as Outcome;
			if (outcome.done) first = outcome.result;
			else last = outcome.params!;
		}
		// The success was not recorded: the queue redelivers the last step with its last saved params
		const again = (await runLakeRebuildJob(env as never, jobOf(last), NOW)) as Outcome;
		assert.equal(again.done, true);
		assert.deepEqual((again.result as any).days.map((d: any) => [d.day, d.events, d.published]), first.days.map((d: any) => [d.day, d.events, d.published]));
	});

	it('stages, switches and cleans up on primary-key ranges only, never a scan', () => {
		const db = createSqliteD1();
		const guard = `COALESCE((SELECT rebuilt_at FROM lake_days WHERE day = ?1), '') = ?3`;
		const queries = [
			`SELECT entity_type, entity_id, metric, value FROM lake_totals WHERE day = ?1 AND (entity_type, entity_id, metric) > (?2, ?3, ?4) ORDER BY entity_type, entity_id, metric LIMIT ?5`,
			`SELECT video_id, viewers FROM lake_viewer_days WHERE day = ?1 AND video_id > ?2 ORDER BY video_id LIMIT ?3`,
			`SELECT COUNT(value) AS upserts, COUNT(*) - COUNT(value) AS deletes FROM lake_stage WHERE day = ?1 AND gen = ?2`,
			`INSERT INTO lake_totals (day, entity_type, entity_id, metric, value) SELECT day, entity_type, entity_id, metric, value FROM lake_stage WHERE day = ?1 AND gen = ?2 AND kind = 'total' AND value IS NOT NULL AND ${guard} ON CONFLICT (day, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`,
			`DELETE FROM lake_totals WHERE day = ?1 AND (entity_type, entity_id, metric) IN (SELECT entity_type, entity_id, metric FROM lake_stage WHERE day = ?1 AND gen = ?2 AND kind = 'total' AND value IS NULL) AND ${guard}`,
			`DELETE FROM lake_viewer_days WHERE day = ?1 AND video_id IN (SELECT entity_id FROM lake_stage WHERE day = ?1 AND gen = ?2 AND kind = 'viewers' AND value IS NULL) AND ${guard}`,
			`DELETE FROM lake_stage WHERE day = ?1 AND gen < ?2`,
			`DELETE FROM lake_stage WHERE day < ?1 AND gen < ?2`,
		];
		for (const sql of queries) {
			const params = Math.max(...(sql.match(/\?\d/g) ?? ['?0']).map((p) => Number(p.slice(1))));
			const plan = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(params).fill('x')) as Array<{ detail: string }>).map((p) => p.detail);
			assert.ok(plan.some((d) => /^SEARCH \w+ USING PRIMARY KEY/.test(d)), `${sql}\n${plan.join('\n')}`);
			assert.ok(!plan.some((d) => /^SCAN /.test(d)), `${sql}\n${plan.join('\n')}`);
		}
	});

	it('queues nothing while the lake is not bound', async () => {
		assert.deepEqual(await startLakeRebuild({} as never, 'system', { scheduled: true }), { job: null, existing: true });
	});
});
