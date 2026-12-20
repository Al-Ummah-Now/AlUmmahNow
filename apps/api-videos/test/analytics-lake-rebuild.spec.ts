/**
 * The hourly analytics lake rebuild (wiki AUN-ANALYTICS-LAKE): raw batch files in an in-memory
 * bucket, the notifications DB on node:sqlite with the processor's migrations, the job's steps run
 * the way the admin-jobs queue runs them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { compactShardPrefix, gzipText, putLakeObject, readLakeLines, readLakeObject, LAKE_EVENT_FIELDS, LAKE_SCHEMA_VERSION, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
import {
	aggregateEvents,
	aggregateShardStep,
	aggregatePairs,
	compactClosedHours,
	compareText,
	emptyAggregate,
	flagLakeRebuildFailed,
	rebuildDays,
	reconcileNeedsActionKey,
	describeLine,
	corruptMarkerKey,
	LAKE_CORRUPT_KEY,
	LAKE_CORRUPT_PREFIX,
	runLakeRebuildJob,
	startLakeRebuild,
	totalKey,
	viewerCounts,
	AGG_READS,
	COMPACT_READS,
	LAKE_FAILED_KEY,
	LAKE_QUARANTINE_PREFIX,
	LAKE_REJECTED_KEY,
	LAKE_STARTED_KEY,
	PUBLISH_ROWS,
	SHARD_KEYS_MAX,
} from '../src/lib/analytics/lake-rebuild';
import { createSqliteD1 } from './sqlite-d1';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-03T14:25:00Z');

class Bucket implements LakeBucket {
	objects = new Map<string, Uint8Array>();
	/** R2's etag: a new one on every write */
	etags = new Map<string, string>();
	private writes = 0;
	failDeletes = 0;
	gets = 0;
	lists = 0;
	heads = 0;
	/** R2's head: metadata only, null for a missing key. Set to undefined to test the get fallback. */
	head?: (key: string) => Promise<{ etag?: string; size?: number } | null> = async (key) => {
		this.heads++;
		const bytes = this.objects.get(key);
		return bytes ? { etag: this.etags.get(key), size: bytes.byteLength } : null;
	};
	async put(key: string, value: string | ArrayBuffer | ArrayBufferView, options: { onlyIf?: { etagDoesNotMatch?: string } } = {}) {
		if (options.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		this.objects.set(key, new Uint8Array(bytes));
		this.etags.set(key, `e${++this.writes}`);
		return {};
	}
	async get(key: string) {
		this.gets++;
		const bytes = this.objects.get(key);
		if (!bytes) return null;
		const copy = bytes.slice();
		return { arrayBuffer: async () => copy.buffer, text: async () => new TextDecoder().decode(copy), etag: this.etags.get(key), size: copy.byteLength };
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
		return { objects: all.slice(start, start + limit).map((key) => ({ key, etag: this.etags.get(key)! })), truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
	}
	async delete(keys: string | string[]) {
		if (this.failDeletes > 0) {
			this.failDeletes--;
			throw new Error('R2 delete failed');
		}
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			this.objects.delete(key);
			this.etags.delete(key);
		}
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
	const posts: Array<{ events?: Array<{ action?: { key?: string; version?: string }; message?: string; extra?: Record<string, unknown> }>; resolved?: Array<{ key: string; version?: string }> }> = [];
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
		/** key → each report of it */
		reports: (key: string) => posts.flatMap((p) => (p.events ?? []).filter((e) => e.action?.key === key)),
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

	it('keeps only allowlisted diagnostics of unreadable raw lines (never a value, nested viewer keys included) and raises an Errors page item', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const at = Date.parse('2026-12-03T10:05:00Z');
			const key = `events/v1/dt=2026-12-03/hr=10/${String(at).padStart(13, '0')}-bad.ndjson.gz`;
			const secret = '0123456789abcdef0123456789abcdef';
			const lines =
				[
					JSON.stringify(view('ok', '2026-12-03', { rank_ok: true, viewer_key: secret })),
					`not json ${secret}`,
					JSON.stringify({ ...view('x', '2026-12-03', { viewer_key: secret }), event_id: '' }),
					JSON.stringify({ payload: { viewer_key: secret, deeper: [{ viewer_key: secret }] }, note: `viewer ${secret.toUpperCase()}` }),
					JSON.stringify({ [secret]: 1, [`k${'x'.repeat(100)}`]: 'v' }),
					JSON.stringify([secret]),
					JSON.stringify({ event_id: 'e7', 'someone@example.com': true, '7c9e6679-7425-40de-944b-e07fc1f90ae7': 'x', day: 'not a day' }),
				].join('\n') + '\n';
			await bucket.put(key, await gzipText(lines));
			const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env }, NOW);
			assert.equal(summary.rejectedLines, 6);
			assert.equal(summary.quarantined, 1);
			const copy = bucket.objects.get(`${LAKE_QUARANTINE_PREFIX}${key}.json`);
			assert.ok(copy, 'a diagnostic of the raw file is kept');
			const kept = new TextDecoder().decode(copy!);
			assert.ok(!kept.toLowerCase().includes(secret), 'no viewer key at any depth, in no case');
			assert.ok(!kept.includes('viewer 0') && !kept.includes('"ok"') && !kept.includes('not json') && !kept.includes('e7') && !kept.includes('not a day'), 'and no value at all');
			// Allowlist: every name and every value in the diagnostic is a fixed diagnostic key, a lake
			// schema field, an error kind, a type (with a length) or a whole number; the only free text is
			// the object's own key, at the top. Any input text surviving, whole or in part, fails here.
			const structural = new Set(['key', 'size', 'lines', 'more', 'line', 'length', 'error', 'fields', 'unknown', 'unknownFields', 'position', 'type', '']);
			const errors = new Set(['not-json', 'not-an-object', 'invalid-event']);
			const types = new Set(['null', 'string', 'number', 'boolean', 'object', 'array', 'bigint', 'undefined']);
			const allowedValue = (value: string) => errors.has(value) || types.has(value) || /^(string|array|object):\d+$/.test(value);
			const offending: string[] = [];
			const check = (value: unknown, path: string): void => {
				if (typeof value === 'number') {
					if (!Number.isInteger(value) || value < 0) offending.push(`${path}=${value}`);
				} else if (typeof value === 'string') {
					if (!(path === '.key' ? value === key : allowedValue(value))) offending.push(`${path}=${value}`);
				} else if (Array.isArray(value)) {
					value.forEach((item, i) => check(item, `${path}[${i}]`));
				} else if (value && typeof value === 'object') {
					for (const [name, inner] of Object.entries(value)) {
						if (!structural.has(name) && !LAKE_EVENT_FIELDS.has(name)) offending.push(`${path} name ${name}`);
						check(inner, `${path}.${name}`);
					}
				} else {
					offending.push(`${path}: ${String(value)}`);
				}
			};
			check(JSON.parse(kept), '');
			assert.deepEqual(offending, [], 'only allowlisted names and values: no input text, no field name outside the lake schema');
			const diagnostic = JSON.parse(kept);
			assert.equal(diagnostic.key, key);
			assert.deepEqual(
				diagnostic.lines.map((l: any) => [l.line, l.error]),
				[
					[2, 'not-json'],
					[3, 'invalid-event'],
					[4, 'invalid-event'],
					[5, 'invalid-event'],
					[6, 'not-an-object'],
					[7, 'invalid-event'],
				],
			);
			assert.equal(diagnostic.lines[0].length, `not json ${secret}`.length);
			assert.equal(diagnostic.lines[1].fields.event_id, 'string:0', 'field names with types and lengths');
			assert.equal(diagnostic.lines[1].fields.viewer_key, 'string:32');
			assert.deepEqual(diagnostic.lines[2], { line: 4, length: diagnostic.lines[2].length, error: 'invalid-event', fields: {}, unknown: [{ position: 0, type: 'object' }, { position: 1, type: 'string' }], unknownFields: 2 }, 'unknown fields by position and type only; nested values never');
			assert.deepEqual(diagnostic.lines[3].unknown, [{ position: 0, type: 'number' }, { position: 1, type: 'string' }]);
			assert.deepEqual(diagnostic.lines[5].fields, { event_id: 'string:2', day: 'string:9' }, 'schema fields keep their names');
			assert.deepEqual(diagnostic.lines[5].unknown, [{ position: 1, type: 'boolean' }, { position: 2, type: 'string' }], 'an email or a UUID as a field name is never kept');
			assert.deepEqual(describeLine(JSON.stringify(view('fine', '2026-12-03')), 0), null);
			assert.ok(!bucket.objects.has(key));
			assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, 1);
			const [report] = reports.reports(LAKE_REJECTED_KEY);
			assert.equal(reports.reports(LAKE_REJECTED_KEY).length, 1, 'one plain report for the run');
			assert.match(report!.message!, /6 unreadable lines in 1 batch files/);
			assert.ok(report!.message!.includes(LAKE_QUARANTINE_PREFIX), 'it points at the diagnostics');
			assert.ok(!report!.message!.includes(secret));
		} finally {
			reports.restore();
		}
	});

	it('marks a corrupt raw file or compact part, never deletes it, skips it while its etag is marked and reads a new version; an R2 read error is retried', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			const at = Date.parse('2026-12-03T10:05:00Z');
			// A truncated raw file between two good ones
			await batch(bucket, at, [view('a', '2026-12-03')], 1);
			const broken = `events/v1/dt=2026-12-03/hr=10/${String(at + 1).padStart(13, '0')}-cut.ndjson.gz`;
			const whole = await gzipText(Array.from({ length: 50 }, (_, i) => JSON.stringify(view(`cut${i}`, '2026-12-03', { viewer_key: '0123456789abcdef0123456789abcdef' }))).join('\n'));
			await bucket.put(broken, whole.slice(0, Math.floor(whole.length / 2)));
			await batch(bucket, at + 2, [view('b', '2026-12-03')], 3);
			// A compact part (shard 5) truncated too, with lines before the cut
			const part = `${compactShardPrefix('2026-12-03', 5)}${String(Date.parse('2026-12-03T09:00:00Z')).padStart(13, '0')}-${'f'.repeat(16)}-0.ndjson.gz`;
			const partBytes = await gzipText(Array.from({ length: 2000 }, (_, i) => JSON.stringify(view(`p${i}`, '2026-12-03', { video_id: `pv${i}` }))).join('\n'));
			await bucket.put(part, partBytes.slice(0, partBytes.length - 40));

			// A transient R2 error is not corruption: the step fails (the queue retries it) and nothing is marked
			const get = bucket.get.bind(bucket);
			bucket.get = async (key: string) => {
				if (key === broken) throw new Error('R2 internal error');
				return get(key);
			};
			await assert.rejects(compactClosedHours(bucket, NOW), /R2 internal error/);
			assert.ok(bucket.objects.has(broken));
			assert.deepEqual(bucket.keys(LAKE_CORRUPT_PREFIX), []);
			bucket.get = get;

			const etags = { broken: bucket.etags.get(broken)!, part: bucket.etags.get(part)! };
			const summary = await runJob(env, NOW);
			assert.equal(summary.corruptFiles, 2);
			assert.ok(bucket.objects.has(broken) && bucket.objects.has(part), 'never deleted (the lifecycle rule removes them)');
			assert.deepEqual(bucket.keys(LAKE_CORRUPT_PREFIX), [corruptMarkerKey(broken, etags.broken), corruptMarkerKey(part, etags.part)].sort());
			for (const key of [broken, part]) {
				const marker = JSON.parse(new TextDecoder().decode(bucket.objects.get(corruptMarkerKey(key, etags[key === broken ? 'broken' : 'part']))!));
				assert.deepEqual(Object.keys(marker), ['key', 'etag', 'size', 'error']);
				assert.equal(marker.key, key);
				assert.ok(marker.size > 0);
				assert.match(marker.error, /^[A-Za-z]+(:[A-Za-z0-9_]+)?$/, 'the error class, no message');
			}
			const today = summary.days.find((d: any) => d.day === '2026-12-03');
			assert.equal(today.events, 2, 'the good files count; the corrupt part counts for nothing (the shard was counted again without it)');
			assert.equal(await viewsOn(db, '2026-12-03'), 2);
			assert.equal(reports.reports(LAKE_CORRUPT_KEY).length, 1, 'one plain report for the run');
			assert.match(reports.reports(LAKE_CORRUPT_KEY)[0]!.message!, /found 2 lake files/);
			assert.deepEqual(reports.versions(LAKE_CORRUPT_KEY), [undefined], 'not versioned');

			// The next run skips both without reading them, and reports nothing new
			reports.clear();
			const read: string[] = [];
			bucket.get = async (key: string) => {
				read.push(key);
				return get(key);
			};
			const next = await runJob(env, NOW + HOUR);
			assert.equal(next.corruptFiles, 0);
			assert.ok(!read.includes(broken) && !read.includes(part), 'a marked version is never read again');
			assert.ok(bucket.objects.has(broken) && bucket.objects.has(part));
			assert.deepEqual(reports.reports(LAKE_CORRUPT_KEY), []);
			bucket.get = get;

			// A new version under either key (a new etag) is no longer skipped: both are read and counted
			await bucket.put(broken, await gzipText(`${JSON.stringify(view('fixed', '2026-12-03'))}\n`));
			await bucket.put(part, partBytes);
			const healed = await runJob(env, NOW + 2 * HOUR);
			assert.equal(healed.corruptFiles, 0);
			assert.ok(!bucket.objects.has(broken), 'the new raw version is compacted');
			assert.equal(healed.days.find((d: any) => d.day === '2026-12-03').events, 2003);
		} finally {
			reports.restore();
		}
	});

	for (const lookup of ['head', 'get'] as const) {
		it(`compacts a healthy batch behind any number of marked files (a cursor across steps, exact marker lookups by ${lookup} past the loaded page)`, async () => {
			const bucket = new Bucket();
			if (lookup === 'get') bucket.head = undefined;
			const db = createSqliteD1();
			const at = Date.parse('2026-12-03T09:05:00Z');
			// 1,200 corrupt raw files already marked, at the front of the list; the first 300 also carry a
			// marker of an older version, so one page of markers can't cover the first page of files
			const marked: string[] = [];
			for (let i = 0; i < 1200; i++) {
				const key = `events/v1/dt=2026-12-03/hr=09/${String(at + i).padStart(13, '0')}-m${i}.ndjson.gz`;
				await bucket.put(key, new TextEncoder().encode('not gzip'));
				await bucket.put(corruptMarkerKey(key, bucket.etags.get(key)!), '{}');
				if (i < 300) await bucket.put(corruptMarkerKey(key, 'e0old'), '{}');
				marked.push(key);
			}
			const healthy = await batch(bucket, Date.parse('2026-12-03T10:05:00Z'), [view('h1', '2026-12-03'), view('h2', '2026-12-03')], 1);
			const reads: string[] = [];
			const get = bucket.get.bind(bucket);
			bucket.get = async (key: string) => {
				reads.push(key);
				return get(key);
			};
			const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db }, NOW);
			assert.ok(!bucket.objects.has(healthy), 'the healthy batch is compacted');
			assert.equal(summary.compactedObjects, 1);
			assert.equal(summary.corruptFiles, 0);
			assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, 2);
			assert.equal(await viewsOn(db, '2026-12-03'), 2);
			assert.ok(marked.every((key) => bucket.objects.has(key)), 'marked files stay');
			const readSet = new Set(reads);
			assert.ok(marked.every((key) => !readSet.has(key)), 'and are never read');
			if (lookup === 'head') {
				assert.ok(bucket.heads > 0, 'files past the loaded markers are checked by a HEAD of their exact marker');
				assert.ok(!reads.some((key) => key.startsWith(LAKE_CORRUPT_PREFIX)), 'never by a get');
			} else {
				assert.ok(reads.some((key) => key.startsWith(LAKE_CORRUPT_PREFIX)), 'without head, by a get of their exact marker');
			}

			// One step at a time: a page of only marked files moves the cursor on and asks for another step
			const first = await compactClosedHours(bucket, NOW);
			assert.equal(first.objects, 0);
			assert.equal(first.more, true);
			assert.equal(first.after, marked[999]);
			const second = await compactClosedHours(bucket, NOW, COMPACT_READS, first.after);
			assert.deepEqual([second.more, second.after], [false, marked[1199]], 'the closed hours are exhausted');
		});
	}

	it('never takes a short read for corruption, and leaves an object replaced since its read alone', async () => {
		const bucket = new Bucket();
		const at = Date.parse('2026-12-03T10:05:00Z');
		const raw = await batch(bucket, at, [view('a', '2026-12-03'), view('b', '2026-12-03')], 1);
		const part = `${compactShardPrefix('2026-12-03', 2)}${String(Date.parse('2026-12-03T09:00:00Z')).padStart(13, '0')}-${'e'.repeat(16)}-0.ndjson.gz`;
		await putLakeObject(bucket, part, Array.from({ length: 300 }, (_, i) => view(`s${i}`, '2026-12-03')));
		// R2 ends both bodies 5 bytes early while the object's size says more: a transport problem
		const get = bucket.get.bind(bucket);
		bucket.get = async (key: string) => {
			const object = await get(key);
			if (!object || (key !== raw && key !== part)) return object;
			const short = new Uint8Array(await object.arrayBuffer()).slice(0, -5);
			return { ...object, arrayBuffer: async () => short.slice().buffer, body: new Blob([short]).stream() };
		};
		await assert.rejects(compactClosedHours(bucket, NOW), { name: 'LakeShortReadError' });
		await assert.rejects(readLakeLines(bucket, part, { maxLines: 1e6, maxBytes: 1e9 }), { name: 'LakeShortReadError' });
		await assert.rejects(readLakeLines(bucket, part, { maxLines: 10, maxBytes: 1e9 }).then(() => readLakeLines(bucket, part, { skip: 10, maxLines: 1e6, maxBytes: 1e9 })), { name: 'LakeShortReadError' });
		assert.ok(bucket.objects.has(raw) && bucket.objects.has(part), 'nothing is deleted');
		assert.deepEqual([...bucket.keys(LAKE_QUARANTINE_PREFIX), ...bucket.keys(LAKE_CORRUPT_PREFIX)], [], 'nothing is marked');
		// Read whole, the same objects are fine
		bucket.get = get;
		assert.equal((await compactClosedHours(bucket, NOW)).objects, 1);
		assert.equal((await readLakeLines(bucket, part, { maxLines: 1e6, maxBytes: 1e9 }))!.next, 300);

		// A corrupt file replaced by a good one after the read that found it corrupt: only the old etag is marked
		const broken = `events/v1/dt=2026-12-03/hr=10/${String(at + 5).padStart(13, '0')}-swap.ndjson.gz`;
		const good = await gzipText(`${JSON.stringify(view('swapped', '2026-12-03'))}\n`);
		await bucket.put(broken, good.slice(0, good.length - 8));
		let swapped = false;
		bucket.get = async (key: string) => {
			const object = await get(key);
			if (key === broken && !swapped) {
				swapped = true;
				await bucket.put(broken, good); // a new version (new etag) lands right after this read
			}
			return object;
		};
		const old = bucket.etags.get(broken)!;
		assert.equal((await compactClosedHours(bucket, NOW)).corrupt, 1);
		assert.deepEqual(bucket.objects.get(broken), good, 'the replacement is not deleted');
		assert.deepEqual(bucket.keys(LAKE_CORRUPT_PREFIX), [corruptMarkerKey(broken, old)]);
		bucket.get = get;
		await compactClosedHours(bucket, NOW);
		assert.ok(!bucket.objects.has(broken), 'and is compacted normally next time');
		const ids = (await Promise.all(bucket.keys('compact/v1/day=2026-12-03/').map((k) => readLakeObject(bucket, k)))).flatMap((r) => r!.events.map((e) => e.event_id));
		assert.ok(ids.includes('swapped'));
	});

	it('reports rejected lines once per run that finds them, plainly; unreadable compacted lines once, when their day becomes final', async () => {
		const reports = captureReports();
		try {
			const bucket = new Bucket();
			const db = createSqliteD1();
			const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...reports.env };
			const at = Date.parse('2026-12-03T10:05:00Z');
			const key = `events/v1/dt=2026-12-03/hr=10/${String(at).padStart(13, '0')}-bad.ndjson.gz`;
			await bucket.put(key, await gzipText(`${JSON.stringify(view('ok', '2026-12-03'))}\nnot json\nnor this\n`));
			// Unreadable lines inside a compacted part of the day that becomes final in this run
			const finalDay = rebuildDays(NOW)[0]!;
			const part = `${compactShardPrefix(finalDay, 3)}${String(Date.parse(`${finalDay}T09:00:00Z`)).padStart(13, '0')}-${'c'.repeat(16)}-0.ndjson.gz`;
			await bucket.put(part, await gzipText(`${JSON.stringify(view('f1', finalDay))}\ngarbage\n`));

			const first = await runJob(env, NOW);
			assert.equal(first.rejectedLines, 2);
			assert.equal(first.quarantined, 1);
			const [report] = reports.reports(LAKE_REJECTED_KEY);
			assert.equal(reports.reports(LAKE_REJECTED_KEY).length, 1);
			assert.deepEqual(reports.versions(LAKE_REJECTED_KEY), [undefined], 'plain: never versioned');
			assert.match(report!.message!, /2 unreadable lines in 1 batch files/);
			assert.match(report!.message!, new RegExp(`1 lines of compacted files for ${finalDay}`));
			assert.deepEqual(report!.extra, { rejectedLines: 2, quarantined: 1, compactUnreadable: 1, quarantinePrefix: LAKE_QUARANTINE_PREFIX });

			// The next run finds nothing new: nothing is reported (the final day's lines were reported already)
			reports.clear();
			const second = await runJob(env, NOW + HOUR);
			assert.equal(second.rejectedLines, 0);
			assert.deepEqual(reports.reports(LAKE_REJECTED_KEY), []);

			// Without a reporter (no URL or no key) the run still finishes
			await bucket.put(key, await gzipText('not json\n'));
			for (const without of [{}, { ERRORS_INGEST_URL: reports.env.ERRORS_INGEST_URL }, { INTERNAL_API_KEY: reports.env.INTERNAL_API_KEY }]) {
				const summary = await runJob({ ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db, ...without }, NOW + 2 * HOUR);
				assert.ok(summary.at);
			}
			assert.equal(await flagLakeRebuildFailed({}, { id: 'job-9', kind: 'analytics.lake-rebuild', params: { now: NOW } }, 'boom'), false, 'not delivered');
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

	it('counts a shard again when the part it stopped inside is gone or replaced on resume', async () => {
		const day = '2026-12-03';
		const hour = String(Date.parse('2026-12-03T10:00:00Z')).padStart(13, '0');
		const small = () => ({ lists: 100, reads: 200, lines: 100, bytes: 64 << 20 });
		const state = `state/v1/run=${NOW}/day=${day}/shard=0/`;
		const read = (bucket: Bucket, key: string) => JSON.parse(new TextDecoder().decode(bucket.objects.get(key)!));
		for (const change of ['replaced', 'missing', 'unchanged'] as const) {
			const bucket = new Bucket();
			const partA = `${compactShardPrefix(day, 0)}${hour}-${'0'.repeat(16)}-0.ndjson.gz`;
			const partB = `${compactShardPrefix(day, 0)}${hour}-${'1'.repeat(16)}-0.ndjson.gz`;
			await putLakeObject(bucket, partA, Array.from({ length: 150 }, (_, i) => view(`a${i}`, day)));
			await putLakeObject(bucket, partB, Array.from({ length: 30 }, (_, i) => view(`b${i}`, day)));
			assert.deepEqual(await aggregateShardStep(bucket, NOW, day, 0, small(), false), { done: false, corrupt: 0 });
			const cur = read(bucket, `${state}partial/index.json`).cur;
			assert.deepEqual({ key: cur.key, line: cur.line, etag: cur.etag, size: cur.size }, { key: partA, line: 100, etag: bucket.etags.get(partA), size: bucket.objects.get(partA)!.byteLength }, 'the checkpoint records which version of the part it read');
			if (change === 'replaced') await putLakeObject(bucket, partA, Array.from({ length: 80 }, (_, i) => view(`r${i}`, day)));
			if (change === 'missing') await bucket.delete(partA);
			let done = false;
			for (let step = 0; step < 20 && !done; step++) done = (await aggregateShardStep(bucket, NOW, day, 0, small(), true)).done;
			assert.ok(done);
			const final = read(bucket, `${state}final/index.json`);
			// Spliced, the replaced part would count a0–a99 and nothing of the new version (130), the missing one a0–a99 (130)
			assert.equal(final.events, { replaced: 80 + 30, missing: 30, unchanged: 150 + 30 }[change], change);
			assert.equal(final.parts, { replaced: 2, missing: 1, unchanged: 2 }[change], change);
		}
	});

	it('keeps finalized viewer counts when an older run finalizes the day while a newer one is counting it', async () => {
		const bucket = new Bucket();
		const db = createSqliteD1();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: db };
		await batch(bucket, Date.parse('2026-11-29T10:05:00Z'), [view('p1', '2026-11-29', { rank_ok: true, viewer_key: 'k1' }), view('p2', '2026-11-29', { rank_ok: true, viewer_key: 'k2' })], 1);
		// Run B (15:25) compacts and reads that 2026-11-29's viewer counts are not final yet
		const runB = NOW + HOUR;
		let params: Record<string, unknown> = { now: runB };
		while ((params.phase ?? 'compact') === 'compact') params = ((await runLakeRebuildJob(env as never, jobOf(params), runB)) as Outcome).params!;
		assert.deepEqual(params.viewersFinal, []);
		// Run A (14:25) finishes meanwhile: it finalizes the day's viewer counts and deletes its pairs
		await runJob(env, NOW);
		const finalized = [{ day: '2026-11-29', video_id: 'v1', viewers: 2 }];
		assert.deepEqual((await viewersOf(db)).filter((r: any) => r.day === '2026-11-29'), finalized);
		assert.deepEqual(bucket.keys('viewers/v1/day=2026-11-29/'), []);
		// B counts no pairs and publishes later (newer checked_at): the final counts stay
		const summary = await runJob(env, runB, params);
		assert.equal(summary.days.find((d: any) => d.day === '2026-11-29').published, true);
		assert.deepEqual((await viewersOf(db)).filter((r: any) => r.day === '2026-11-29'), finalized);
		const row = await db.prepare("SELECT viewers_gen, viewers_final, checked_at FROM lake_days WHERE day = '2026-11-29'").first();
		assert.deepEqual({ ...row }, { viewers_gen: new Date(NOW).toISOString(), viewers_final: 1, checked_at: new Date(runB).toISOString() });
		assert.deepEqual((await db.prepare("SELECT DISTINCT gen FROM lake_viewer_days WHERE day = '2026-11-29'").all()).results, [{ gen: new Date(NOW).toISOString() }], "B's kept-out generation is deleted, never activated");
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
		// and resumes, then merged for publishing, in a child process that measures what the rebuild
		// itself holds (see the child). Measured 2026-12-20 on Node 22 and 25: 16 to 19 MB at its
		// reads and writes, and up to 4.5 MB still held when a delivery returns (14 MB when a delivery
		// left its working set behind for the next one to load beside).
		// The heap cap is the backstop for what happens between reads and writes, such as sorting. It
		// covers about 38 MB of this harness (tsx, the modules) too. --max-old-space-size alone leaves
		// out the young generation, whose size differs between Node versions and which moves its
		// garbage over in bursts that can run into the cap; at 1 MB the cap is the whole heap.
		for (const mode of ['pairs', 'events']) {
			const child = spawnSync(process.execPath, ['--conditions=import', '--import', 'tsx', '--max-old-space-size=80', '--max-semi-space-size=1', '--expose-gc', join(__dirname, 'lake-memory-ceiling.child.ts'), mode], {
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
			const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
			assert.ok(out.live > 0 && out.live < 32e6, `${mode}: the rebuild held ${mb(out.live)}`);
			assert.ok(out.carried < 8e6, `${mode}: ${mb(out.carried)} still held after a delivery returned`);
			if (mode === 'pairs') assert.ok(out.deliveries > 1, 'it resumed from checkpoints');
		}
	});

	it('queues nothing while the lake is not bound', async () => {
		assert.deepEqual(await startLakeRebuild({} as never, 'system', { scheduled: true }), { job: null, existing: true });
	});
});
