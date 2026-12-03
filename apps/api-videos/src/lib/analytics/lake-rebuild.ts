/**
 * Hourly exact rebuild from the analytics lake (owner decision 2026-12-03 "Lake plan",
 * wiki AUN-ANALYTICS-LAKE). Admin job 'analytics.lake-rebuild' on the admin-jobs queue: retried
 * with backoff, DLQ, and the Jobs page shows each run's state, attempts, next retry and log, with
 * Retry. The hourly cron queues one (startLakeRebuild).
 *
 * One run, in resumable steps (each delivery stays far under the subrequest limit):
 *   1. compact: every closed arrival hour of the window still holding raw batch objects
 *      (events/v1/…, one per queue batch) is merged into compact parts (compact/v1/…), at most
 *      COMPACT_READS objects per delivery; the raw objects are deleted once their part is stored.
 *      A crash between the two only leaves duplicates, which step 2 drops by event_id.
 *   2. rebuild: read the compact parts of arrival days D-4..today once, count each event_id once,
 *      and compute for event days D-4..today: views and watch time per video and channel, visits
 *      (site 'videos'), clicks (site 'short-links') and distinct qualified viewers per video.
 *   3. write: per day, only rows whose value changed are upserted, rows that vanished are
 *      deleted (lake_totals, lake_viewer_days: day-first keys, no scans). Day D-4 is now final.
 *   4. reconcile: per day, each lake total is compared with analytics_daily on its primary key.
 *      A final day that differs (after the lake's first day) raises an Errors page item.
 *
 * Nothing reads these tables for Studio or ranking yet: the cut-over follows 14 days of exact
 * agreement (design P4/P5).
 */
import { reportNeedsAction, resolveNeedsAction, type AdminJob, type ErrorReporterEnv } from '@al-ummah/shared-types';
import {
	LAKE_COMPACT_PREFIX,
	LAKE_EVENTS_PREFIX,
	LAKE_LATE_DAYS,
	LAKE_SCHEMA_VERSION,
	arrivalHourOfKey,
	compactPrefix,
	putLakeObject,
	readLakeObject,
	type LakeBucket,
	type LakeEvent,
} from '@al-ummah/shared-types/analytics-lake';
import { createJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';

export const LAKE_REBUILD_JOB = 'analytics.lake-rebuild' as const;
/** Job target: one rebuild for the whole site. */
export const LAKE_TARGET = { kind: 'video', id: 'analytics-lake' } as const;
/** A scheduled run is skipped when the last one finished less than this long ago. */
export const LAKE_MIN_RUN_INTERVAL_MS = 50 * 60 * 1000;
/** Raw objects read per compaction delivery. */
export const COMPACT_READS = 300;
/** Events per compact part. */
export const COMPACT_PART_EVENTS = 50_000;
/** Compact parts one rebuild delivery may read (the window's arrival hours, a few parts each). */
export const REBUILD_READS = 600;
/** Days before today a run rebuilds: the oldest of them becomes final. */
export const REBUILD_DAYS = LAKE_LATE_DAYS + 1;
/** Days kept in lake_totals and lake_viewer_days (design T9). */
export const TOTALS_KEEP_DAYS = 35;
export const VIEWER_DAYS_KEEP_DAYS = 91;
/** Mismatches kept as examples per day. */
const RECONCILE_SAMPLE = 10;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface LakeRebuildEnv extends JobEnv {
	ANALYTICS_LAKE?: LakeBucket;
	NOTIFICATIONS_DB?: D1Database;
}

export interface LakeRebuildParams {
	/** The run's clock, fixed at its first delivery */
	now?: number;
	phase?: 'compact' | 'rebuild';
	compactedObjects?: number;
	compactedParts?: number;
}

export interface DayReconcile {
	/** Lake totals compared with analytics_daily */
	checked: number;
	mismatched: number;
	/** The lake had events from the start of this day (its first object is older) */
	covered: boolean;
	sample: Array<{ entity: string; metric: string; lake: number; counters: number }>;
}

export interface LakeDaySummary {
	day: string;
	final: boolean;
	events: number;
	duplicates: number;
	totals: number;
	viewerRows: number;
	written: number;
	deleted: number;
	reconcile: DayReconcile;
}

export interface LakeRunSummary {
	at: string;
	compactedObjects: number;
	compactedParts: number;
	partsRead: number;
	badLines: number;
	/** Events outside the rebuilt days (very late, or a clock ahead) */
	outsideWindow: number;
	unknownSchema: number;
	days: LakeDaySummary[];
	ms: number;
}

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Event days a run at `now` rebuilds, oldest first (the first one becomes final). */
export function rebuildDays(now: number): string[] {
	const today = Math.floor(now / DAY_MS) * DAY_MS;
	return Array.from({ length: REBUILD_DAYS + 1 }, (_, i) => utcDay(today - (REBUILD_DAYS - i) * DAY_MS));
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

async function listAll(bucket: LakeBucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
		for (const object of page.objects) keys.push(object.key);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** Keys under a root (events/ or compact/) for the arrival days of the window, closed hours only. */
async function windowKeys(bucket: LakeBucket, root: string, days: string[], closedBefore: number): Promise<string[]> {
	const keys: string[] = [];
	for (const day of days) {
		for (const key of await listAll(bucket, `${root}dt=${day}/`)) {
			const hour = arrivalHourOfKey(key);
			if (hour !== null && hour < closedBefore) keys.push(key);
		}
	}
	return keys;
}

// ---------------------------------------------------------------------------
// 1. Compaction
// ---------------------------------------------------------------------------

/**
 * Merges up to `budget` raw objects of closed hours into compact parts (one or more per hour) and
 * deletes them. Returns what it did and whether raw objects are left.
 */
export async function compactClosedHours(bucket: LakeBucket, now: number, budget = COMPACT_READS): Promise<{ objects: number; parts: number; more: boolean }> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const raw = await windowKeys(bucket, LAKE_EVENTS_PREFIX, rebuildDays(now), closedBefore);
	const take = raw.slice(0, budget);
	const byHour = new Map<number, string[]>();
	for (const key of take) {
		const hour = arrivalHourOfKey(key)!;
		byHour.set(hour, [...(byHour.get(hour) ?? []), key]);
	}
	let parts = 0;
	for (const [hour, keys] of byHour) {
		let events: LakeEvent[] = [];
		let consumed: string[] = [];
		const flush = async () => {
			if (!consumed.length) return;
			// Named after its first raw object: a rerun over the same objects writes the same part again
			const first = consumed[0]!.slice(consumed[0]!.lastIndexOf('/') + 1).replace(/\.ndjson(\.gz)?$/, '');
			if (events.length) {
				await putLakeObject(bucket, `${compactPrefix(hour)}${first}-${consumed.length}.ndjson.gz`, events);
				parts++;
			}
			await bucket.delete(consumed);
			events = [];
			consumed = [];
		};
		for (const key of keys) {
			const read = await readLakeObject(bucket, key);
			if (read) events.push(...read.events);
			consumed.push(key);
			if (events.length >= COMPACT_PART_EVENTS) await flush();
		}
		await flush();
	}
	return { objects: take.length, parts, more: raw.length > take.length };
}

// ---------------------------------------------------------------------------
// 2. Aggregation (pure)
// ---------------------------------------------------------------------------

export interface DayAggregate {
	events: number;
	duplicates: number;
	/** `${entity_type}\u0000${entity_id}\u0000${metric}` → value */
	totals: Map<string, number>;
	/** video id → distinct viewer keys */
	viewers: Map<string, Set<string>>;
}

export interface Aggregation {
	days: Map<string, DayAggregate>;
	outsideWindow: number;
	unknownSchema: number;
}

export const totalKey = (entityType: string, entityId: string, metric: string) => `${entityType}\u0000${entityId}\u0000${metric}`;

function add(totals: Map<string, number>, entityType: string, entityId: string, metric: string, value: number) {
	if (!entityId || !(value > 0)) return;
	const key = totalKey(entityType, entityId, metric);
	totals.set(key, (totals.get(key) ?? 0) + value);
}

/** Adds events to the aggregation, counting each event_id once (across every call). */
export function aggregateEvents(events: Iterable<LakeEvent>, days: string[], seen: Set<string>, into?: Aggregation): Aggregation {
	const out: Aggregation = into ?? { days: new Map(days.map((d) => [d, { events: 0, duplicates: 0, totals: new Map(), viewers: new Map() }])), outsideWindow: 0, unknownSchema: 0 };
	for (const event of events) {
		if (!event || event.v !== LAKE_SCHEMA_VERSION || typeof event.event_id !== 'string') {
			out.unknownSchema++;
			continue;
		}
		const day = out.days.get(event.day);
		if (!day) {
			out.outsideWindow++;
			continue;
		}
		if (seen.has(event.event_id)) {
			day.duplicates++;
			continue;
		}
		seen.add(event.event_id);
		day.events++;
		const entities: Array<[string, string | undefined]> = [['video', event.video_id], ['channel', event.channel_id]];
		switch (event.type) {
			case 'view':
				for (const [type, id] of entities) {
					if (!id) continue;
					add(day.totals, type, id, 'views', 1);
					add(day.totals, type, id, 'watch_time', event.watch_s ?? 0);
				}
				if (event.rank_ok && event.viewer_key && event.video_id) {
					const set = day.viewers.get(event.video_id) ?? new Set<string>();
					set.add(event.viewer_key);
					day.viewers.set(event.video_id, set);
				}
				break;
			case 'watch_time':
				for (const [type, id] of entities) if (id) add(day.totals, type, id, 'watch_time', event.watch_s ?? 0);
				break;
			case 'visit':
				add(day.totals, 'site', event.site ?? 'videos', 'visits', 1);
				break;
			case 'short_link':
				add(day.totals, 'site', event.site ?? 'short-links', 'clicks', 1);
				break;
			default:
				// retention: breakdowns come with the nightly documents (design AN-9)
				break;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// 3. Writes (diff per day)
// ---------------------------------------------------------------------------

const JSON_CHUNK = 500;

function chunks<T>(rows: T[], size = JSON_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
	return out;
}

/** Replaces one day's totals and viewer counts, writing only what changed. */
export async function writeDay(db: D1Database, day: string, agg: DayAggregate): Promise<{ written: number; deleted: number; viewerRows: number }> {
	const current = await db.prepare('SELECT entity_type, entity_id, metric, value FROM lake_totals WHERE day = ?').bind(day).all<{ entity_type: string; entity_id: string; metric: string; value: number }>();
	const before = new Map((current.results ?? []).map((r) => [totalKey(r.entity_type, r.entity_id, r.metric), r.value]));
	const upserts: Array<[string, string, string, string, number]> = [];
	for (const [key, value] of agg.totals) {
		if (before.get(key) === value) continue;
		const [type, id, metric] = key.split('\u0000') as [string, string, string];
		upserts.push([day, type, id, metric, value]);
	}
	const removals = [...before.keys()].filter((key) => !agg.totals.has(key)).map((key) => [day, ...key.split('\u0000')]);

	const viewerNow = new Map([...agg.viewers].map(([video, set]) => [video, set.size]));
	const viewerRows = await db.prepare('SELECT video_id, viewers FROM lake_viewer_days WHERE day = ?').bind(day).all<{ video_id: string; viewers: number }>();
	const viewerBefore = new Map((viewerRows.results ?? []).map((r) => [r.video_id, r.viewers]));
	const viewerUpserts = [...viewerNow].filter(([video, n]) => viewerBefore.get(video) !== n).map(([video, n]) => [day, video, n]);
	const viewerRemovals = [...viewerBefore.keys()].filter((video) => !viewerNow.has(video)).map((video) => [day, video]);

	const statements: D1PreparedStatement[] = [];
	for (const part of chunks(upserts)) {
		statements.push(
			db
				.prepare(
					`INSERT INTO lake_totals (day, entity_type, entity_id, metric, value)
					 SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]'), json_extract(j.value, '$[4]')
					 FROM json_each(?1) AS j WHERE true
					 ON CONFLICT (day, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`,
				)
				.bind(JSON.stringify(part)),
		);
	}
	for (const part of chunks(removals)) {
		statements.push(
			db
				.prepare(
					`DELETE FROM lake_totals WHERE (day, entity_type, entity_id, metric) IN
					 (SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]') FROM json_each(?1) AS j)`,
				)
				.bind(JSON.stringify(part)),
		);
	}
	for (const part of chunks(viewerUpserts)) {
		statements.push(
			db
				.prepare(
					`INSERT INTO lake_viewer_days (day, video_id, viewers)
					 SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]') FROM json_each(?1) AS j WHERE true
					 ON CONFLICT (day, video_id) DO UPDATE SET viewers = excluded.viewers`,
				)
				.bind(JSON.stringify(part)),
		);
	}
	for (const part of chunks(viewerRemovals)) {
		statements.push(
			db
				.prepare(`DELETE FROM lake_viewer_days WHERE (day, video_id) IN (SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM json_each(?1) AS j)`)
				.bind(JSON.stringify(part)),
		);
	}
	if (statements.length) await db.batch(statements);
	return { written: upserts.length + viewerUpserts.length, deleted: removals.length + viewerRemovals.length, viewerRows: viewerNow.size };
}

// ---------------------------------------------------------------------------
// 4. Reconciliation with analytics_daily (primary key seeks only)
// ---------------------------------------------------------------------------

export async function reconcileDay(db: D1Database, day: string, agg: DayAggregate, covered: boolean): Promise<DayReconcile> {
	const rows = [...agg.totals].map(([key, value]) => {
		const [type, id, metric] = key.split('\u0000') as [string, string, string];
		return [type, id, metric, value] as const;
	});
	const result: DayReconcile = { checked: rows.length, mismatched: 0, covered, sample: [] };
	for (const part of chunks(rows)) {
		const found = await db
			.prepare(
				`SELECT json_extract(j.value, '$[0]') AS entity_type, json_extract(j.value, '$[1]') AS entity_id, json_extract(j.value, '$[2]') AS metric,
				        json_extract(j.value, '$[3]') AS lake, COALESCE(a.value, 0) AS counters
				 FROM json_each(?1) AS j
				 LEFT JOIN analytics_daily AS a
				   ON a.entity_type = json_extract(j.value, '$[0]') AND a.entity_id = json_extract(j.value, '$[1]')
				  AND a.day = ?2 AND a.metric = json_extract(j.value, '$[2]') AND a.dim = ''`,
			)
			.bind(JSON.stringify(part), day)
			.all<{ entity_type: string; entity_id: string; metric: string; lake: number; counters: number }>();
		for (const row of found.results ?? []) {
			if (Math.abs(Number(row.lake) - Number(row.counters)) < 1e-6) continue;
			result.mismatched++;
			if (result.sample.length < RECONCILE_SAMPLE) {
				result.sample.push({ entity: `${row.entity_type}:${row.entity_id}`, metric: row.metric, lake: Number(row.lake), counters: Number(row.counters) });
			}
		}
	}
	return result;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** When the lake's oldest stored event arrived (null: the lake is empty). */
async function lakeStart(bucket: LakeBucket): Promise<number | null> {
	const firsts: number[] = [];
	for (const prefix of [LAKE_EVENTS_PREFIX, LAKE_COMPACT_PREFIX]) {
		const page = await bucket.list({ prefix, limit: 1 });
		const hour = page.objects[0] ? arrivalHourOfKey(page.objects[0].key) : null;
		if (hour !== null) firsts.push(hour);
	}
	return firsts.length ? Math.min(...firsts) : null;
}

/** Steps 2 to 4 for the run at `now`. */
export async function rebuildFromLake(bucket: LakeBucket, db: D1Database, now: number, started = Date.now()): Promise<Omit<LakeRunSummary, 'compactedObjects' | 'compactedParts'>> {
	const days = rebuildDays(now);
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	// Compact parts first, then any raw object of a closed hour that compaction has not reached
	const keys = [...(await windowKeys(bucket, LAKE_COMPACT_PREFIX, days, closedBefore)), ...(await windowKeys(bucket, LAKE_EVENTS_PREFIX, days, closedBefore))];
	if (keys.length > REBUILD_READS) {
		throw new Error(`the lake window holds ${keys.length} objects, over the ${REBUILD_READS} one run may read: compaction is behind or traffic needs partitioned rebuilds (wiki AUN-ANALYTICS-LAKE, scale triggers)`);
	}
	const seen = new Set<string>();
	let agg: Aggregation | undefined;
	let badLines = 0;
	for (const key of keys) {
		const read = await readLakeObject(bucket, key);
		if (!read) continue;
		badLines += read.bad;
		agg = aggregateEvents(read.events, days, seen, agg);
	}
	agg ??= aggregateEvents([], days, seen);

	const start = await lakeStart(bucket);
	const rebuiltAt = new Date(now).toISOString();
	const summaries: LakeDaySummary[] = [];
	for (const [index, day] of days.entries()) {
		const dayAgg = agg.days.get(day)!;
		const final = index === 0;
		const write = await writeDay(db, day, dayAgg);
		const covered = start !== null && start < dayStart(day);
		const reconcile = await reconcileDay(db, day, dayAgg, covered);
		await db
			.prepare(
				`INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, rebuilt_at, reconcile) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (day) DO UPDATE SET final = excluded.final, events = excluded.events, duplicates = excluded.duplicates, bad_lines = excluded.bad_lines,
				   objects = excluded.objects, rebuilt_at = excluded.rebuilt_at, reconcile = excluded.reconcile`,
			)
			.bind(day, final ? 1 : 0, dayAgg.events, dayAgg.duplicates, badLines, keys.length, rebuiltAt, JSON.stringify(reconcile))
			.run();
		summaries.push({ day, final, events: dayAgg.events, duplicates: dayAgg.duplicates, totals: dayAgg.totals.size, viewerRows: write.viewerRows, written: write.written, deleted: write.deleted, reconcile });
	}

	// Retention on the day-first keys (a key range, never a scan)
	await db.batch([
		db.prepare('DELETE FROM lake_totals WHERE day < ?').bind(utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_viewer_days WHERE day < ?').bind(utcDay(now - VIEWER_DAYS_KEEP_DAYS * DAY_MS)),
	]);

	return { at: rebuiltAt, partsRead: keys.length, badLines, outsideWindow: agg.outsideWindow, unknownSchema: agg.unknownSchema, days: summaries, ms: Date.now() - started };
}

/** The Errors page item of a final day that does not match the counters (one per day). */
export const reconcileNeedsActionKey = (day: string) => `analytics-lake-reconcile:${day}`;

/** The admin job's handler: compaction steps, then the rebuild. */
export async function runLakeRebuildJob(env: LakeRebuildEnv, job: AdminJob): Promise<JobOutcome> {
	const bucket = env.ANALYTICS_LAKE;
	const db = env.NOTIFICATIONS_DB;
	if (!bucket || !db) throw new Error('ANALYTICS_LAKE or NOTIFICATIONS_DB is not bound');
	const params = (job.params ?? {}) as LakeRebuildParams;
	const now = typeof params.now === 'number' ? params.now : Date.now();
	const compactedObjects = params.compactedObjects ?? 0;
	const compactedParts = params.compactedParts ?? 0;

	if ((params.phase ?? 'compact') === 'compact') {
		const step = await compactClosedHours(bucket, now);
		const next: LakeRebuildParams = { now, compactedObjects: compactedObjects + step.objects, compactedParts: compactedParts + step.parts, phase: step.more ? 'compact' : 'rebuild' };
		return { done: false, params: next as Record<string, unknown>, note: step.more ? `Compacting closed hours (${next.compactedObjects} batch files so far)` : 'Rebuilding the totals' };
	}

	const summary: LakeRunSummary = { compactedObjects, compactedParts, ...(await rebuildFromLake(bucket, db, now)) };
	for (const day of summary.days) {
		if (!day.final || !day.reconcile.covered) continue;
		if (day.reconcile.mismatched > 0) {
			reportNeedsAction('api-videos', env as unknown as ErrorReporterEnv, undefined, {
				key: reconcileNeedsActionKey(day.day),
				source: 'admin-job',
				title: 'Lake totals differ from the counters',
				message: `On ${day.day}, ${day.reconcile.mismatched} of ${day.reconcile.checked} lake totals differ from analytics_daily (e.g. ${day.reconcile.sample
					.slice(0, 3)
					.map((s) => `${s.entity} ${s.metric} lake ${s.lake} / counters ${s.counters}`)
					.join('; ')}). Studio still reads the counters; the lake is not used until days match.`,
				itemType: 'admin-job',
				itemId: job.id,
				itemUrl: '/operations/jobs',
				extra: { day: day.day, mismatched: day.reconcile.mismatched, checked: day.reconcile.checked },
			});
		} else {
			resolveNeedsAction(env as unknown as ErrorReporterEnv, undefined, reconcileNeedsActionKey(day.day));
		}
	}
	logger.info('[Lake] Rebuild run', { ...summary, days: summary.days.map((d) => ({ day: d.day, events: d.events, written: d.written, mismatched: d.reconcile.mismatched })) });
	return { done: true, result: summary as unknown as Record<string, unknown> };
}

/** Recent rebuild jobs, newest first. */
export function lakeRebuildJobs(env: LakeRebuildEnv, limit = 10): Promise<AdminJob[]> {
	return listJobs(env, { targetKind: LAKE_TARGET.kind, targetId: LAKE_TARGET.id, limit });
}

/**
 * Queue a run unless one is queued/running/retrying or (scheduled runs) the last one finished
 * under 50 minutes ago. Nothing to do while the lake is not bound.
 */
export async function startLakeRebuild(env: LakeRebuildEnv, actorId: string, options: { scheduled?: boolean; now?: number } = {}): Promise<{ job: AdminJob | null; existing: boolean }> {
	if (!env.ANALYTICS_LAKE || !env.NOTIFICATIONS_DB) return { job: null, existing: true };
	const jobs = await lakeRebuildJobs(env, 5);
	const active = jobs.find((j) => j.status === 'queued' || j.status === 'running' || j.status === 'retrying');
	if (active) return { job: active, existing: true };
	if (options.scheduled) {
		const now = options.now ?? Date.now();
		const last = jobs.find((j) => j.status === 'succeeded');
		if (last?.finishedAt && now - Date.parse(last.finishedAt) < LAKE_MIN_RUN_INTERVAL_MS) return { job: last, existing: true };
	}
	const job = await createJob(env, { kind: LAKE_REBUILD_JOB, targetKind: LAKE_TARGET.kind, targetId: LAKE_TARGET.id, actorId });
	return { job, existing: false };
}
