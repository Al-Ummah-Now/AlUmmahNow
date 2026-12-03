/**
 * Hourly exact rebuild from the analytics lake (owner decision 2026-12-03 "Lake plan",
 * wiki AUN-ANALYTICS-LAKE). Admin job 'analytics.lake-rebuild' on the admin-jobs queue: retried
 * with backoff, DLQ, and the Jobs page shows each run's state, attempts, next retry and log, with
 * Retry. The hourly cron queues one (startLakeRebuild).
 *
 * A run works on one snapshot, `now` (fixed at its first delivery; a run older than
 * LAKE_RUN_MAX_AGE_MS starts a fresh one), in resumable steps that each do bounded work:
 *   1. compact: raw batch objects (events/v1/…) of closed arrival hours, oldest first, at most
 *      COMPACT_READS per delivery. Events are split by event day and shard of their event id
 *      (compact/v1/day=D/shard=N/…), so every copy of an event lands in one shard; each ranked view
 *      also writes its { video_id, viewer_key } pair to the viewer shard of its key
 *      (compact/v1/day=D/viewers=N/…). A part is named after a hash of the raw objects actually
 *      read and is never overwritten (create-only), so overlapping or interrupted deliveries can
 *      only leave duplicates, which step 2 drops. Lines that cannot be read are counted, the raw
 *      object is copied to quarantine/v1/ (kept 30 days) and the run raises an Errors page item.
 *      Raw objects are deleted after their parts exist.
 *   2. aggregate: one (day, shard) at a time, resumable inside the shard: each delivery lists, reads
 *      and decodes at most AGG_LISTS / AGG_READS / STEP_LINES, and carries the shard's progress
 *      (seen event ids, viewer pairs, sums) in an R2 checkpoint. Each event id counts once (views
 *      and watch time per video and channel, visits, clicks); distinct qualified viewers per video
 *      come from the pairs (a repeated pair changes nothing, so a ranked copy always counts the
 *      viewer, whatever its unranked duplicates). A shard over SHARD_KEYS_MAX fails loudly.
 *   3. publish: per day, the changed rows are staged in lake_stage in bounded keyset pages (the
 *      published rows and the new ones merged in key order), then switched in by one D1 batch fenced
 *      on the lake_days.rebuilt_at the staging started from: readers see either the old run or the
 *      new one, never a mix, and a run never publishes over a newer one. Day D-4 is final.
 *   4. reconcile (the final day, once the lake covers it): both directions against
 *      analytics_daily, paged: every lake total on its primary key, then every counters total
 *      (partial index idx_analytics_daily_day_totals) that the lake lacks. It is bound to the
 *      publication it started on: if the day is published again meanwhile, it is abandoned. The
 *      verdict is written fenced on that publication, and the Errors page hears of it only after
 *      that write landed.
 *
 * Checkpoints stay until the run can no longer resume (a later run and a 1-day lifecycle rule
 * delete them), so a run whose success was not recorded can finish again.
 *
 * Nothing reads these tables for Studio or ranking until the reconcile has been clean for 14
 * final days (decisions AL-D2, AL-D3).
 */
import { reportNeedsAction, resolveNeedsAction, type AdminJob, type ErrorReporterEnv } from '@al-ummah/shared-types';
import {
	LAKE_EVENTS_PREFIX,
	LAKE_LATE_DAYS,
	LAKE_SCHEMA_VERSION,
	LAKE_SHARDS,
	arrivalHourOfKey,
	compactShardPrefix,
	compactViewerPrefix,
	lakeShardOf,
	lakeViewerShardOf,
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
/** Older than this, a run's checkpoints and staged rows can belong to no live delivery and are deleted. */
const LAKE_RUN_DEAD_MS = LAKE_RUN_MAX_AGE_MS + HOUR_MS;
/** Raw objects compacted per delivery. */
export const COMPACT_READS = 300;
/** Events per compact part. */
export const COMPACT_PART_EVENTS = 50_000;
/** Aggregation budget per delivery: list calls, compact parts read, and lines decoded (events, duplicates and unreadable lines alike). */
export const AGG_LISTS = 40;
export const AGG_READS = 200;
export const STEP_LINES = 200_000;
/** Distinct event ids plus viewer pairs one shard of one day may hold (its checkpoint carries them); above it the run fails: raise LAKE_SHARDS. */
export const SHARD_KEYS_MAX = 600_000;
/** Publish: published rows read, and new rows compared, per staging page; pages per delivery; restagings before the run fails. */
export const STAGE_PAGE = 1_000;
const STAGE_PAGES = 5;
const STAGE_RESTAGES = 3;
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
/** Per-run checkpoints (kept until the run cannot resume; a lifecycle rule removes leftovers). */
export const LAKE_STATE_PREFIX = 'state/v1/';
/** Raw objects with unreadable lines, copied aside before compaction deletes them (30-day lifecycle rule). */
export const LAKE_QUARANTINE_PREFIX = 'quarantine/v1/';
/** When the lake's first raw object arrived (written once, by the first compaction). */
export const LAKE_STARTED_KEY = 'meta/v1/started';
/** The Errors page item of a run that failed for good (one item, however many runs fail). */
export const LAKE_FAILED_KEY = 'analytics-lake-rebuild';
/** The Errors page item of lines the rebuild could not count. */
export const LAKE_REJECTED_KEY = 'analytics-lake-rejected';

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
	/** The day was published again while it was compared: no verdict (the newer run gives one) */
	superseded?: boolean;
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

type Key3 = [string, string, string];

interface ReconcileProgress {
	day: string;
	/** The publication (lake_days.rebuilt_at) the comparison is bound to */
	gen: string;
	pass: 'lake' | 'counters';
	after: Key3 | null;
	result: DayReconcile;
}

interface StageProgress {
	/** lake_days.rebuilt_at when staging began: the switch applies only while it is unchanged */
	base: string;
	kind: 'total' | 'viewers';
	after: Key3 | null;
}

export interface LakeRebuildParams {
	/** The run's snapshot, fixed at its first delivery */
	now?: number;
	phase?: 'compact' | 'aggregate' | 'publish' | 'reconcile';
	compactedObjects?: number;
	compactedParts?: number;
	/** Raw lines compaction could not read (their objects are in quarantine/v1/) */
	rejectedLines?: number;
	quarantined?: number;
	/** aggregate: next day index * LAKE_SHARDS + shard; publish: next day index */
	cursor?: number;
	/** aggregate: the current shard has a partial checkpoint */
	shardPartial?: boolean;
	/** publish: the current day's staging */
	stage?: StageProgress | null;
	stageRestages?: number;
	days?: LakeDaySummary[];
	reconcile?: ReconcileProgress | null;
	restarted?: number;
}

export interface LakeRunSummary {
	at: string;
	compactedObjects: number;
	compactedParts: number;
	rejectedLines: number;
	quarantined: number;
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

/** Compares like SQLite's BINARY collation on UTF-8 (code point order), which UTF-16 `<` is not. */
export function compareText(a: string, b: string): number {
	if (a === b) return 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		let x = a.charCodeAt(i);
		let y = b.charCodeAt(i);
		if (x === y) continue;
		// Surrogates (code points above U+FFFF) sort after U+E000–U+FFFF in code point order
		if (x >= 0xd800) x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
		if (y >= 0xd800) y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
		return x - y;
	}
	return a.length - b.length;
}

const compareKey = (a: Key3, b: Key3) => compareText(a[0], b[0]) || compareText(a[1], b[1]) || compareText(a[2], b[2]);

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
	!!event && typeof event === 'object' && typeof event.event_id === 'string' && !!event.event_id && typeof event.day === 'string' && DAY_RE.test(event.day);

/** A ranked view's qualified-viewer pair, or null. */
const pairOf = (event: LakeEvent): { video_id: string; viewer_key: string } | null =>
	event.v === LAKE_SCHEMA_VERSION && event.type === 'view' && event.rank_ok === true && typeof event.viewer_key === 'string' && !!event.viewer_key && typeof event.video_id === 'string' && !!event.video_id
		? { video_id: event.video_id, viewer_key: event.viewer_key }
		: null;

/** Copies a raw object with unreadable lines aside (create-only) before compaction deletes it. */
async function quarantine(bucket: LakeBucket, key: string): Promise<boolean> {
	const raw = await bucket.get(key);
	if (!raw) return false;
	await bucket.put(`${LAKE_QUARANTINE_PREFIX}${key}`, await raw.arrayBuffer(), {
		httpMetadata: { contentType: 'application/x-ndjson', ...(key.endsWith('.gz') ? { contentEncoding: 'gzip' } : {}) },
		onlyIf: { etagDoesNotMatch: '*' },
	});
	return true;
}

/**
 * Splits up to `budget` raw objects of closed arrival hours (oldest first) into create-only compact
 * parts (events by event-id shard, viewer pairs by viewer shard), then deletes them. Returns what it
 * did, the lines it could not read, and whether raw objects of closed hours are left.
 */
export async function compactClosedHours(
	bucket: LakeBucket,
	now: number,
	budget = COMPACT_READS,
): Promise<{ objects: number; parts: number; rejected: number; quarantined: number; more: boolean }> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const page = await bucket.list({ prefix: LAKE_EVENTS_PREFIX, limit: budget });
	const take: string[] = [];
	for (const object of page.objects) {
		const hour = arrivalHourOfKey(object.key);
		if (hour === null || hour >= closedBefore) break; // keys sort by arrival: the rest are open
		take.push(object.key);
	}
	const more = page.truncated && take.length === page.objects.length;
	if (!take.length) return { objects: 0, parts: 0, rejected: 0, quarantined: 0, more: false };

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
	let rejected = 0;
	let quarantined = 0;
	for (const [hour, keys] of byHour) {
		const read: string[] = [];
		const groups = new Map<string, LakeEvent[]>();
		const push = (prefix: string, item: LakeEvent) => {
			const list = groups.get(prefix) ?? [];
			list.push(item);
			groups.set(prefix, list);
		};
		for (const key of keys) {
			const object = await readLakeObject(bucket, key);
			if (!object) continue; // another delivery compacted it already
			read.push(key);
			let unreadable = object.bad;
			for (const event of object.events) {
				if (!validEvent(event)) {
					unreadable++;
					continue;
				}
				push(compactShardPrefix(event.day, lakeShardOf(event)), event);
				const pair = pairOf(event);
				if (pair) push(compactViewerPrefix(event.day, lakeViewerShardOf(pair.viewer_key)), { v: LAKE_SCHEMA_VERSION, day: event.day, ...pair } as unknown as LakeEvent);
			}
			if (unreadable) {
				rejected += unreadable;
				if (await quarantine(bucket, key)) quarantined++;
			}
		}
		if (!read.length) continue;
		// The part's identity is the set of raw objects it holds: a rerun over the same objects names
		// the same parts (create-only: no-op), a delivery that read fewer objects writes other parts
		const tag = await sha256Hex(read.join('\n'));
		const stamp = String(hour).padStart(13, '0');
		for (const [prefix, items] of groups) {
			for (let i = 0; i * COMPACT_PART_EVENTS < items.length; i++) {
				await putLakeObject(bucket, `${prefix}${stamp}-${tag}-${i}.ndjson.gz`, items.slice(i * COMPACT_PART_EVENTS, (i + 1) * COMPACT_PART_EVENTS), { createOnly: true });
				parts++;
			}
		}
		await deleteKeys(bucket, read);
	}
	return { objects: take.length, parts, rejected, quarantined, more };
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

/** Adds one day's qualified-viewer pairs to `into` (distinct per video); returns how many were new. */
export function aggregatePairs(pairs: Iterable<LakeEvent>, day: string, into: ShardAggregate): number {
	let added = 0;
	for (const raw of pairs) {
		const pair = raw as unknown as { v?: unknown; day?: unknown; video_id?: unknown; viewer_key?: unknown } | null;
		if (!pair || pair.v !== LAKE_SCHEMA_VERSION || pair.day !== day || typeof pair.video_id !== 'string' || !pair.video_id || typeof pair.viewer_key !== 'string' || !pair.viewer_key) {
			into.unknownSchema++;
			continue;
		}
		const set = into.viewers.get(pair.video_id) ?? new Set<string>();
		if (!set.has(pair.viewer_key)) {
			set.add(pair.viewer_key);
			added++;
		}
		into.viewers.set(pair.video_id, set);
	}
	return added;
}

/** A finished shard (R2 JSON). */
interface ShardState {
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
	totals: Array<[string, string, string, number]>;
	viewers: Array<[string, number]>;
}

/** A shard in progress (R2 JSON): what the next delivery needs to carry on exactly. */
interface ShardProgress {
	kind: 'events' | 'viewers';
	after: string | null;
	seen: string[];
	pairs: Array<[string, string[]]>;
	totals: Array<[string, string, string, number]>;
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
}

const stateKey = (now: number, day: string, shard: number) => `${LAKE_STATE_PREFIX}run=${now}/day=${day}/shard=${shard}.json`;
const partialKey = (now: number, day: string, shard: number) => `${LAKE_STATE_PREFIX}run=${now}/day=${day}/shard=${shard}.partial.json`;

/** What one delivery may still do. */
export interface AggregateBudget {
	lists: number;
	reads: number;
	lines: number;
}

export const aggregateBudget = (): AggregateBudget => ({ lists: AGG_LISTS, reads: AGG_READS, lines: STEP_LINES });
const spent = (budget: AggregateBudget) => budget.lists <= 0 || budget.reads <= 0 || budget.lines <= 0;

/**
 * Aggregates one shard of one day from its compact parts of closed hours (events, then viewer
 * pairs), within `budget`. Resumes from the shard's partial checkpoint when `resume` is set, and
 * saves one when the budget runs out first. Returns done when the shard's result is checkpointed.
 */
export async function aggregateShardStep(bucket: LakeBucket, now: number, day: string, shard: number, budget: AggregateBudget, resume: boolean): Promise<{ done: boolean }> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	let saved: ShardProgress | null = null;
	if (resume) {
		const object = await bucket.get(partialKey(now, day, shard));
		if (object) saved = JSON.parse(await object.text()) as ShardProgress;
	}
	const seen = new Set(saved?.seen ?? []);
	const agg = emptyAggregate();
	agg.events = saved?.events ?? 0;
	agg.duplicates = saved?.duplicates ?? 0;
	agg.unknownSchema = saved?.unknownSchema ?? 0;
	for (const [type, id, metric, value] of saved?.totals ?? []) agg.totals.set(totalKey(type, id, metric), value);
	let pairs = 0;
	for (const [video, keys] of saved?.pairs ?? []) {
		agg.viewers.set(video, new Set(keys));
		pairs += keys.length;
	}
	let badLines = saved?.badLines ?? 0;
	let parts = saved?.parts ?? 0;
	let kind: ShardProgress['kind'] = saved?.kind ?? 'events';
	let after: string | null = saved?.after ?? null;

	for (;;) {
		if (spent(budget)) {
			const progress: ShardProgress = {
				kind,
				after,
				seen: [...seen],
				pairs: [...agg.viewers].map(([video, set]) => [video, [...set]]),
				totals: [...agg.totals].map(([key, value]) => [...(key.split('\u0000') as Key3), value]),
				events: agg.events,
				duplicates: agg.duplicates,
				unknownSchema: agg.unknownSchema,
				badLines,
				parts,
			};
			await bucket.put(partialKey(now, day, shard), JSON.stringify(progress), { httpMetadata: { contentType: 'application/json' } });
			return { done: false };
		}
		const prefix = kind === 'events' ? compactShardPrefix(day, shard) : compactViewerPrefix(day, shard);
		const page = await bucket.list({ prefix, limit: Math.min(1000, budget.reads), ...(after ? { startAfter: after } : {}) });
		budget.lists--;
		let kindDone = !page.truncated;
		for (const object of page.objects) {
			const hour = arrivalHourOfKey(object.key);
			if (hour !== null && hour >= closedBefore) {
				kindDone = true; // parts sort by arrival hour: the rest are of open hours
				break;
			}
			if (budget.reads <= 0 || budget.lines <= 0) {
				kindDone = false;
				break;
			}
			after = object.key;
			if (hour === null) continue; // not a part name
			const read = await readLakeObject(bucket, object.key);
			budget.reads--;
			if (!read) continue;
			parts++;
			badLines += read.bad;
			budget.lines -= read.events.length + read.bad;
			if (kind === 'events') aggregateEvents(read.events, day, seen, agg);
			else pairs += aggregatePairs(read.events, day, agg);
			if (seen.size + pairs > SHARD_KEYS_MAX) {
				throw new Error(`analytics lake shard ${shard} of ${day} holds over ${SHARD_KEYS_MAX} events and viewers: raise LAKE_SHARDS (wiki AUN-ANALYTICS-LAKE, scale triggers)`);
			}
		}
		if (!kindDone) continue;
		if (kind === 'events') {
			kind = 'viewers';
			after = null;
			continue;
		}
		const state: ShardState = {
			events: agg.events,
			duplicates: agg.duplicates,
			unknownSchema: agg.unknownSchema,
			badLines,
			parts,
			totals: [...agg.totals].map(([key, value]) => [...(key.split('\u0000') as Key3), value]),
			viewers: [...agg.viewers].map(([video, set]) => [video, set.size]),
		};
		await bucket.put(stateKey(now, day, shard), JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
		return { done: true };
	}
}

// ---------------------------------------------------------------------------
// 3. Publish: stage the changes in pages, then switch them in (fenced, one batch)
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
	/** Sorted by key (SQLite order) */
	totals: Array<[Key3, number]>;
	/** Sorted by video id, keyed ['video', video_id, 'viewers'] */
	viewers: Array<[Key3, number]>;
}

/** Sums a day's shard checkpoints (all LAKE_SHARDS must exist). */
async function readDayTotals(bucket: LakeBucket, now: number, day: string): Promise<DayTotals> {
	const out = { events: 0, duplicates: 0, unknownSchema: 0, badLines: 0, parts: 0 };
	const totals = new Map<string, number>();
	const viewers = new Map<string, number>();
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
			totals.set(key, (totals.get(key) ?? 0) + value);
		}
		// A viewer's pairs share one viewer shard: per-shard distinct counts add up
		for (const [video, n] of state.viewers) viewers.set(video, (viewers.get(video) ?? 0) + n);
	}
	const sorted = (rows: Array<[Key3, number]>) => rows.sort((a, b) => compareKey(a[0], b[0]));
	return {
		...out,
		totals: sorted([...totals].map(([key, value]) => [key.split('\u0000') as Key3, value])),
		viewers: sorted([...viewers].map(([video, n]) => [['video', video, 'viewers'], n])),
	};
}

/** First index whose key is after `after` (0 for null). */
function firstAfter(rows: Array<[Key3, number]>, after: Key3 | null): number {
	if (!after) return 0;
	let lo = 0;
	let hi = rows.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (compareKey(rows[mid]![0], after) <= 0) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

async function publishedPage(db: D1Database, day: string, kind: StageProgress['kind'], after: Key3 | null): Promise<Array<[Key3, number]>> {
	if (kind === 'total') {
		const [t, i, m] = after ?? ['', '', ''];
		const page = await db
			.prepare(
				`SELECT entity_type, entity_id, metric, value FROM lake_totals
				 WHERE day = ?1 AND (entity_type, entity_id, metric) > (?2, ?3, ?4)
				 ORDER BY entity_type, entity_id, metric LIMIT ?5`,
			)
			.bind(day, t, i, m, STAGE_PAGE)
			.all<{ entity_type: string; entity_id: string; metric: string; value: number }>();
		return (page.results ?? []).map((r) => [[r.entity_type, r.entity_id, r.metric], Number(r.value)]);
	}
	const page = await db
		.prepare('SELECT video_id, viewers FROM lake_viewer_days WHERE day = ?1 AND video_id > ?2 ORDER BY video_id LIMIT ?3')
		.bind(day, after?.[1] ?? '', STAGE_PAGE)
		.all<{ video_id: string; viewers: number }>();
	return (page.results ?? []).map((r) => [['video', r.video_id, 'viewers'], Number(r.viewers)]);
}

/**
 * Stages up to STAGE_PAGES pages of one day's changes: the published rows and the run's rows are
 * merged in key order over a range that holds at most STAGE_PAGE of each, and every difference is
 * upserted into lake_stage (value NULL = delete). Idempotent, so a redelivered page changes nothing.
 */
export async function stageDayStep(db: D1Database, day: string, gen: string, totals: DayTotals, stage: StageProgress): Promise<{ stage: StageProgress; done: boolean }> {
	let current = stage;
	for (let p = 0; p < STAGE_PAGES; p++) {
		const published = await publishedPage(db, day, current.kind, current.after);
		const mine = current.kind === 'total' ? totals.totals : totals.viewers;
		const from = firstAfter(mine, current.after);
		let end: Key3 | null = published.length === STAGE_PAGE ? published[published.length - 1]![0] : null;
		if (mine.length - from > STAGE_PAGE) {
			const own = mine[from + STAGE_PAGE - 1]![0];
			if (!end || compareKey(own, end) < 0) end = own;
		}
		const theirs = end ? published.filter(([key]) => compareKey(key, end!) <= 0) : published;
		const until = end ? firstAfter(mine, end) : mine.length;
		const changes: Array<[string, string, string, number | null]> = [];
		let i = 0;
		let j = from;
		while (i < theirs.length || j < until) {
			const c = i >= theirs.length ? 1 : j >= until ? -1 : compareKey(theirs[i]![0], mine[j]![0]);
			if (c < 0) {
				changes.push([...theirs[i]![0], null]);
				i++;
			} else if (c > 0) {
				changes.push([...mine[j]![0], mine[j]![1]]);
				j++;
			} else {
				if (theirs[i]![1] !== mine[j]![1]) changes.push([...mine[j]![0], mine[j]![1]]);
				i++;
				j++;
			}
		}
		if (changes.length) {
			await db.batch(
				chunks(changes).map((part) =>
					db
						.prepare(
							`INSERT INTO lake_stage (day, gen, kind, entity_type, entity_id, metric, value)
							 SELECT ?2, ?3, ?4, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
							 FROM json_each(?1) AS j WHERE 1
							 ON CONFLICT (day, gen, kind, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`,
						)
						.bind(JSON.stringify(part), day, gen, current.kind),
				),
			);
		}
		if (end) {
			current = { ...current, after: end };
			continue;
		}
		if (current.kind === 'total') {
			current = { ...current, kind: 'viewers', after: null };
			continue;
		}
		return { stage: { ...current, after: null }, done: true };
	}
	return { stage: current, done: false };
}

/**
 * Switches a fully staged day in: applies the staged rows and the day's lake_days row in one D1
 * batch, every statement guarded on lake_days.rebuilt_at still being `base`, then deletes the
 * staged rows. Returns 'published', 'newer' (a newer run published the day: nothing changed) or
 * 'changed' (another run published since staging began: stage again).
 */
async function switchDay(db: D1Database, day: string, gen: string, base: string, totals: DayTotals, final: boolean): Promise<'published' | 'newer' | 'changed'> {
	const guard = `COALESCE((SELECT rebuilt_at FROM lake_days WHERE day = ?1), '') = ?3`;
	await db.batch([
		db
			.prepare(
				`INSERT INTO lake_totals (day, entity_type, entity_id, metric, value)
				 SELECT day, entity_type, entity_id, metric, value FROM lake_stage
				 WHERE day = ?1 AND gen = ?2 AND kind = 'total' AND value IS NOT NULL AND ${guard}
				 ON CONFLICT (day, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`,
			)
			.bind(day, gen, base),
		db
			.prepare(
				`DELETE FROM lake_totals WHERE day = ?1 AND (entity_type, entity_id, metric) IN
				 (SELECT entity_type, entity_id, metric FROM lake_stage WHERE day = ?1 AND gen = ?2 AND kind = 'total' AND value IS NULL) AND ${guard}`,
			)
			.bind(day, gen, base),
		db
			.prepare(
				`INSERT INTO lake_viewer_days (day, video_id, viewers)
				 SELECT day, entity_id, CAST(value AS INTEGER) FROM lake_stage
				 WHERE day = ?1 AND gen = ?2 AND kind = 'viewers' AND value IS NOT NULL AND ${guard}
				 ON CONFLICT (day, video_id) DO UPDATE SET viewers = excluded.viewers`,
			)
			.bind(day, gen, base),
		db
			.prepare(
				`DELETE FROM lake_viewer_days WHERE day = ?1 AND video_id IN
				 (SELECT entity_id FROM lake_stage WHERE day = ?1 AND gen = ?2 AND kind = 'viewers' AND value IS NULL) AND ${guard}`,
			)
			.bind(day, gen, base),
		// Last of the guarded statements: the day's row carries the fence the ones above read
		db
			.prepare(
				`INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, rebuilt_at, reconcile)
				 SELECT ?1, ?4, ?5, ?6, ?7, ?8, ?2, NULL WHERE ${guard}
				 ON CONFLICT (day) DO UPDATE SET final = excluded.final, events = excluded.events, duplicates = excluded.duplicates,
				   bad_lines = excluded.bad_lines, objects = excluded.objects, rebuilt_at = excluded.rebuilt_at, reconcile = NULL`,
			)
			.bind(day, gen, base, final ? 1 : 0, totals.events, totals.duplicates, totals.badLines, totals.parts),
		db.prepare('DELETE FROM lake_stage WHERE day = ?1 AND gen = ?2').bind(day, gen),
	]);
	const after = (await db.prepare('SELECT rebuilt_at FROM lake_days WHERE day = ?').bind(day).first<{ rebuilt_at: string }>())?.rebuilt_at ?? '';
	if (after === gen) return 'published';
	return after > gen ? 'newer' : 'changed';
}

// ---------------------------------------------------------------------------
// 4. Reconciliation with analytics_daily (key-ordered pages, no scans)
// ---------------------------------------------------------------------------

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function noteMismatch(result: DayReconcile, entity: string, metric: string, lake: number, counters: number) {
	result.mismatched++;
	if (result.sample.length < RECONCILE_SAMPLE) result.sample.push({ entity, metric, lake, counters });
}

const publication = async (db: D1Database, day: string) =>
	(await db.prepare('SELECT rebuilt_at FROM lake_days WHERE day = ?').bind(day).first<{ rebuilt_at: string }>())?.rebuilt_at ?? '';

/**
 * Runs up to `queries` pages of the day's reconcile, bound to the publication `progress.gen`: it is
 * checked before and after the pages (rebuilt_at only moves forward), and a change ends the
 * comparison as superseded. Pass 'lake' walks lake_totals on its key and looks each total up in
 * analytics_daily by primary key; pass 'counters' walks the counters' day totals (partial index)
 * and counts those the lake lacks.
 */
export async function reconcileStep(db: D1Database, progress: ReconcileProgress, queries = RECONCILE_QUERIES): Promise<{ progress: ReconcileProgress; done: boolean; superseded: boolean }> {
	if ((await publication(db, progress.day)) !== progress.gen) return { progress, done: true, superseded: true };
	let { pass, after } = progress;
	const result: DayReconcile = { ...progress.result, sample: [...progress.result.sample] };
	let done = false;
	for (let q = 0; q < queries && !done; q++) {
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
		if (rows.length < RECONCILE_PAGE) {
			after = null;
			done = true;
		} else {
			const last = rows[rows.length - 1]!;
			after = [last.entity_type, last.entity_id, last.metric];
		}
	}
	// The pages above count only if the publication did not change while they were read
	if ((await publication(db, progress.day)) !== progress.gen) return { progress, done: true, superseded: true };
	return { progress: { ...progress, pass, after, result }, done, superseded: false };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The Errors page item of a final day that does not match the counters (one per day). */
export const reconcileNeedsActionKey = (day: string) => `analytics-lake-reconcile:${day}`;

async function finish(env: LakeRebuildEnv, bucket: LakeBucket, db: D1Database, job: AdminJob, params: LakeRebuildParams, now: number): Promise<JobOutcome> {
	const reporter = env as unknown as ErrorReporterEnv;
	const gen = new Date(now).toISOString();
	const days: LakeDaySummary[] = [];
	for (const day of params.days ?? []) {
		const reconcile = day.reconcile;
		if (!day.final || !day.published || !reconcile?.covered || reconcile.superseded) {
			days.push(day);
			continue;
		}
		// The verdict lands only on the publication it compared; the Errors page hears of it only then
		const written = await db.prepare('UPDATE lake_days SET reconcile = ?1 WHERE day = ?2 AND rebuilt_at = ?3').bind(JSON.stringify(reconcile), day.day, gen).run();
		if (!(Number(written.meta?.changes ?? 0) > 0)) {
			days.push({ ...day, reconcile: { ...reconcile, superseded: true } });
			continue;
		}
		days.push(day);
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

	// Lines that could not be counted: never silent
	const rejectedLines = params.rejectedLines ?? 0;
	const compactUnreadable = days.reduce((n, d) => n + d.badLines + d.unknownSchema, 0);
	if (rejectedLines > 0 || compactUnreadable > 0) {
		reportNeedsAction('api-videos', reporter, undefined, {
			key: LAKE_REJECTED_KEY,
			source: 'admin-job',
			title: 'Analytics lake lines could not be counted',
			message: `The rebuild at ${gen} could not count ${rejectedLines} lines of new batch files (${params.quarantined ?? 0} files copied to ${LAKE_QUARANTINE_PREFIX}, kept 30 days) and ${compactUnreadable} lines of compacted files (unreadable or an unknown schema version). Those events are missing from the lake totals.`,
			itemType: 'admin-job',
			itemId: job.id,
			itemUrl: '/operations/jobs',
			extra: { rejectedLines, quarantined: params.quarantined ?? 0, compactUnreadable },
		});
	}

	// Retention on the day-first keys (a key range, never a scan); staged rows of runs that can no longer be live
	const dead = new Date(now - LAKE_RUN_DEAD_MS).toISOString();
	await db.batch([
		db.prepare('DELETE FROM lake_totals WHERE day < ?').bind(utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_viewer_days WHERE day < ?').bind(utcDay(now - VIEWER_DAYS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_days WHERE day < ?').bind(utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)),
		db.prepare('DELETE FROM lake_stage WHERE day < ?1 AND gen < ?2').bind(rebuildDays(now)[0]!, dead),
	]);
	// Checkpoints of runs that can no longer resume. This run's stay (a lifecycle rule removes them):
	// if the job runner fails to record this success, the redelivered step still finds them.
	const runs = await bucket.list({ prefix: LAKE_STATE_PREFIX, delimiter: '/', limit: 100 });
	let cleaned = 0;
	for (const prefix of runs.delimitedPrefixes ?? []) {
		const at = Number(/run=(\d+)\/$/.exec(prefix)?.[1]);
		if (!Number.isFinite(at) || at >= now - LAKE_RUN_DEAD_MS) continue;
		await deleteKeys(bucket, await listAll(bucket, prefix));
		if (++cleaned >= 3) break;
	}
	resolveNeedsAction(reporter, undefined, LAKE_FAILED_KEY);

	const summary: LakeRunSummary = {
		at: gen,
		compactedObjects: params.compactedObjects ?? 0,
		compactedParts: params.compactedParts ?? 0,
		rejectedLines,
		quarantined: params.quarantined ?? 0,
		days,
		restarted: params.restarted ?? 0,
	};
	logger.info('[Lake] Rebuild run', {
		at: summary.at,
		compactedObjects: summary.compactedObjects,
		rejectedLines,
		days: days.map((d) => ({ day: d.day, events: d.events, written: d.written, published: d.published, mismatched: d.reconcile?.mismatched, superseded: d.reconcile?.superseded })),
	});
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
	const gen = new Date(now).toISOString();
	const days = rebuildDays(now);
	const next = (patch: LakeRebuildParams, note: string): JobOutcome => ({ done: false, params: { ...params, ...patch } as Record<string, unknown>, note });

	switch (params.phase ?? 'compact') {
		case 'compact': {
			const step = await compactClosedHours(bucket, now);
			const patch: LakeRebuildParams = {
				compactedObjects: (params.compactedObjects ?? 0) + step.objects,
				compactedParts: (params.compactedParts ?? 0) + step.parts,
				rejectedLines: (params.rejectedLines ?? 0) + step.rejected,
				quarantined: (params.quarantined ?? 0) + step.quarantined,
			};
			return step.more
				? next(patch, `Compacting closed hours (${patch.compactedObjects} batch files so far)`)
				: next({ ...patch, phase: 'aggregate', cursor: 0, shardPartial: false }, 'Counting the events');
		}
		case 'aggregate': {
			let cursor = params.cursor ?? 0;
			let partial = params.shardPartial ?? false;
			const total = days.length * LAKE_SHARDS;
			const budget = aggregateBudget();
			while (cursor < total && !spent(budget)) {
				const step = await aggregateShardStep(bucket, now, days[Math.floor(cursor / LAKE_SHARDS)]!, cursor % LAKE_SHARDS, budget, partial);
				if (!step.done) {
					partial = true;
					break;
				}
				cursor++;
				partial = false;
			}
			return cursor < total
				? next({ cursor, shardPartial: partial }, `Counting the events (${cursor} of ${total} day shards)`)
				: next({ phase: 'publish', cursor: 0, shardPartial: false, stage: null, stageRestages: 0, days: [] }, 'Writing the totals');
		}
		case 'publish': {
			const cursor = params.cursor ?? 0;
			const day = days[cursor]!;
			const final = cursor === 0;
			const totals = await readDayTotals(bucket, now, day);
			const advance = async (published: boolean, written: number, deleted: number): Promise<JobOutcome> => {
				const started = final ? await lakeStartedAt(bucket) : null;
				const summary: LakeDaySummary = {
					day,
					final,
					events: totals.events,
					duplicates: totals.duplicates,
					unknownSchema: totals.unknownSchema,
					badLines: totals.badLines,
					parts: totals.parts,
					totals: totals.totals.length,
					viewerRows: totals.viewers.length,
					written,
					deleted,
					published,
					...(final ? { reconcile: { checked: 0, mismatched: 0, covered: started !== null && started < dayStart(day), sample: [] } } : {}),
				};
				const done = [...(params.days ?? []), summary];
				if (cursor + 1 < days.length) {
					return next({ cursor: cursor + 1, days: done, stage: null, stageRestages: 0 }, `Writing the totals (${cursor + 1} of ${days.length} days)`);
				}
				const finalDay = done[0]!;
				if (finalDay.published && finalDay.reconcile?.covered) {
					return next(
						{ stage: null, days: done, phase: 'reconcile', reconcile: { day: finalDay.day, gen, pass: 'lake', after: null, result: finalDay.reconcile } },
						`Comparing ${finalDay.day} with the counters`,
					);
				}
				return finish(env, bucket, db, job, { ...params, stage: null, days: done }, now);
			};

			let stage = params.stage ?? null;
			if (!stage) {
				const base = await publication(db, day);
				if (base > gen) return advance(false, 0, 0); // a newer run published this day
				if (base === gen) return advance(true, 0, 0); // switched in already (this step was redelivered)
				// Start clean: this run's earlier staging of the day, and leftovers of runs that can no longer be live
				await db.batch([
					db.prepare('DELETE FROM lake_stage WHERE day = ?1 AND gen = ?2').bind(day, gen),
					db.prepare('DELETE FROM lake_stage WHERE day = ?1 AND gen < ?2').bind(day, new Date(now - LAKE_RUN_DEAD_MS).toISOString()),
				]);
				stage = { base, kind: 'total', after: null };
			}
			const step = await stageDayStep(db, day, gen, totals, stage);
			if (!step.done) return next({ stage: step.stage }, `Writing the totals of ${day} (${cursor + 1} of ${days.length} days)`);
			const counts = await db
				.prepare('SELECT COUNT(value) AS upserts, COUNT(*) - COUNT(value) AS deletes FROM lake_stage WHERE day = ?1 AND gen = ?2')
				.bind(day, gen)
				.first<{ upserts: number; deletes: number }>();
			const outcome = await switchDay(db, day, gen, stage.base, totals, final);
			if (outcome === 'published') return advance(true, Number(counts?.upserts ?? 0), Number(counts?.deletes ?? 0));
			if (outcome === 'newer') return advance(false, 0, 0);
			const restages = (params.stageRestages ?? 0) + 1;
			if (restages >= STAGE_RESTAGES) throw new Error(`analytics lake day ${day} kept changing while it was published`);
			return next({ stage: null, stageRestages: restages }, `Another run published ${day}: staging it again`);
		}
		case 'reconcile': {
			const progress = params.reconcile;
			if (!progress) return finish(env, bucket, db, job, params, now);
			const step = await reconcileStep(db, progress);
			const result = step.superseded ? { ...progress.result, superseded: true } : step.progress.result;
			const updated = (params.days ?? []).map((d) => (d.day === progress.day ? { ...d, reconcile: result } : d));
			if (!step.done) return next({ days: updated, reconcile: step.progress }, `Comparing ${progress.day} with the counters (${result.checked} totals so far)`);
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
