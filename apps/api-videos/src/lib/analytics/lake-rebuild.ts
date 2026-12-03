/**
 * Hourly exact rebuild from the analytics lake (owner decision 2026-12-03 "Lake plan",
 * wiki AUN-ANALYTICS-LAKE). Admin job 'analytics.lake-rebuild' on the admin-jobs queue: retried
 * with backoff, DLQ, and the Jobs page shows each run's state, attempts, next retry and log, with
 * Retry. The hourly cron queues one (startLakeRebuild).
 *
 * A run works on one snapshot, `now` (fixed at its first delivery; a run older than
 * LAKE_RUN_MAX_AGE_MS starts a fresh one), in resumable steps that each do bounded work:
 *   1. compact: raw batch objects (events/v1/…) of closed arrival hours, oldest first, at most
 *      COMPACT_READS per delivery, are split by event day and shard into compact parts
 *      (compact/v1/day=D/shard=N/…). A part is named after a hash of the raw objects actually
 *      read and is never overwritten (create-only), so overlapping or interrupted deliveries can
 *      only leave duplicate events, which step 2 drops by event_id. Raw objects are deleted after
 *      their parts exist.
 *   2. aggregate: one (day, shard) at a time, up to STEP_EVENTS events per delivery: each event_id
 *      counted once; views and watch time per video and channel, visits (site 'videos'), clicks
 *      (site 'short-links') and distinct qualified viewers per video (a viewer's events share a
 *      shard, so per-shard distinct counts add up). Each shard's result is checkpointed in R2
 *      (state/v1/run=<now>/…). A shard above SHARD_EVENTS_MAX fails loudly (raise LAKE_SHARDS).
 *   3. publish: per day, the shard results are summed and only changed rows are written
 *      (lake_totals, lake_viewer_days; day-first keys, no scans), with the day's lake_days row,
 *      in one D1 batch fenced on the lake_days.rebuilt_at it read: a run never publishes over a
 *      newer run, and a concurrent publish makes it re-read. Day D-4 is final.
 *   4. reconcile (the final day, once the lake covers it): both directions against
 *      analytics_daily, paged: every lake total on its primary key, then every counters total
 *      (partial index idx_analytics_daily_day_totals) that the lake lacks. A difference raises an
 *      Errors page item for the day.
 *
 * Nothing reads these tables for Studio or ranking until the reconcile has been clean for 14
 * final days (decision AL-D3).
 */
import { reportNeedsAction, resolveNeedsAction, type AdminJob, type ErrorReporterEnv } from '@al-ummah/shared-types';
import {
	LAKE_EVENTS_PREFIX,
	LAKE_LATE_DAYS,
	LAKE_SCHEMA_VERSION,
	LAKE_SHARDS,
	arrivalHourOfKey,
	compactShardPrefix,
	lakeShardOf,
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

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** A scheduled run is skipped when the last one finished less than this long ago. */
export const LAKE_MIN_RUN_INTERVAL_MS = 50 * 60 * 1000;
/** A run whose snapshot is older than this starts again from a fresh one (a late Retry, a long outage). */
export const LAKE_RUN_MAX_AGE_MS = 2 * HOUR_MS;
/** Raw objects compacted per delivery. */
export const COMPACT_READS = 300;
/** Events per compact part. */
export const COMPACT_PART_EVENTS = 50_000;
/** Events one delivery aggregates before it checkpoints (a shard is never split). */
export const STEP_EVENTS = 200_000;
/** Events (with duplicates) one shard of one day may hold; above it the run fails: raise LAKE_SHARDS. */
export const SHARD_EVENTS_MAX = 600_000;
/** Rows per reconcile query, and queries per delivery. */
export const RECONCILE_PAGE = 2_000;
const RECONCILE_QUERIES = 10;
/** Days before today a run rebuilds: the oldest of them becomes final. */
export const REBUILD_DAYS = LAKE_LATE_DAYS + 1;
/** Days kept in lake_totals and lake_viewer_days (design T9). */
export const TOTALS_KEEP_DAYS = 35;
export const VIEWER_DAYS_KEEP_DAYS = 91;
/** Mismatches kept as examples per day. */
const RECONCILE_SAMPLE = 10;
/** Per-run checkpoints (deleted when the run ends; a lifecycle rule removes leftovers). */
export const LAKE_STATE_PREFIX = 'state/v1/';
/** When the lake's first raw object arrived (written once, by the first compaction). */
export const LAKE_STARTED_KEY = 'meta/v1/started';
/** The Errors page item of a run that failed for good (one item, however many runs fail). */
export const LAKE_FAILED_KEY = 'analytics-lake-rebuild';

export interface LakeRebuildEnv extends JobEnv {
	ANALYTICS_LAKE?: LakeBucket;
	NOTIFICATIONS_DB?: D1Database;
}

export interface DayReconcile {
	/** Totals compared (lake totals, plus counters totals the lake lacks) */
	checked: number;
	mismatched: number;
	/** The lake had events from before the start of this day */
	covered: boolean;
	sample: Array<{ entity: string; metric: string; lake: number; counters: number }>;
}

export interface LakeDaySummary {
	day: string;
	final: boolean;
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
	totals: number;
	viewerRows: number;
	written: number;
	deleted: number;
	/** False when a newer run had already published this day (nothing written) */
	published: boolean;
	reconcile?: DayReconcile;
}

interface ReconcileProgress {
	day: string;
	pass: 'lake' | 'counters';
	after: [string, string, string] | null;
	result: DayReconcile;
}

export interface LakeRebuildParams {
	/** The run's snapshot, fixed at its first delivery */
	now?: number;
	phase?: 'compact' | 'aggregate' | 'publish' | 'reconcile';
	compactedObjects?: number;
	compactedParts?: number;
	/** aggregate: next day index * LAKE_SHARDS + shard; publish: next day index */
	cursor?: number;
	days?: LakeDaySummary[];
	reconcile?: ReconcileProgress | null;
	restarted?: number;
}

export interface LakeRunSummary {
	at: string;
	compactedObjects: number;
	compactedParts: number;
	days: LakeDaySummary[];
	restarted: number;
}

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Event days a run at `now` rebuilds, oldest first (the first one becomes final). */
export function rebuildDays(now: number): string[] {
	const today = Math.floor(now / DAY_MS) * DAY_MS;
	return Array.from({ length: REBUILD_DAYS + 1 }, (_, i) => utcDay(today - (REBUILD_DAYS - i) * DAY_MS));
}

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

async function deleteKeys(bucket: LakeBucket, keys: string[]): Promise<void> {
	for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

async function sha256Hex(text: string, chars = 16): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
	return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, chars);
}

// ---------------------------------------------------------------------------
// 1. Compaction
// ---------------------------------------------------------------------------

/** When the lake began (the first compacted arrival hour), or its oldest raw object's hour, or null. */
export async function lakeStartedAt(bucket: LakeBucket): Promise<number | null> {
	const stored = await bucket.get(LAKE_STARTED_KEY);
	if (stored) {
		const at = Date.parse((await stored.text()).trim());
		if (Number.isFinite(at)) return at;
	}
	const page = await bucket.list({ prefix: LAKE_EVENTS_PREFIX, limit: 1 });
	return page.objects[0] ? arrivalHourOfKey(page.objects[0].key) : null;
}

const validEvent = (event: LakeEvent | null | undefined): event is LakeEvent =>
	!!event && typeof event.event_id === 'string' && !!event.event_id && typeof event.day === 'string' && DAY_RE.test(event.day);

/**
 * Splits up to `budget` raw objects of closed arrival hours (oldest first) into create-only compact
 * parts per event day and shard, then deletes them. Returns what it did and whether raw objects of
 * closed hours are left.
 */
export async function compactClosedHours(
	bucket: LakeBucket,
	now: number,
	budget = COMPACT_READS,
): Promise<{ objects: number; parts: number; dropped: number; more: boolean }> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const page = await bucket.list({ prefix: LAKE_EVENTS_PREFIX, limit: budget });
	const take: string[] = [];
	for (const object of page.objects) {
		const hour = arrivalHourOfKey(object.key);
		if (hour === null || hour >= closedBefore) break; // keys sort by arrival: the rest are open
		take.push(object.key);
	}
	const more = page.truncated && take.length === page.objects.length;
	if (!take.length) return { objects: 0, parts: 0, dropped: 0, more: false };

	if (!(await bucket.get(LAKE_STARTED_KEY))) {
		await bucket.put(LAKE_STARTED_KEY, new Date(arrivalHourOfKey(take[0]!)!).toISOString(), {
			httpMetadata: { contentType: 'text/plain' },
			onlyIf: { etagDoesNotMatch: '*' },
		});
	}

	const byHour = new Map<number, string[]>();
	for (const key of take) {
		const hour = arrivalHourOfKey(key)!;
		byHour.set(hour, [...(byHour.get(hour) ?? []), key]);
	}
	let parts = 0;
	let dropped = 0;
	for (const [hour, keys] of byHour) {
		const read: string[] = [];
		const groups = new Map<string, LakeEvent[]>();
		for (const key of keys) {
			const object = await readLakeObject(bucket, key);
			if (!object) continue; // another delivery compacted it already
			read.push(key);
			dropped += object.bad;
			for (const event of object.events) {
				if (!validEvent(event)) {
					dropped++;
					continue;
				}
				const group = `${event.day}|${lakeShardOf(event)}`;
				const list = groups.get(group) ?? [];
				list.push(event);
				groups.set(group, list);
			}
		}
		if (!read.length) continue;
		// The part's identity is the set of raw objects it holds: a rerun over the same objects names
		// the same parts (create-only: no-op), a delivery that read fewer objects writes other parts
		const tag = await sha256Hex(read.join('\n'));
		const stamp = String(hour).padStart(13, '0');
		for (const [group, events] of groups) {
			const [day, shard] = group.split('|') as [string, string];
			for (let i = 0; i * COMPACT_PART_EVENTS < events.length; i++) {
				await putLakeObject(bucket, `${compactShardPrefix(day, Number(shard))}${stamp}-${tag}-${i}.ndjson.gz`, events.slice(i * COMPACT_PART_EVENTS, (i + 1) * COMPACT_PART_EVENTS), { createOnly: true });
				parts++;
			}
		}
		await deleteKeys(bucket, read);
	}
	return { objects: take.length, parts, dropped, more };
}

// ---------------------------------------------------------------------------
// 2. Aggregation
// ---------------------------------------------------------------------------

export interface ShardAggregate {
	events: number;
	duplicates: number;
	unknownSchema: number;
	/** `${entity_type}\u0000${entity_id}\u0000${metric}` → value */
	totals: Map<string, number>;
	/** video id → distinct viewer keys */
	viewers: Map<string, Set<string>>;
}

export const totalKey = (entityType: string, entityId: string, metric: string) => `${entityType}\u0000${entityId}\u0000${metric}`;

export const emptyAggregate = (): ShardAggregate => ({ events: 0, duplicates: 0, unknownSchema: 0, totals: new Map(), viewers: new Map() });

function add(totals: Map<string, number>, entityType: string, entityId: string, metric: string, value: number) {
	if (!entityId || !(value > 0)) return;
	const key = totalKey(entityType, entityId, metric);
	totals.set(key, (totals.get(key) ?? 0) + value);
}

/** Adds one day's events to `into`, counting each event_id once (across every call with the same `seen`). */
export function aggregateEvents(events: Iterable<LakeEvent>, day: string, seen: Set<string>, into: ShardAggregate = emptyAggregate()): ShardAggregate {
	for (const event of events) {
		if (!event || event.v !== LAKE_SCHEMA_VERSION || typeof event.event_id !== 'string' || event.day !== day) {
			into.unknownSchema++;
			continue;
		}
		if (seen.has(event.event_id)) {
			into.duplicates++;
			continue;
		}
		seen.add(event.event_id);
		into.events++;
		const entities: Array<[string, string | undefined]> = [['video', event.video_id], ['channel', event.channel_id]];
		switch (event.type) {
			case 'view':
				for (const [type, id] of entities) {
					if (!id) continue;
					add(into.totals, type, id, 'views', 1);
					add(into.totals, type, id, 'watch_time', event.watch_s ?? 0);
				}
				if (event.rank_ok && event.viewer_key && event.video_id) {
					const set = into.viewers.get(event.video_id) ?? new Set<string>();
					set.add(event.viewer_key);
					into.viewers.set(event.video_id, set);
				}
				break;
			case 'watch_time':
				for (const [type, id] of entities) if (id) add(into.totals, type, id, 'watch_time', event.watch_s ?? 0);
				break;
			case 'visit':
				add(into.totals, 'site', event.site ?? 'videos', 'visits', 1);
				break;
			case 'short_link':
				add(into.totals, 'site', event.site ?? 'short-links', 'clicks', 1);
				break;
			default:
				// retention: breakdowns come with the nightly documents (design AN-9)
				break;
		}
	}
	return into;
}

/** A shard's checkpoint (R2 JSON). */
interface ShardState {
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
	totals: Array<[string, string, string, number]>;
	viewers: Array<[string, number]>;
}

const stateKey = (now: number, day: string, shard: number) => `${LAKE_STATE_PREFIX}run=${now}/day=${day}/shard=${shard}.json`;

/** Aggregates one shard of one day from its compact parts of closed hours and checkpoints it. */
export async function aggregateShard(bucket: LakeBucket, now: number, day: string, shard: number): Promise<ShardState> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const keys = (await listAll(bucket, compactShardPrefix(day, shard))).filter((key) => {
		const hour = arrivalHourOfKey(key);
		return hour !== null && hour < closedBefore;
	});
	const seen = new Set<string>();
	const agg = emptyAggregate();
	let badLines = 0;
	let parts = 0;
	for (const key of keys) {
		const read = await readLakeObject(bucket, key);
		if (!read) continue;
		parts++;
		badLines += read.bad;
		aggregateEvents(read.events, day, seen, agg);
		if (agg.events + agg.duplicates > SHARD_EVENTS_MAX) {
			throw new Error(`analytics lake shard ${shard} of ${day} holds over ${SHARD_EVENTS_MAX} events: raise LAKE_SHARDS (wiki AUN-ANALYTICS-LAKE, scale triggers)`);
		}
	}
	const state: ShardState = {
		events: agg.events,
		duplicates: agg.duplicates,
		unknownSchema: agg.unknownSchema,
		badLines,
		parts,
		totals: [...agg.totals].map(([key, value]) => [...(key.split('\u0000') as [string, string, string]), value]),
		viewers: [...agg.viewers].map(([video, set]) => [video, set.size]),
	};
	await bucket.put(stateKey(now, day, shard), JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
	return state;
}

// ---------------------------------------------------------------------------
// 3. Publish (diff per day, fenced)
// ---------------------------------------------------------------------------

const JSON_CHUNK = 500;

function chunks<T>(rows: T[], size = JSON_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
	return out;
}

export interface DayTotals {
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
	totals: Map<string, number>;
	viewers: Map<string, number>;
}

/** Sums a day's shard checkpoints (all LAKE_SHARDS must exist). */
async function readDayTotals(bucket: LakeBucket, now: number, day: string): Promise<DayTotals> {
	const out: DayTotals = { events: 0, duplicates: 0, unknownSchema: 0, badLines: 0, parts: 0, totals: new Map(), viewers: new Map() };
	for (let shard = 0; shard < LAKE_SHARDS; shard++) {
		const object = await bucket.get(stateKey(now, day, shard));
		if (!object) throw new Error(`analytics lake checkpoint missing for ${day} shard ${shard}`);
		const state = JSON.parse(await object.text()) as ShardState;
		out.events += state.events;
		out.duplicates += state.duplicates;
		out.unknownSchema += state.unknownSchema;
		out.badLines += state.badLines;
		out.parts += state.parts;
		for (const [type, id, metric, value] of state.totals) {
			const key = totalKey(type, id, metric);
			out.totals.set(key, (out.totals.get(key) ?? 0) + value);
		}
		// A viewer's events share one shard: per-shard distinct counts add up
		for (const [video, n] of state.viewers) out.viewers.set(video, (out.viewers.get(video) ?? 0) + n);
	}
	return out;
}

/**
 * Replaces one day's totals, viewer counts and lake_days row, writing only what changed, in one
 * batch that applies only while lake_days.rebuilt_at is still what this call read. Returns
 * published: false when a newer run already published the day.
 */
export async function writeDay(
	db: D1Database,
	day: string,
	agg: DayTotals,
	run: { rebuiltAt: string; final: boolean },
): Promise<{ published: boolean; written: number; deleted: number; viewerRows: number }> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const fence = await db.prepare('SELECT rebuilt_at FROM lake_days WHERE day = ?').bind(day).first<{ rebuilt_at: string }>();
		const seen = fence?.rebuilt_at ?? '';
		if (seen > run.rebuiltAt) return { published: false, written: 0, deleted: 0, viewerRows: 0 };

		const current = await db.prepare('SELECT entity_type, entity_id, metric, value FROM lake_totals WHERE day = ?').bind(day).all<{ entity_type: string; entity_id: string; metric: string; value: number }>();
		const before = new Map((current.results ?? []).map((r) => [totalKey(r.entity_type, r.entity_id, r.metric), r.value]));
		const upserts: Array<[string, string, string, number]> = [];
		for (const [key, value] of agg.totals) {
			if (before.get(key) === value) continue;
			const [type, id, metric] = key.split('\u0000') as [string, string, string];
			upserts.push([type, id, metric, value]);
		}
		const removals = [...before.keys()].filter((key) => !agg.totals.has(key)).map((key) => key.split('\u0000'));
		const viewerRows = await db.prepare('SELECT video_id, viewers FROM lake_viewer_days WHERE day = ?').bind(day).all<{ video_id: string; viewers: number }>();
		const viewerBefore = new Map((viewerRows.results ?? []).map((r) => [r.video_id, r.viewers]));
		const viewerUpserts = [...agg.viewers].filter(([video, n]) => viewerBefore.get(video) !== n);
		const viewerRemovals = [...viewerBefore.keys()].filter((video) => !agg.viewers.has(video));

		// Every statement applies only while the day's lake_days row is the one read above
		const guard = `COALESCE((SELECT rebuilt_at FROM lake_days WHERE day = ?2), '') = ?3`;
		const statements: D1PreparedStatement[] = [];
		for (const part of chunks(upserts)) {
			statements.push(
				db
					.prepare(
						`INSERT INTO lake_totals (day, entity_type, entity_id, metric, value)
						 SELECT ?2, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
						 FROM json_each(?1) AS j WHERE ${guard}
						 ON CONFLICT (day, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`,
					)
					.bind(JSON.stringify(part), day, seen),
			);
		}
		for (const part of chunks(removals)) {
			statements.push(
				db
					.prepare(
						`DELETE FROM lake_totals WHERE day = ?2 AND (entity_type, entity_id, metric) IN
						 (SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]') FROM json_each(?1) AS j) AND ${guard}`,
					)
					.bind(JSON.stringify(part), day, seen),
			);
		}
		for (const part of chunks(viewerUpserts)) {
			statements.push(
				db
					.prepare(
						`INSERT INTO lake_viewer_days (day, video_id, viewers)
						 SELECT ?2, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]') FROM json_each(?1) AS j WHERE ${guard}
						 ON CONFLICT (day, video_id) DO UPDATE SET viewers = excluded.viewers`,
					)
					.bind(JSON.stringify(part), day, seen),
			);
		}
		for (const part of chunks(viewerRemovals)) {
			statements.push(
				db
					.prepare(`DELETE FROM lake_viewer_days WHERE day = ?2 AND video_id IN (SELECT j.value FROM json_each(?1) AS j) AND ${guard}`)
					.bind(JSON.stringify(part), day, seen),
			);
		}
		// Last: the day's row (its rebuilt_at is the fence the statements above read)
		statements.push(
			db
				.prepare(
					`INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, rebuilt_at, reconcile)
					 SELECT ?2, ?4, ?5, ?6, ?7, ?8, ?9, NULL WHERE ${guard}
					 ON CONFLICT (day) DO UPDATE SET final = excluded.final, events = excluded.events, duplicates = excluded.duplicates,
					   bad_lines = excluded.bad_lines, objects = excluded.objects, rebuilt_at = excluded.rebuilt_at, reconcile = NULL`,
				)
				.bind(null, day, seen, run.final ? 1 : 0, agg.events, agg.duplicates, agg.badLines, agg.parts, run.rebuiltAt),
		);
		await db.batch(statements);
		const after = await db.prepare('SELECT rebuilt_at FROM lake_days WHERE day = ?').bind(day).first<{ rebuilt_at: string }>();
		if (after?.rebuilt_at === run.rebuiltAt) {
			return { published: true, written: upserts.length + viewerUpserts.length, deleted: removals.length + viewerRemovals.length, viewerRows: agg.viewers.size };
		}
		// Another run published in between: read again (and stop if it was newer)
	}
	throw new Error(`analytics lake day ${day} kept changing while it was published`);
}

// ---------------------------------------------------------------------------
// 4. Reconciliation with analytics_daily (key-ordered pages, no scans)
// ---------------------------------------------------------------------------

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function noteMismatch(result: DayReconcile, entity: string, metric: string, lake: number, counters: number) {
	result.mismatched++;
	if (result.sample.length < RECONCILE_SAMPLE) result.sample.push({ entity, metric, lake, counters });
}

/**
 * Runs up to `queries` pages of the day's reconcile. Pass 'lake' walks lake_totals on its key and
 * looks each total up in analytics_daily by primary key; pass 'counters' walks the counters' day
 * totals (partial index) and counts those the lake lacks. Returns the progress, done when after is null in pass 'counters'.
 */
export async function reconcileStep(db: D1Database, progress: ReconcileProgress, queries = RECONCILE_QUERIES): Promise<{ progress: ReconcileProgress; done: boolean }> {
	let { pass, after } = progress;
	const result = progress.result;
	for (let q = 0; q < queries; q++) {
		const [t, i, m] = after ?? ['', '', ''];
		if (pass === 'lake') {
			const page = await db
				.prepare(
					`SELECT l.entity_type, l.entity_id, l.metric, l.value AS lake, COALESCE(a.value, 0) AS counters
					 FROM lake_totals AS l
					 LEFT JOIN analytics_daily AS a
					   ON a.entity_type = l.entity_type AND a.entity_id = l.entity_id AND a.day = l.day AND a.metric = l.metric AND a.dim = ''
					 WHERE l.day = ?1 AND (l.entity_type, l.entity_id, l.metric) > (?2, ?3, ?4)
					 ORDER BY l.entity_type, l.entity_id, l.metric LIMIT ?5`,
				)
				.bind(progress.day, t, i, m, RECONCILE_PAGE)
				.all<{ entity_type: string; entity_id: string; metric: string; lake: number; counters: number }>();
			const rows = page.results ?? [];
			for (const row of rows) {
				result.checked++;
				if (!near(Number(row.lake), Number(row.counters))) noteMismatch(result, `${row.entity_type}:${row.entity_id}`, row.metric, Number(row.lake), Number(row.counters));
			}
			if (rows.length < RECONCILE_PAGE) {
				pass = 'counters';
				after = null;
			} else {
				const last = rows[rows.length - 1]!;
				after = [last.entity_type, last.entity_id, last.metric];
			}
			continue;
		}
		const page = await db
			.prepare(
				`SELECT a.entity_type, a.entity_id, a.metric, a.value AS counters, l.value AS lake
				 FROM analytics_daily AS a INDEXED BY idx_analytics_daily_day_totals
				 LEFT JOIN lake_totals AS l
				   ON l.day = a.day AND l.entity_type = a.entity_type AND l.entity_id = a.entity_id AND l.metric = a.metric
				 WHERE a.day = ?1 AND a.dim = '' AND a.metric IN ('views', 'watch_time', 'visits', 'clicks')
				   AND (a.entity_type, a.entity_id, a.metric) > (?2, ?3, ?4)
				 ORDER BY a.entity_type, a.entity_id, a.metric LIMIT ?5`,
			)
			.bind(progress.day, t, i, m, RECONCILE_PAGE)
			.all<{ entity_type: string; entity_id: string; metric: string; counters: number; lake: number | null }>();
		const rows = page.results ?? [];
		for (const row of rows) {
			// Rows the lake rebuilds: video/channel views and watch time, the videos site's visits, short-link clicks
			const inScope =
				((row.entity_type === 'video' || row.entity_type === 'channel') && (row.metric === 'views' || row.metric === 'watch_time')) ||
				(row.entity_type === 'site' && ((row.entity_id === 'videos' && row.metric === 'visits') || (row.entity_id === 'short-links' && row.metric === 'clicks')));
			if (!inScope || row.lake !== null || near(Number(row.counters), 0)) continue;
			result.checked++;
			noteMismatch(result, `${row.entity_type}:${row.entity_id}`, row.metric, 0, Number(row.counters));
		}
		if (rows.length < RECONCILE_PAGE) return { progress: { ...progress, pass, after: null, result }, done: true };
		const last = rows[rows.length - 1]!;
		after = [last.entity_type, last.entity_id, last.metric];
	}
	return { progress: { ...progress, pass, after, result }, done: false };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The Errors page item of a final day that does not match the counters (one per day). */
export const reconcileNeedsActionKey = (day: string) => `analytics-lake-reconcile:${day}`;

async function finish(env: LakeRebuildEnv, bucket: LakeBucket, db: D1Database, job: AdminJob, params: LakeRebuildParams, now: number): Promise<JobOutcome> {
	const days = params.days ?? [];
	const reporter = env as unknown as ErrorReporterEnv;
	for (const day of days) {
		const reconcile = day.reconcile;
		if (!day.final || !day.published || !reconcile?.covered) continue;
		await db
			.prepare('UPDATE lake_days SET reconcile = ?1 WHERE day = ?2 AND rebuilt_at = ?3')
			.bind(JSON.stringify(reconcile), day.day, new Date(now).toISOString())
			.run();
		if (reconcile.mismatched > 0) {
			reportNeedsAction('api-videos', reporter, undefined, {
				key: reconcileNeedsActionKey(day.day),
				source: 'admin-job',
				title: 'Lake totals differ from the counters',
				message: `On ${day.day}, ${reconcile.mismatched} of ${reconcile.checked} totals differ between the lake and analytics_daily (e.g. ${reconcile.sample
					.slice(0, 3)
					.map((s) => `${s.entity} ${s.metric} lake ${s.lake} / counters ${s.counters}`)
					.join('; ')}). Studio still reads the counters; the lake is not used until days match.`,
				itemType: 'admin-job',
				itemId: job.id,
				itemUrl: '/operations/jobs',
				extra: { day: day.day, mismatched: reconcile.mismatched, checked: reconcile.checked },
			});
		} else {
			resolveNeedsAction(reporter, undefined, reconcileNeedsActionKey(day.day));
		}
	}

	// Retention on the day-first keys (a key range, never a scan); this run's checkpoints and older leftovers
	await db.batch([
		db.prepare('DELETE FROM lake_totals WHERE day < ?').bind(utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_viewer_days WHERE day < ?').bind(utcDay(now - VIEWER_DAYS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_days WHERE day < ?').bind(utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)),
	]);
	const runs = await bucket.list({ prefix: LAKE_STATE_PREFIX, delimiter: '/', limit: 100 });
	for (const prefix of runs.delimitedPrefixes ?? []) {
		const at = Number(/run=(\d+)\/$/.exec(prefix)?.[1]);
		if (at === now || (Number.isFinite(at) && at < now - LAKE_RUN_MAX_AGE_MS)) await deleteKeys(bucket, await listAll(bucket, prefix));
	}
	resolveNeedsAction(reporter, undefined, LAKE_FAILED_KEY);

	const summary: LakeRunSummary = {
		at: new Date(now).toISOString(),
		compactedObjects: params.compactedObjects ?? 0,
		compactedParts: params.compactedParts ?? 0,
		days,
		restarted: params.restarted ?? 0,
	};
	logger.info('[Lake] Rebuild run', { at: summary.at, compactedObjects: summary.compactedObjects, days: days.map((d) => ({ day: d.day, events: d.events, written: d.written, published: d.published, mismatched: d.reconcile?.mismatched })) });
	return { done: true, result: summary as unknown as Record<string, unknown> };
}

/** The admin job's handler: one bounded step of the run per delivery. */
export async function runLakeRebuildJob(env: LakeRebuildEnv, job: AdminJob, wall = Date.now()): Promise<JobOutcome> {
	const bucket = env.ANALYTICS_LAKE;
	const db = env.NOTIFICATIONS_DB;
	if (!bucket || !db) throw new Error('ANALYTICS_LAKE or NOTIFICATIONS_DB is not bound');
	let params = (job.params ?? {}) as LakeRebuildParams;
	if (typeof params.now !== 'number') {
		params = { now: wall };
	} else if (wall - params.now > LAKE_RUN_MAX_AGE_MS) {
		// A Retry of an old run, or a long outage: the old snapshot would hide newer arrivals; start over
		params = { now: wall, restarted: (params.restarted ?? 0) + 1 };
	}
	const now = params.now!;
	const days = rebuildDays(now);
	const next = (patch: LakeRebuildParams, note: string): JobOutcome => ({ done: false, params: { ...params, ...patch } as Record<string, unknown>, note });

	switch (params.phase ?? 'compact') {
		case 'compact': {
			const step = await compactClosedHours(bucket, now);
			const compactedObjects = (params.compactedObjects ?? 0) + step.objects;
			const compactedParts = (params.compactedParts ?? 0) + step.parts;
			return step.more
				? next({ compactedObjects, compactedParts }, `Compacting closed hours (${compactedObjects} batch files so far)`)
				: next({ compactedObjects, compactedParts, phase: 'aggregate', cursor: 0 }, 'Counting the events');
		}
		case 'aggregate': {
			let cursor = params.cursor ?? 0;
			let events = 0;
			const total = days.length * LAKE_SHARDS;
			while (cursor < total && events < STEP_EVENTS) {
				const state = await aggregateShard(bucket, now, days[Math.floor(cursor / LAKE_SHARDS)]!, cursor % LAKE_SHARDS);
				events += state.events + state.duplicates;
				cursor++;
			}
			return cursor < total
				? next({ cursor }, `Counting the events (${cursor} of ${total} day shards)`)
				: next({ phase: 'publish', cursor: 0, days: [] }, 'Writing the totals');
		}
		case 'publish': {
			const cursor = params.cursor ?? 0;
			const day = days[cursor]!;
			const final = cursor === 0;
			const totals = await readDayTotals(bucket, now, day);
			const write = await writeDay(db, day, totals, { rebuiltAt: new Date(now).toISOString(), final });
			const started = final ? await lakeStartedAt(bucket) : null;
			const summary: LakeDaySummary = {
				day,
				final,
				events: totals.events,
				duplicates: totals.duplicates,
				unknownSchema: totals.unknownSchema,
				badLines: totals.badLines,
				parts: totals.parts,
				totals: totals.totals.size,
				viewerRows: write.viewerRows,
				written: write.written,
				deleted: write.deleted,
				published: write.published,
				...(final ? { reconcile: { checked: 0, mismatched: 0, covered: started !== null && started < dayStart(day), sample: [] } } : {}),
			};
			const done = [...(params.days ?? []), summary];
			if (cursor + 1 < days.length) return next({ cursor: cursor + 1, days: done }, `Writing the totals (${cursor + 1} of ${days.length} days)`);
			const finalDay = done[0]!;
			if (finalDay.published && finalDay.reconcile?.covered) {
				return next({ phase: 'reconcile', days: done, reconcile: { day: finalDay.day, pass: 'lake', after: null, result: finalDay.reconcile } }, `Comparing ${finalDay.day} with the counters`);
			}
			return finish(env, bucket, db, job, { ...params, days: done }, now);
		}
		case 'reconcile': {
			const progress = params.reconcile;
			if (!progress) return finish(env, bucket, db, job, params, now);
			const step = await reconcileStep(db, progress);
			const updated = (params.days ?? []).map((d) => (d.day === progress.day ? { ...d, reconcile: step.progress.result } : d));
			if (!step.done) return next({ days: updated, reconcile: step.progress }, `Comparing ${progress.day} with the counters (${step.progress.result.checked} totals so far)`);
			return finish(env, bucket, db, job, { ...params, days: updated, reconcile: null }, now);
		}
		default:
			throw new Error(`unknown analytics lake phase ${String(params.phase)}`);
	}
}

/** Errors page item for a run that failed after its retries: one stable item, resolved by the next good run. */
export function flagLakeRebuildFailed(env: unknown, job: Pick<AdminJob, 'id' | 'kind'>, error: string): void {
	reportNeedsAction('api-videos', env as ErrorReporterEnv, undefined, {
		key: LAKE_FAILED_KEY,
		source: 'admin-job',
		title: 'Analytics totals were not rebuilt',
		message: `The hourly analytics lake rebuild failed after its retries: ${error.slice(0, 400)}. Studio and ranking still read the counters; the lake totals keep their last good values until a run succeeds.`,
		itemType: 'admin-job',
		itemId: job.id,
		itemUrl: '/operations/jobs',
		retry: { kind: 'service', service: 'api-videos', path: '/internal/admin/jobs/retry', body: { jobId: job.id, kind: job.kind } },
		retryLabel: 'Retry job',
		extra: { jobId: job.id },
	});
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
