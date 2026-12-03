/**
 * The hourly analytics lake rebuild (wiki AUN-ANALYTICS-LAKE): raw batch files in an in-memory
 * bucket, the notifications DB on node:sqlite with the processor's migrations, the job's steps run
 * the way the admin-jobs queue runs them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { compactShardPrefix, gunzipText, gzipText, putLakeObject, readLakeObject, LAKE_SCHEMA_VERSION, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
import {
	aggregateEvents,
	aggregatePairs,
	compactClosedHours,
	compareText,
	emptyAggregate,
	flagLakeRebuildFailed,
	rebuildDays,
	reconcileNeedsActionKey,
	redactLine,
	runLakeRebuildJob,
	startLakeRebuild,
	totalKey,
	viewerCounts,
	AGG_READS,
	COMPACT_READS,
	LAKE_FAILED_KEY,
	LAKE_QUARANTINE_PREFIX,
	LAKE_REJECTED_KEY,
	LAKE_REJECTS_PREFIX,
	LAKE_STARTED_KEY,
	PUBLISH_ROWS,
	SHARD_KEYS_MAX,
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
	const posts: Array<{ events?: Array<{ action?: { key?: string; version?: string }; message?: string }>; resolved?: Array<{ key: string; version?: string }> }> = [];
	const original = globalThis.fetch;
	const state = { status: 200 };
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		posts.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}', { status: state.status });
	}) as typeof fetch;
	return {
		state,
		env: { ERRORS_INGEST_URL: 'https://admin.example.test/internal/errors', INTERNAL_API_KEY: 'test-key' },
		reported: () => posts.flatMap((p) => (p.events ?? []).map((e) => e.action?.key)),
		resolved: () => posts.flatMap((p) => (p.resolved ?? []).map((r) => r.key)),
		/** key → the versions it was reported or resolved with */
		versions: (key: string) => posts.flatMap((p) => [...(p.events ?? []).filter((e) => e.action?.key === key).map((e) => e.action?.version), ...(p.resolved ?? []).filter((r) => r.key === key).map((r) => r.version)]),
		clear: () => {
			posts.length = 0;
		},
		settle: () => new Promise((r) => setTimeout(r, 20)),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/** What readers see: each day's active generation only. */
async function totalsOf(db: ReturnType<typeof createSqliteD1>) {
	return (
		await db
			.prepare('SELECT t.day, t.entity_type, t.entity_id, t.metric, t.value FROM lake_totals AS t JOIN lake_days AS d ON d.day = t.day AND d.gen = t.gen ORDER BY t.day, t.entity_type, t.entity_id, t.metric')
			.all()
	).results;
}

async function viewersOf(db: ReturnType<typeof createSqliteD1>) {
	return (await db.prepare('SELECT v.day, v.video_id, v.viewers FROM lake_viewer_days AS v JOIN lake_days AS d ON d.day = v.day AND d.viewers_gen = v.gen ORDER BY v.day, v.video_id').all()).results;
}

async function viewsOn(db: ReturnType<typeof createSqliteD1>, day: string, entityType = 'video') {
	return ((await totalsOf(db)) as any[]).filter((r) => r.day === day && r.entity_type === entityType && r.metric === 'views').reduce((n, r) => n + Number(r.value), 0);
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
		assert.equal(viewerCounts(pairs).get('v1'), 2);
		assert.equal(pairs.unknownSchema, 1);
	});

	it('orders text like SQLite (code points), not like UTF-16', () => {
		assert.ok(compareText('a', 'b') < 0);
		assert.ok(compareText('ab', 'a') > 0);
		assert.ok(compareText('\u{1F600}', '\uFFFD') > 0, 'an astral character sorts after U+FFFD');
		assert.equal(compareText('x', 'x'), 0);
	});

	it('compacts closed hours by day and shard, rebuilds exact totals, finalizes viewers and reconciles both ways', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			// The lake began before 2026-11-29 (a file 6 days back)
			await batch(bucket, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
			// 2026-11-29 (becomes final): two views (one ranked), one redelivered an hour later, one late arrival on 12-01
			await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29', { watch_s: 10, rank_ok: true, viewer_key: 'k9' }), view('p2', '2026-11-29')], 1);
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
			assert.ok(bucket.keys('compact/v1/').every((k) => /^compact\/v1\/day=\d{4}-\d{2}-\d{2}\/shard=\d+\/\d{13}-[0-9a-f]{16}-0\.ndjson\.gz$/.test(k)));
			assert.ok(bucket.keys('viewers/v1/').every((k) => /^viewers\/v1\/day=\d{4}-\d{2}-\d{2}\/shard=\d+\/\d{13}-[0-9a-f]{16}-0\.ndjson\.gz$/.test(k)));
			// No viewer key is kept with the events, only in the viewer pairs
			for (const key of bucket.keys('compact/v1/')) for (const event of (await readLakeObject(bucket, key))!.events) assert.equal(event.viewer_key, undefined, key);
			assert.equal(bucket.keys('viewers/v1/day=2026-12-03/').length, 1, "today's ranked view keeps its pair until the day is final");
			assert.deepEqual(bucket.keys('viewers/v1/day=2026-11-29/'), [], 'the final day\'s pairs are deleted once its viewer counts are final');
			assert.ok(bucket.objects.has(LAKE_STARTED_KEY));
			assert.ok(bucket.keys(`state/v1/run=${NOW}/`).length > 0, 'checkpoints stay until the run can no longer resume');
			assert.equal(summary.rejectedLines, 0);

			assert.deepEqual(await totalsOf(db), [
				{ day: '2026-11-29', entity_type: 'channel', entity_id: 'c1', metric: 'views', value: 3 },
				{ day: '2026-11-29', entity_type: 'channel', entity_id: 'c1', metric: 'watch_time', value: 10 },
				{ day: '2026-11-29', entity_type: 'video', entity_id: 'v1', metric: 'views', value: 3 },
				{ day: '2026-11-29', entity_type: 'video', entity_id: 'v1', metric: 'watch_time', value: 10 },
				{ day: '2026-12-03', entity_type: 'channel', entity_id: 'c1', metric: 'views', value: 1 },
				{ day: '2026-12-03', entity_type: 'site', entity_id: 'videos', metric: 'visits', value: 1 },
				{ day: '2026-12-03', entity_type: 'video', entity_id: 'v1', metric: 'views', value: 1 },
			]);
			assert.deepEqual(await viewersOf(db), [
				{ day: '2026-11-29', video_id: 'v1', viewers: 1 },
				{ day: '2026-12-03', video_id: 'v1', viewers: 1 },
			]);

			const final = summary.days.find((d: any) => d.day === '2026-11-29');
			assert.equal(final.final, true);
			assert.equal(final.duplicates, 1);
			assert.equal(final.published, true);
			assert.equal(final.viewersFinal, true);
			assert.equal(final.purgedPairs, 1);
			assert.equal(final.reconcile.covered, true);
			// lake → counters: 4 totals (channel views and watch time have no counter rows, video watch time differs);
			// counters → lake: video 'lost' has views the lake lacks
			assert.equal(final.reconcile.checked, 5);
			assert.equal(final.reconcile.mismatched, 4);
			assert.ok(final.reconcile.sample.some((s: any) => s.entity === 'video:v1' && s.metric === 'watch_time' && s.lake === 10 && s.counters === 7));
			assert.ok(final.reconcile.sample.some((s: any) => s.entity === 'video:lost' && s.metric === 'views' && s.lake === 0 && s.counters === 4));
			const dayRow = (await db.prepare("SELECT final, events, duplicates, reconcile, viewers_final, gen, checked_at FROM lake_days WHERE day = '2026-11-29'").first()) as any;
			assert.deepEqual({ final: dayRow.final, events: dayRow.events, duplicates: dayRow.duplicates, viewersFinal: dayRow.viewers_final }, { final: 1, events: 3, duplicates: 1, viewersFinal: 1 });
			assert.equal(dayRow.gen, new Date(NOW).toISOString());
			assert.equal(JSON.parse(dayRow.reconcile).mismatched, 4);
			assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').reconcile, undefined, 'only the final day is reconciled');
			// The Errors page heard of it before the run ended, versioned with the run's snapshot
			assert.deepEqual(reports.versions(reconcileNeedsActionKey('2026-11-29')), [new Date(NOW).toISOString()]);
			assert.deepEqual(reports.versions(LAKE_FAILED_KEY), [new Date(NOW).toISOString()]);

			// The next hour: the open hour closed. Today is written as a new generation, the old one deleted;
			// unchanged days are not rewritten, and the final day keeps its viewer counts although its pairs are gone
			const next = await runJob(env, NOW + HOUR);
			assert.equal(next.compactedObjects, 1);
			const today = next.days.find((d: any) => d.day === '2026-12-03');
			assert.equal(today.events, 3);
			assert.equal(today.written, 3, 'every total of the changed day, in its new generation (the viewer counts did not change)');
			assert.equal(today.reclaimed, 3, 'the previous generation is deleted after the switch');
			assert.equal(await viewsOn(db, '2026-12-03'), 2);
			assert.equal(next.days.find((d: any) => d.day === '2026-12-01').written, 0);
			const again = next.days.find((d: any) => d.day === '2026-11-29');
			assert.equal(again.written, 0);
			assert.equal(again.viewersFinal, true);
			assert.deepEqual((await viewersOf(db)).filter((r: any) => r.day === '2026-11-29'), [{ day: '2026-11-29', video_id: 'v1', viewers: 1 }]);
			assert.deepEqual(await db.prepare("SELECT COUNT(DISTINCT gen) AS n FROM lake_totals WHERE day = '2026-12-03'").first(), { n: 1 });
			assert.ok(bucket.keys(`state/v1/run=${NOW}/`).length > 0);
			// Once a run can no longer resume (over 3 hours), a later run deletes its checkpoints
			await runJob(env, NOW + 4 * HOUR);
			assert.deepEqual(bucket.keys(`state/v1/run=${NOW}/`), []);
			assert.ok(bucket.keys(`state/v1/run=${NOW + HOUR}/`).length > 0, 'a run 3 hours old could still be finishing a step');
		} finally {
			reports.restore();
		}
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
		assert.equal(await viewsOn(db, '2026-12-03'), 3);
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
		assert.equal(day.written, 0);
		assert.equal(await viewsOn(db, '2026-12-03'), 2);
		const row = await db.prepare("SELECT gen, checked_at FROM lake_days WHERE day = '2026-12-03'").first<{ gen: string; checked_at: string }>();
		assert.deepEqual({ ...row }, { gen: new Date(NOW).toISOString(), checked_at: new Date(NOW).toISOString() });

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
		assert.deepEqual(await viewersOf(db), [{ day: '2026-12-03', video_id: 'v1', viewers: 1 }], 'the ranked copy counts the viewer');
	});

	it('quarantines unreadable raw lines without viewer keys and raises an Errors page item instead of dropping them silently', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const at = Date.parse('2026-12-03T10:05:00Z');
			const key = `events/v1/dt=2026-12-03/hr=10/${String(at).padStart(13, '0')}-bad.ndjson.gz`;
			const secret = '0123456789abcdef0123456789abcdef';
			const lines = [JSON.stringify(view('ok', '2026-12-03', { rank_ok: true, viewer_key: secret })), `not json ${secret}`, JSON.stringify({ ...view('x', '2026-12-03', { viewer_key: secret }), event_id: '' })].join('\n') + '\n';
			await bucket.put(key, await gzipText(lines));
			const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env }, NOW);
			assert.equal(summary.rejectedLines, 2);
			assert.equal(summary.quarantined, 1);
			const copy = bucket.objects.get(`${LAKE_QUARANTINE_PREFIX}${key}`);
			assert.ok(copy, 'the raw file is kept aside');
			const kept = await gunzipText(copy!);
			assert.ok(!kept.includes(secret), 'without any viewer key');
			assert.ok(kept.includes('not json [redacted]') && kept.includes('"event_id":"ok"'), 'the lines stay readable for debugging');
			assert.ok(!bucket.objects.has(key));
			assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, 1);
			assert.deepEqual(reports.versions(LAKE_REJECTED_KEY), [new Date(NOW).toISOString()]);
			assert.deepEqual(bucket.keys(LAKE_REJECTS_PREFIX), [], 'the receipts go once the Errors page accepted the report');
			assert.equal(redactLine(''), '');
		} finally {
			reports.restore();
		}
	});

	it('counts rejected lines once across redeliveries and keeps them until the Errors page accepts the report', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			const at = Date.parse('2026-12-03T10:05:00Z');
			const key = `events/v1/dt=2026-12-03/hr=10/${String(at).padStart(13, '0')}-bad.ndjson.gz`;
			await bucket.put(key, await gzipText(`${JSON.stringify(view('ok', '2026-12-03'))}\nnot json\nnor this\n`));
			const raw = bucket.objects.get(key)!.slice();
			await compactClosedHours(bucket, NOW);
			// The delivery's outcome was lost after the raw file was deleted: the queue redelivers it over the same file
			bucket.objects.set(key, raw);
			await compactClosedHours(bucket, NOW);
			assert.deepEqual(bucket.keys(LAKE_REJECTS_PREFIX), [`${LAKE_REJECTS_PREFIX}${key}.lines=2`], 'one receipt, however often the file is compacted');

			// The Errors page is down: the run reports, the post fails, the receipts stay
			reports.state.status = 503;
			const failed = await runJob(env, NOW);
			assert.equal(failed.rejectedLines, 2);
			assert.equal(bucket.keys(LAKE_REJECTS_PREFIX).length, 1);
			// The next run reports the same lines again (not twice as many) and then deletes the receipts
			reports.state.status = 200;
			reports.clear();
			const ok = await runJob(env, NOW + HOUR);
			assert.equal(ok.rejectedLines, 2);
			assert.ok(reports.reported().includes(LAKE_REJECTED_KEY));
			assert.deepEqual(bucket.keys(LAKE_REJECTS_PREFIX), []);
			const after = await runJob(env, NOW + 2 * HOUR);
			assert.equal(after.rejectedLines, 0);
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
		for (let step = 0; step < 200; step++) {
			bucket.gets = 0;
			bucket.lists = 0;
			const outcome = (await runLakeRebuildJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db } as never, jobOf(params), NOW)) as Outcome;
			if ((params.phase ?? 'compact') === 'aggregate') {
				// The parts, plus a resumed shard's checkpoint index and segments
				assert.ok(bucket.gets <= AGG_READS + 5, `a delivery read ${bucket.gets} objects`);
				if (outcome.params?.shardPartial) resumed++;
			}
			if (outcome.done) {
				const today = (outcome.result as any).days.find((d: any) => d.day === day);
				assert.equal(today.events, parts - 1);
				assert.equal(today.duplicates, 1, 'the duplicate across deliveries is dropped');
				assert.equal(today.parts, parts);
				assert.ok(resumed > 0, 'the shard was resumed from its checkpoint');
				assert.equal(await viewsOn(db, day), parts - 1);
				return;
			}
			params = outcome.params!;
		}
		assert.fail('job did not finish');
	});

	it('resumes inside a part at a line offset when the line budget runs out', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const day = '2026-12-03';
		const hour = String(Date.parse('2026-12-03T10:00:00Z')).padStart(13, '0');
		// One part larger than a delivery's line budget; ids repeat, so duplicates fall on both sides of the cut
		const events = Array.from({ length: 210_000 }, (_, i) => view(`l${i % 100_000}`, day));
		await putLakeObject(bucket, `${compactShardPrefix(day, 0)}${hour}-${'0'.repeat(16)}-0.ndjson.gz`, events, { createOnly: true });
		let params: Record<string, unknown> = { now: NOW };
		const cuts: number[] = [];
		for (let step = 0; step < 400; step++) {
			const outcome = (await runLakeRebuildJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db } as never, jobOf(params), NOW)) as Outcome;
			const partial = bucket.objects.get(`state/v1/run=${NOW}/day=${day}/shard=0/partial/index.json`);
			if (partial) {
				const cur = JSON.parse(new TextDecoder().decode(partial)).cur;
				if (cur && !cuts.includes(cur.line)) cuts.push(cur.line);
			}
			if (outcome.done) {
				assert.ok(cuts.length >= 1 && cuts.every((line) => line > 0 && line < events.length), `stopped inside the part at ${cuts}`);
				const today = (outcome.result as any).days.find((d: any) => d.day === day);
				assert.equal(today.events, 100_000);
				assert.equal(today.duplicates, 110_000);
				assert.equal(today.parts, 1);
				assert.equal(await viewsOn(db, day), 100_000);
				return;
			}
			params = outcome.params!;
		}
		assert.fail('job did not finish');
	});

	it('writes a large day as a new generation in pages; readers see the old generation whole until one switch', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		const videos = 2 * PUBLISH_ROWS + 100;
		const many = (from: number, n: number, tag: string) => Array.from({ length: n }, (_, i) => view(`${tag}${from + i}`, '2026-12-03', { video_id: `v${String(from + i).padStart(5, '0')}` }));
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), many(0, videos, 's'), 1);
		await runJob(env, NOW);
		const active = async () => (await totalsOf(db)).filter((r: any) => r.day === '2026-12-03').length;
		const stored = async () => (await db.prepare("SELECT COUNT(*) AS n FROM lake_totals WHERE day = '2026-12-03'").first<{ n: number }>())!.n;
		assert.equal(await active(), videos + 1);

		// 50 more videos arrive; the next run writes the day again in pages
		await batch(bucket, Date.parse('2026-12-03T14:05:00Z'), many(videos, 50, 'n'), 2);
		let pages = 0;
		const summary = await runJob(env, NOW + HOUR, { now: NOW + HOUR }, async (params) => {
			const publish = params.publish as any;
			if (params.phase === 'publish' && publish?.day === '2026-12-03' && publish.step === 'totals' && publish.after) {
				pages++;
				assert.equal(await active(), videos + 1, 'readers see the previous generation, whole');
				assert.ok((await stored()) > videos + 1, 'while the new one is written beside it');
			}
		});
		assert.ok(pages >= 2, `written over ${pages + 1} deliveries`);
		const today = summary.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(today.published, true);
		assert.equal(today.written, videos + 51); // every video and the channel
		assert.equal(today.reclaimed, videos + 1, 'the old generation is deleted after the switch');
		assert.equal(await active(), videos + 51);
		assert.equal(await stored(), videos + 51);
		assert.equal(await viewsOn(db, '2026-12-03', 'channel'), videos + 50);

		// The next hour changes nothing: nothing is written
		const again = await runJob(env, NOW + 2 * HOUR);
		assert.equal(again.days.find((d: any) => d.day === '2026-12-03').written, 0);
	});

	it('loses the switch to a newer run, and its unswitched generation is deleted once it is dead', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), [view('a', '2026-12-03'), view('b', '2026-12-03')], 1);
		await runJob(env, NOW);
		await batch(bucket, Date.parse('2026-12-03T14:05:00Z'), [view('c', '2026-12-03')], 2);
		const run2 = new Date(NOW + HOUR).toISOString();
		const summary = await runJob(env, NOW + HOUR, { now: NOW + HOUR }, async (params) => {
			const publish = params.publish as any;
			// A newer run publishes the day just before this one switches it
			if (publish?.day === '2026-12-03' && publish.step === 'switch') await db.prepare("UPDATE lake_days SET checked_at = '2026-12-03T15:30:00.000Z' WHERE day = '2026-12-03'").run();
		});
		assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').published, false);
		assert.equal(await viewsOn(db, '2026-12-03'), 2, 'readers keep the active generation');
		const orphans = async () => (await db.prepare("SELECT COUNT(*) AS n FROM lake_totals WHERE day = '2026-12-03' AND gen = ?").bind(run2).first<{ n: number }>())!.n;
		assert.ok((await orphans()) > 0);
		// Over three hours later, a run that publishes the day deletes it (it can never switch)
		const later = await runJob(env, NOW + 5 * HOUR);
		assert.equal(later.days.find((d: any) => d.day === '2026-12-03').published, true);
		assert.equal(await orphans(), 0);
		assert.deepEqual((await db.prepare("SELECT DISTINCT gen FROM lake_totals WHERE day = '2026-12-03'").all()).results, [{ gen: new Date(NOW + 5 * HOUR).toISOString() }]);
		assert.equal(await viewsOn(db, '2026-12-03'), 3);
	});

	it('abandons a reconcile when the day switches meanwhile, and reports only a verdict that landed', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			await batch(bucket, NOW - 6 * 24 * HOUR, [view('old', '2026-11-27')], 9);
			await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29')], 1);
			db.raw.prepare('INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES (?, ?, ?, ?, ?, ?)').run('video', 'v1', '2026-11-29', 'views', '', 5);
			const summary = await runJob(env, NOW, { now: NOW }, async (params) => {
				// A newer run switches 2026-11-29 to its generation while this one compares it
				if (params.phase === 'reconcile') await db.prepare("UPDATE lake_days SET gen = '2026-12-03T15:00:00.000Z', checked_at = '2026-12-03T15:00:00.000Z' WHERE day = '2026-11-29'").run();
			});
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
		await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29', { rank_ok: true, viewer_key: 'k1' })], 1);
		await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), [view('t1', '2026-12-03')], 2);
		let last: Record<string, unknown> = { now: NOW };
		let first: any;
		for (let step = 0; step < 400 && !first; step++) {
			const outcome = (await runLakeRebuildJob(env as never, jobOf(last), NOW)) as Outcome;
			if (outcome.done) first = outcome.result;
			else last = outcome.params!;
		}
		// The success was not recorded: the queue redelivers the last step with its last saved params
		const again = (await runLakeRebuildJob(env as never, jobOf(last), NOW)) as Outcome;
		assert.equal(again.done, true);
		assert.deepEqual((again.result as any).days.map((d: any) => [d.day, d.events, d.published]), first.days.map((d: any) => [d.day, d.events, d.published]));
		assert.deepEqual(await viewersOf(db), [{ day: '2026-11-29', video_id: 'v1', viewers: 1 }]);
	});

	it('flags a failed run versioned with its snapshot, so an older run cannot resolve it', async () => {
		const reports = captureReports();
		try {
			const sent = await flagLakeRebuildFailed(reports.env, { id: 'job-9', kind: 'analytics.lake-rebuild', params: { now: NOW } }, 'boom');
			assert.equal(sent, true);
			assert.deepEqual(reports.versions(LAKE_FAILED_KEY), [new Date(NOW).toISOString()]);
		} finally {
			reports.restore();
		}
	});

	it('reads, writes, switches and deletes on primary-key or index ranges only, never a scan', () => {
		const db = createSqliteD1();
		const queries = [
			// planning, the switch fence, the final-viewers lookup
			`SELECT gen, fingerprint, viewers_gen, viewers_fingerprint, viewers_final, checked_at FROM lake_days WHERE day = ?1`,
			`SELECT day FROM lake_days WHERE day IN (?1, ?2, ?3, ?4, ?5) AND viewers_final = 1`,
			`UPDATE lake_days SET reconcile = ?1 WHERE day = ?2 AND gen = ?3`,
			// reclaim: the next generation of a day, and one page of its rows
			`SELECT gen FROM lake_totals WHERE day = ?1 AND gen > ?2 ORDER BY gen LIMIT 1`,
			`SELECT gen FROM lake_viewer_days WHERE day = ?1 AND gen > ?2 ORDER BY gen LIMIT 1`,
			`DELETE FROM lake_totals WHERE (day, gen, entity_type, entity_id, metric) IN (SELECT day, gen, entity_type, entity_id, metric FROM lake_totals WHERE day = ?1 AND gen = ?2 LIMIT ?3)`,
			`DELETE FROM lake_viewer_days WHERE (day, gen, video_id) IN (SELECT day, gen, video_id FROM lake_viewer_days WHERE day = ?1 AND gen = ?2 LIMIT ?3)`,
			// retention
			`DELETE FROM lake_totals WHERE (day, gen, entity_type, entity_id, metric) IN (SELECT day, gen, entity_type, entity_id, metric FROM lake_totals WHERE day < ?1 LIMIT ?2)`,
			`DELETE FROM lake_viewer_days WHERE (day, gen, video_id) IN (SELECT day, gen, video_id FROM lake_viewer_days WHERE day < ?1 LIMIT ?2)`,
			`DELETE FROM lake_days WHERE (day) IN (SELECT day FROM lake_days WHERE day < ?1 LIMIT ?2)`,
			// reconcile, both passes, on the active generation
			`SELECT l.entity_type, l.value, COALESCE(a.value, 0) FROM lake_totals AS l LEFT JOIN analytics_daily AS a ON a.entity_type = l.entity_type AND a.entity_id = l.entity_id AND a.day = l.day AND a.metric = l.metric AND a.dim = '' WHERE l.day = ?1 AND l.gen = ?6 AND (l.entity_type, l.entity_id, l.metric) > (?2, ?3, ?4) ORDER BY l.entity_type, l.entity_id, l.metric LIMIT ?5`,
			`SELECT a.entity_type, l.value FROM analytics_daily AS a INDEXED BY idx_analytics_daily_day_totals LEFT JOIN lake_totals AS l ON l.day = a.day AND l.gen = ?6 AND l.entity_type = a.entity_type AND l.entity_id = a.entity_id AND l.metric = a.metric WHERE a.day = ?1 AND a.dim = '' AND a.metric IN ('views', 'watch_time', 'visits', 'clicks') AND (a.entity_type, a.entity_id, a.metric) > (?2, ?3, ?4) ORDER BY a.entity_type, a.entity_id, a.metric LIMIT ?5`,
			// what readers do: one entity over a range of days, each day's active generation
			`SELECT t.day, t.metric, t.value FROM lake_totals AS t JOIN lake_days AS d ON d.day = t.day AND d.gen = t.gen WHERE t.entity_type = ?1 AND t.entity_id = ?2 AND t.day BETWEEN ?3 AND ?4`,
			`SELECT v.day, v.viewers FROM lake_viewer_days AS v JOIN lake_days AS d ON d.day = v.day AND d.viewers_gen = v.gen WHERE v.day = ?1 AND v.video_id = ?2`,
		];
		for (const sql of queries) {
			const params = Math.max(...(sql.match(/\?\d/g) ?? ['?0']).map((p) => Number(p.slice(1))));
			const plan = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(params).fill('x')) as Array<{ detail: string }>).map((p) => p.detail);
			assert.ok(plan.some((d) => /^SEARCH \w+ USING (PRIMARY KEY|(COVERING )?INDEX)/.test(d)), `${sql}\n${plan.join('\n')}`);
			assert.ok(!plan.some((d) => /^SCAN /.test(d)), `${sql}\n${plan.join('\n')}`);
		}
	});

	it('stays under the memory ceiling at the worst case a shard may hold', () => {
		// One shard at SHARD_KEYS_MAX entries of the heaviest kind (viewer pairs of as many videos, then
		// views of as many videos and channels), aggregated over several deliveries with checkpoints
		// and resumes, then merged for publishing, in a child process whose heap is capped at 80 MB.
		// About 32 MB of that is this harness (tsx, the modules); measured 2026-12-03, both cases also
		// finish at 64 MB, so the rebuild's own worst case is about 32 MB of a Worker's 128.
		for (const mode of ['pairs', 'events']) {
			const child = spawnSync(process.execPath, ['--conditions=import', '--import', 'tsx', '--max-old-space-size=80', '--expose-gc', join(__dirname, 'lake-memory-ceiling.child.ts'), mode], {
				cwd: join(__dirname, '..'),
				// Not the test runner's options and loaders: only the child's own heap limit and tsx
				env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_OPTIONS' && !name.startsWith('NODE_TEST'))),
				encoding: 'utf8',
				timeout: 300_000,
			});
			assert.equal(child.status, 0, `${mode}: ${child.stderr.slice(-2000)}`);
			const out = JSON.parse(child.stdout.trim().split('\n').pop()!);
			assert.equal(out.entries, mode === 'pairs' ? SHARD_KEYS_MAX - 10 : Math.floor((SHARD_KEYS_MAX - 10) / 5) * 5);
			assert.equal(out.rows, mode === 'pairs' ? SHARD_KEYS_MAX - 10 : Math.floor((SHARD_KEYS_MAX - 10) / 5) * 4);
			if (mode === 'pairs') assert.ok(out.deliveries > 1, 'it resumed from checkpoints');
		}
	});

	it('queues nothing while the lake is not bound', async () => {
		assert.deepEqual(await startLakeRebuild({} as never, 'system', { scheduled: true }), { job: null, existing: true });
	});
});
