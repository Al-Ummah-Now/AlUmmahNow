/**
 * The hourly analytics lake rebuild (wiki AUN-ANALYTICS-LAKE): raw batch files in an in-memory
 * bucket, the notifications DB on node:sqlite with the processor's migrations, the job's steps run
 * the way the admin-jobs queue runs them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { putLakeObject, LAKE_SCHEMA_VERSION, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
import {
	aggregateEvents,
	rebuildDays,
	runLakeRebuildJob,
	startLakeRebuild,
	totalKey,
	COMPACT_READS,
} from '../src/lib/analytics/lake-rebuild';
import { createSqliteD1 } from './sqlite-d1';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-03T14:25:00Z');

class Bucket implements LakeBucket {
	objects = new Map<string, Uint8Array>();
	async put(key: string, value: string | ArrayBuffer | ArrayBufferView) {
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		this.objects.set(key, new Uint8Array(bytes));
		return {};
	}
	async get(key: string) {
		const bytes = this.objects.get(key);
		if (!bytes) return null;
		const copy = bytes.slice();
		return { arrayBuffer: async () => copy.buffer, text: async () => new TextDecoder().decode(copy) };
	}
	async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const keys = [...this.objects.keys()].filter((k) => k.startsWith(options.prefix ?? '')).sort();
		const start = Number(options.cursor ?? 0);
		const limit = options.limit ?? 1000;
		const truncated = start + limit < keys.length;
		return { objects: keys.slice(start, start + limit).map((key) => ({ key })), truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
	}
	async delete(keys: string | string[]) {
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
	await putLakeObject(bucket, `events/v1/dt=${iso.slice(0, 10)}/hr=${iso.slice(11, 13)}/${String(at).padStart(13, '0')}-b${n}.ndjson.gz`, events);
}

function jobOf(params: Record<string, unknown> = {}) {
	return { id: 'job-1', kind: 'analytics.lake-rebuild', targetKind: 'video', targetId: 'analytics-lake', params, status: 'running', attempts: 1, maxAttempts: 4, nextRunAt: null, lastError: null, result: null, actorId: 'system', createdAt: '', updatedAt: '', finishedAt: null } as never;
}

/** Runs the job's steps until done, the way the admin-jobs consumer does. */
async function runJob(env: Record<string, unknown>, now: number) {
	let params: Record<string, unknown> = { now };
	for (let step = 0; step < 20; step++) {
		const outcome = (await runLakeRebuildJob(env as never, jobOf(params))) as { done: boolean; params?: Record<string, unknown>; result?: Record<string, unknown> };
		if (outcome.done) return outcome.result as any;
		params = outcome.params!;
	}
	throw new Error('job did not finish');
}

describe('analytics lake rebuild', () => {
	it('rebuilds today and the four days before, the oldest final', () => {
		assert.deepEqual(rebuildDays(NOW), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
	});

	it('aggregates each event id once, per video and channel, with distinct qualified viewers', () => {
		const days = ['2026-12-03'];
		const seen = new Set<string>();
		const agg = aggregateEvents(
			[
				view('a', '2026-12-03', { rank_ok: true, viewer_key: 'k1', watch_s: 5 }),
				view('a', '2026-12-03', { rank_ok: true, viewer_key: 'k1', watch_s: 5 }), // redelivered
				view('b', '2026-12-03', { rank_ok: true, viewer_key: 'k1' }), // same viewer again
				view('c', '2026-12-03', { rank_ok: true, viewer_key: 'k2' }),
				watch('d', '2026-12-03', 60),
				visit('e:0', '2026-12-03'),
				view('f', '2026-11-01'), // outside the window
				{ ...view('g', '2026-12-03'), v: 9 } as unknown as LakeEvent,
			],
			days,
			seen,
		);
		const day = agg.days.get('2026-12-03')!;
		assert.equal(day.events, 5);
		assert.equal(day.duplicates, 1);
		assert.equal(day.totals.get(totalKey('video', 'v1', 'views')), 3);
		assert.equal(day.totals.get(totalKey('channel', 'c1', 'views')), 3);
		assert.equal(day.totals.get(totalKey('video', 'v1', 'watch_time')), 65);
		assert.equal(day.totals.get(totalKey('site', 'videos', 'visits')), 1);
		assert.equal(day.viewers.get('v1')!.size, 2);
		assert.equal(agg.outsideWindow, 1);
		assert.equal(agg.unknownSchema, 1);
	});

	it('compacts closed hours, rebuilds exact totals, writes only changes and reconciles with the counters', async () => {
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
		// The counters agree on 11-29 views, not on its watch time
		await db.batch([
			db.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', 'v1', '2026-11-29', 'views', '', 3)"),
			db.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', 'v1', '2026-11-29', 'watch_time', '', 7)"),
		]);

		const summary = await runJob(env, NOW);
		// Closed hours compacted; the open hour's raw file stays, as does the file older than the window
		assert.deepEqual(bucket.keys('events/v1/').map((k) => k.slice(10, 26)), ['dt=2026-11-27/hr', 'dt=2026-12-03/hr']);
		assert.equal(bucket.keys('events/v1/dt=2026-12-03/hr=14/').length, 1);
		assert.equal(summary.compactedObjects, 4);
		assert.equal(bucket.keys('compact/v1/').length, 4);

		const rows = await db.prepare('SELECT day, entity_type, entity_id, metric, value FROM lake_totals ORDER BY day, entity_type, metric').all();
		assert.deepEqual(rows.results, [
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
		assert.equal(final.reconcile.covered, true);
		// channel views/watch time and video watch time have no counter rows here; video views agree
		assert.equal(final.reconcile.checked, 4);
		assert.equal(final.reconcile.mismatched, 3);
		assert.ok(final.reconcile.sample.some((s: any) => s.entity === 'video:v1' && s.metric === 'watch_time' && s.lake === 10 && s.counters === 7));
		const dayRow = await db.prepare("SELECT final, events, duplicates FROM lake_days WHERE day = '2026-11-29'").first();
		assert.deepEqual(dayRow, { final: 1, events: 3, duplicates: 1 });

		// The next hour: the open hour closed; nothing else changed, so only today's rows are written
		const next = await runJob(env, NOW + HOUR);
		assert.equal(next.compactedObjects, 1);
		const today = next.days.find((d: any) => d.day === '2026-12-03');
		assert.equal(today.events, 3);
		assert.equal(today.written, 2); // video and channel views 1 → 2
		assert.equal(next.days.find((d: any) => d.day === '2026-12-01').written, 0);
	});

	it('compacts in bounded steps when many batch files wait', async () => {
		const bucket = new Bucket();
		const env = { ANALYTICS_LAKE: bucket, NOTIFICATIONS_DB: createSqliteD1() };
		const at = Date.parse('2026-12-03T10:00:00Z');
		for (let i = 0; i < COMPACT_READS + 5; i++) await batch(bucket, at + i, [view(`e${i}`, '2026-12-03')], i);
		const first = (await runLakeRebuildJob(env as never, jobOf({ now: NOW }))) as any;
		assert.equal(first.done, false);
		assert.equal(first.params.phase, 'compact');
		assert.equal(first.params.compactedObjects, COMPACT_READS);
		const summary = await runJob(env, NOW);
		assert.equal(summary.days.find((d: any) => d.day === '2026-12-03').events, COMPACT_READS + 5);
	});

	it('queues nothing while the lake is not bound', async () => {
		assert.deepEqual(await startLakeRebuild({} as never, 'system', { scheduled: true }), { job: null, existing: true });
	});
});
