/**
 * Hourly exact rebuild from the analytics lake (owner decision 2026-12-03 "Lake plan",
 * wiki AUN-ANALYTICS-LAKE). Admin job 'analytics.lake-rebuild' on the admin-jobs queue: retried
 * with backoff, DLQ, and the Jobs page shows each run's state, attempts, next retry and log, with
 * Retry. The hourly cron queues one (startLakeRebuild).
 *
 * A run works on one snapshot, `now` (fixed at its first delivery; a run older than
 * LAKE_RUN_MAX_AGE_MS starts a fresh one), in resumable steps that each do bounded work and hold
 * bounded memory (a Worker isolate has 128 MB):
 *   1. compact: raw batch objects (events/v1/…) of closed arrival hours, oldest first, at most
 *      COMPACT_READS objects and COMPACT_LINES events per delivery. Events are split by event day
 *      and the shard of their event id (compact/v1/day=D/shard=N/…, without the viewer key), so
 *      every copy of an event lands in one shard; each ranked view also writes its
 *      { video_id, viewer_key } pair to the viewer shard of its key (viewers/v1/day=D/shard=N/…).
 *      Parts are named after a hash of the raw objects actually read and are create-only, so
 *      overlapping or interrupted deliveries only leave duplicates, which step 2 drops. A raw
 *      object with lines that cannot be read gets, before it is deleted, a create-only diagnostic
 *      in quarantine/v1/<raw key>.json (per rejected line only its number, length, error and
 *      schema field names, types and lengths: never a value; 30 days). An object that can't be
 *      decoded at all (corrupt gzip, every byte read) is never deleted: it gets a create-only
 *      marker corrupt/v1/<key>.<etag>.json (key, size, error class) and every run skips an object
 *      whose current etag has one (lifecycle rules remove it: 5 days under events/ and viewers/,
 *      which hold viewer hashes, 395 days elsewhere); an R2 read error or a short read is retried. Each run that finds new rejects or new corrupt files sends
 *      one plain report to the Errors page (occurrences count runs).
 *   2. aggregate: one (day, shard) at a time, resumable anywhere: each delivery lists, reads and
 *      decodes at most AGG_LISTS / AGG_READS / STEP_LINES / STEP_BYTES, streaming each part (never
 *      held whole) and stopping inside a part at a line offset. Progress (seen event ids, viewer
 *      pairs, sums) is checkpointed in R2 as segments of CHECKPOINT_SEGMENT entries with an index
 *      written last; the part it stopped inside is recorded with its etag and size, and if on
 *      resume that part is gone or another version, the shard is counted again from the start. Each event id counts once (views and watch time per video and channel,
 *      visits, clicks); distinct qualified viewers per video come from the pairs. A shard's
 *      working set is capped at SHARD_KEYS_MAX (over it the run fails loudly). A finished shard is
 *      written as sorted segments of FINAL_SEGMENT rows with their fingerprints.
 *   3. publish, per day: the shards' sorted segments are merged page by page into a new generation
 *      of lake_totals / lake_viewer_days (gen = this run), PUBLISH_ROWS rows per delivery; then
 *      one upsert of lake_days switches the day to it (fenced on checked_at, so a run never
 *      replaces a newer one); readers join lake_days and see a whole generation or the previous
 *      one, never a mix. An unchanged day (same fingerprint) is not rewritten. Generations no
 *      longer active are deleted in bounded pages afterwards. Day D-4 is final: its distinct-viewer
 *      counts are final too, and its viewer pairs are then deleted from R2 (no viewer hash outlives
 *      the late-arrival window; a lifecycle rule on viewers/ is the backstop).
 *   4. retention: days past TOTALS_KEEP_DAYS / VIEWER_DAYS_KEEP_DAYS, in bounded pages.
 *   5. reconcile (the final day, once the lake covers it): both directions against
 *      analytics_daily, paged: every lake total of the active generation on its primary key, then
 *      every counters total (partial index idx_analytics_daily_day_totals) that the lake lacks.
 *      It is bound to the generation it started on: if the day switches meanwhile, it is
 *      abandoned. The verdict is written fenced on that generation, then the Errors page hears of
 *      it, synchronously and versioned with the run's snapshot (the store ignores older updates).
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
	LAKE_VIEWERS_PREFIX,
	arrivalHourOfKey,
	compactShardPrefix,
	gunzipText,
	gzipText,
	lakeShardOf,
	lakeViewerShardOf,
	putLakeObject,
	readLakeLines,
	readLakeObject,
	viewerShardPrefix,
	LAKE_EVENT_FIELDS,
	LakeCorruptObjectError,
	decodeLakeBytes,
	type LakeBucket,
	type LakeEvent,
	type LakeObjectIdentity,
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
/** Older than this, a run's checkpoints and unswitched generations can belong to no live delivery and are deleted. */
export const LAKE_RUN_DEAD_MS = LAKE_RUN_MAX_AGE_MS + HOUR_MS;
/** Raw objects, and events held, compacted per delivery. */
export const COMPACT_READS = 300;
export const COMPACT_LINES = 30_000;
/** Events per compact part. */
export const COMPACT_PART_EVENTS = 20_000;
/** Aggregation budget per delivery: list calls, compact parts read, lines decoded (events, duplicates and unreadable lines alike) and their characters. */
export const AGG_LISTS = 100;
export const AGG_READS = 200;
export const STEP_LINES = 200_000;
export const STEP_BYTES = 64 * 1024 * 1024;
/**
 * The most distinct event ids + viewer pairs + totals one shard of one day may hold in memory (and
 * in its checkpoint); above it the run fails loudly: raise LAKE_SHARDS. Measured worst case at the
 * cap (test "stays under the memory ceiling"): well under the isolate's 128 MB.
 */
export const SHARD_KEYS_MAX = 150_000;
/** Entries per checkpoint segment, and rows per finished-shard segment. */
export const CHECKPOINT_SEGMENT = 20_000;
export const FINAL_SEGMENT = 2_000;
/** Rows written to a new generation per delivery. */
export const PUBLISH_ROWS = 5_000;
/** Rows deleted per statement, and statements per delivery (old generations, retention). */
export const RECLAIM_PAGE = 2_000;
const RECLAIM_PAGES = 5;
/** List calls (of up to 1,000 keys, each deleted) per delivery when deleting a final day's viewer pairs. */
const PURGE_LISTS = 5;
/** Rows per reconcile query, and queries per delivery. */
export const RECONCILE_PAGE = 2_000;
const RECONCILE_QUERIES = 10;
/** Days before today a run rebuilds: the oldest of them becomes final. */
export const REBUILD_DAYS = LAKE_LATE_DAYS + 1;
/** Days kept in lake_totals, and in lake_viewer_days and lake_days (design T9). */
export const TOTALS_KEEP_DAYS = 35;
export const VIEWER_DAYS_KEEP_DAYS = 91;
/** Mismatches kept as examples per day. */
const RECONCILE_SAMPLE = 10;
/** Per-run checkpoints (kept until the run cannot resume; a lifecycle rule removes leftovers). */
export const LAKE_STATE_PREFIX = 'state/v1/';
/** Diagnostics of rejected lines, never their values (30-day lifecycle rule). */
export const LAKE_QUARANTINE_PREFIX = 'quarantine/v1/';
/**
 * Markers of objects that can't be decoded: corrupt/v1/<key>.<etag>.json (key, size, error class).
 * Not under quarantine/: the marker must outlive the object it marks, and only the bucket's
 * 395-day rule covers it (the object it marks is older and expires no later). A dedicated prefix also
 * lets a run load the markers of a page of keys with one list.
 */
export const LAKE_CORRUPT_PREFIX = 'corrupt/v1/';
/** When the lake's first raw object arrived (written once, by the first compaction). */
export const LAKE_STARTED_KEY = 'meta/v1/started';
/** The Errors page item of a run that failed for good (one item, however many runs fail). */
export const LAKE_FAILED_KEY = 'analytics-lake-rebuild';
/**
 * The Errors page item of lines the rebuild could not count: one plain, unversioned report per run
 * that found new ones, with that run's counts and the quarantine prefix. Its occurrences count
 * runs, not lines; a redelivered report only adds a run.
 */
export const LAKE_REJECTED_KEY = 'analytics-lake-rejected';
/** The Errors page item of lake files that could not be decoded at all (reported like LAKE_REJECTED_KEY, per run that marked new ones). */
export const LAKE_CORRUPT_KEY = 'analytics-lake-corrupt';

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
	/** The generation compared (lake_days.gen) */
	gen?: string;
	/** The day switched to another generation while it was compared: no verdict (the newer run gives one) */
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
	/** Rows of the run's totals and viewer counts */
	totals: number;
	viewerRows: number;
	/** Rows written to the new generations (0 when the day had not changed) */
	written: number;
	/** Rows of inactive generations deleted */
	reclaimed: number;
	/** Viewer-pair files deleted from R2 (a final day) */
	purgedPairs: number;
	/** The day's viewer counts are final (its pairs deleted) */
	viewersFinal: boolean;
	/** False when a newer run had already published this day (nothing switched) */
	published: boolean;
	reconcile?: DayReconcile;
}

type Key3 = [string, string, string];
/** A total or a viewer count: ['video', video_id, 'viewers', n] for the latter. */
type Row = [string, string, string, number];

interface ReconcileProgress {
	day: string;
	/** The generation (lake_days.gen) the comparison is bound to */
	gen: string;
	pass: 'lake' | 'counters';
	after: Key3 | null;
	result: DayReconcile;
}

/** What the run will publish for one day (from its shards' indexes). */
interface DayPlan {
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
	totals: number;
	viewerRows: number;
	fingerprint: string;
	viewersFingerprint: string;
	writeTotals: boolean;
	writeViewers: boolean;
}

interface PublishProgress {
	day: string;
	step: 'totals' | 'viewers' | 'switch' | 'reclaim' | 'purge';
	plan: DayPlan;
	/** Merge position in the current kind */
	after: Key3 | null;
	written: number;
	reclaimed: number;
	purged: number;
	published: boolean;
	viewersFinal: boolean;
	/** reclaim: the table being cleaned, and the generations below this one already looked at */
	reclaimTable: 'totals' | 'viewers';
	reclaimAfter: string;
}

export interface LakeRebuildParams {
	/** The run's snapshot, fixed at its first delivery */
	now?: number;
	phase?: 'compact' | 'aggregate' | 'publish' | 'retention' | 'reconcile';
	compactedObjects?: number;
	compactedParts?: number;
	/** compact: the raw-list cursor (every raw key up to it is compacted, gone or marked) */
	compactAfter?: string | null;
	/** Unreadable raw lines this run found, and the raw files they were in (diagnostics in quarantine/v1/) */
	rejectedLines?: number;
	quarantined?: number;
	/** Lake objects this run newly marked as corrupt (markers in corrupt/v1/) */
	corruptFiles?: number;
	/** Days whose viewer counts are final already (their pairs are gone): not counted again */
	viewersFinal?: string[];
	/** aggregate: next day index * LAKE_SHARDS + shard; publish: next day index */
	cursor?: number;
	/** aggregate: the current shard has a partial checkpoint */
	shardPartial?: boolean;
	publish?: PublishProgress | null;
	days?: LakeDaySummary[];
	reconcile?: ReconcileProgress | null;
	restarted?: number;
}

export interface LakeRunSummary {
	at: string;
	compactedObjects: number;
	compactedParts: number;
	/** Unreadable raw lines this run found, and the raw files they were in (diagnostics in quarantine/v1/) */
	rejectedLines: number;
	quarantined: number;
	/** Lake objects this run found could not be decoded at all (corrupt gzip): markers in corrupt/v1/, never deleted */
	corruptFiles: number;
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

async function deleteKeys(bucket: LakeBucket, keys: string[]): Promise<void> {
	for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

/** Deletes up to `lists` pages (1,000 keys each) under `prefix`; returns how many and whether any are left. */
async function deletePrefix(bucket: LakeBucket, prefix: string, lists: number): Promise<{ deleted: number; more: boolean }> {
	let deleted = 0;
	for (let i = 0; i < lists; i++) {
		const page = await bucket.list({ prefix, limit: 1000 });
		if (!page.objects.length) return { deleted, more: false };
		await deleteKeys(bucket, page.objects.map((o) => o.key));
		deleted += page.objects.length;
		if (!page.truncated) return { deleted, more: false };
	}
	return { deleted, more: true };
}

async function sha256Hex(text: string, chars = 16): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
	return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, chars);
}

async function putJson(bucket: LakeBucket, key: string, value: unknown, createOnly = false): Promise<void> {
	await bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: 'application/json' }, ...(createOnly ? { onlyIf: { etagDoesNotMatch: '*' } } : {}) });
}

async function getJson<T>(bucket: LakeBucket, key: string): Promise<T | null> {
	const object = await bucket.get(key);
	return object ? (JSON.parse(await object.text()) as T) : null;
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

const compareKey = (a: readonly [string, string, string, ...unknown[]], b: readonly [string, string, string, ...unknown[]]) => compareText(a[0]!, b[0]!) || compareText(a[1]!, b[1]!) || compareText(a[2]!, b[2]!);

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

/** The marker of version `etag` of lake object `key` that could not be decoded (create-only). */
export const corruptMarkerKey = (key: string, etag: string) => `${LAKE_CORRUPT_PREFIX}${key}.${etag}.json`;

/** Rejected lines described per object, at most (the rest are counted). */
const QUARANTINE_LINES = 200;
/** Field names described per line, at most. */
const QUARANTINE_FIELDS = 40;

export interface LineDiagnostic {
	/** 1-based line number in the object */
	line: number;
	/** Characters */
	length: number;
	error: 'not-json' | 'not-an-object' | 'invalid-event';
	/** Top-level fields of the lake schema (LAKE_EVENT_FIELDS) → type and length; nested values are only typed */
	fields?: Record<string, string>;
	/** Top-level fields outside the schema: their position among the line's fields and type only, never the name */
	unknown?: Array<{ position: number; type: string }>;
	/** How many fields outside the schema the line has (the list above stops at QUARANTINE_FIELDS) */
	unknownFields?: number;
}

/** What a value is, without the value: its type and length (or key count). */
function shapeOf(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return `array:${value.length}`;
	if (typeof value === 'string') return `string:${value.length}`;
	if (typeof value === 'object') return `object:${Object.keys(value as object).length}`;
	return typeof value;
}

/**
 * The diagnostic of one rejected raw line, or null when the line is a valid event. Allowlisted:
 * the line's number, length and error, and for a JSON object each top-level field's value type
 * and length, named only when the name is a lake schema field (LAKE_EVENT_FIELDS); any other
 * field (whose name could be an email or an id) is given by position and type only. Never a value
 * or an unknown name, at any depth (a nested viewer key included).
 */
export function describeLine(line: string, index: number): LineDiagnostic | null {
	const base = { line: index + 1, length: line.length };
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return { ...base, error: 'not-json' };
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...base, error: 'not-an-object', fields: { '': shapeOf(value) } };
	if (validEvent(value as LakeEvent)) return null;
	const fields: Record<string, string> = {};
	const unknown: Array<{ position: number; type: string }> = [];
	let unknownFields = 0;
	Object.keys(value).forEach((name, position) => {
		const shape = shapeOf((value as Record<string, unknown>)[name]);
		if (LAKE_EVENT_FIELDS.has(name)) fields[name] = shape;
		else if (++unknownFields <= QUARANTINE_FIELDS) unknown.push({ position, type: shape.replace(/:.*$/, '') });
	});
	return { ...base, error: 'invalid-event', fields, ...(unknownFields ? { unknown, unknownFields } : {}) };
}

/** Writes the diagnostic of a raw object's rejected lines (create-only); false when the object is gone. */
async function quarantine(bucket: LakeBucket, key: string): Promise<boolean> {
	const raw = await bucket.get(key);
	if (!raw) return false;
	const bytes = await raw.arrayBuffer();
	const lines = (await decodeLakeBytes(key, bytes, raw)).split('\n');
	const rejected: LineDiagnostic[] = [];
	let more = 0;
	lines.forEach((line, i) => {
		if (!line) return;
		const diagnostic = describeLine(line, i);
		if (!diagnostic) return;
		if (rejected.length < QUARANTINE_LINES) rejected.push(diagnostic);
		else more++;
	});
	await putJson(bucket, `${LAKE_QUARANTINE_PREFIX}${key}.json`, { key, size: bytes.byteLength, lines: rejected, more }, true);
	return true;
}

/**
 * Marks a lake object that can't be decoded (every byte of it was read, see readLakeLines): a
 * create-only marker of its key and etag with its size and error class, no content. The object is
 * never deleted (R2 has no conditional delete, so a delete could remove a newer version under the
 * same key): every run skips it while its etag is marked, and a lifecycle rule removes it (raw
 * files and viewer pairs, which hold viewer hashes, after 5 days). Viewer pairs are removed sooner
 * all the same: the purge of a final day deletes its whole prefix, marked files included. True
 * when the marker is new (a redelivery finds it written already).
 */
async function markCorrupt(bucket: LakeBucket, error: LakeCorruptObjectError): Promise<boolean> {
	logger.warn('[Lake] Corrupt object marked', { key: error.key, size: error.size, error: error.kind });
	const written = await bucket.put(corruptMarkerKey(error.key, error.etag ?? 'none'), JSON.stringify({ key: error.key, etag: error.etag ?? null, size: error.size, error: error.kind }), {
		httpMetadata: { contentType: 'application/json' },
		onlyIf: { etagDoesNotMatch: '*' },
	});
	return written !== null;
}

/**
 * The corrupt markers of a page of listed keys (sorted, `first` to `last`), as key → marked etags,
 * with one list: markers sort like the keys they mark. `covered` is the last key whose markers are
 * all loaded (the page's last, unless over 1000 markers fall in its range).
 */
async function corruptMarks(bucket: LakeBucket, first: string, last: string): Promise<{ marks: Map<string, Set<string>>; covered: string }> {
	const page = await bucket.list({ prefix: LAKE_CORRUPT_PREFIX, startAfter: `${LAKE_CORRUPT_PREFIX}${first}`, limit: 1000 });
	const marks = new Map<string, Set<string>>();
	let covered = last;
	for (const object of page.objects) {
		const name = object.key.slice(LAKE_CORRUPT_PREFIX.length).replace(/\.json$/, '');
		const dot = name.lastIndexOf('.');
		const key = name.slice(0, dot);
		if (key > last) break;
		marks.set(key, (marks.get(key) ?? new Set()).add(name.slice(dot + 1)));
	}
	if (page.truncated) {
		// The last loaded key may have more etags on the next page: only keys before it are covered
		const lastName = page.objects.at(-1)!.key.slice(LAKE_CORRUPT_PREFIX.length).replace(/\.json$/, '');
		const lastKey = lastName.slice(0, lastName.lastIndexOf('.'));
		if (lastKey <= last) covered = lastKey;
	}
	return { marks, covered };
}

/** All corrupt markers (one list; markers are rare), or null when there are over 1000 (then each page of keys loads its own). */
export async function loadCorruptMarks(bucket: LakeBucket): Promise<Map<string, Set<string>> | null> {
	const page = await bucket.list({ prefix: LAKE_CORRUPT_PREFIX, limit: 1000 });
	if (page.truncated) return null;
	const marks = new Map<string, Set<string>>();
	for (const object of page.objects) {
		const name = object.key.slice(LAKE_CORRUPT_PREFIX.length).replace(/\.json$/, '');
		const dot = name.lastIndexOf('.');
		marks.set(name.slice(0, dot), (marks.get(name.slice(0, dot)) ?? new Set()).add(name.slice(dot + 1)));
	}
	return marks;
}

/** Whether the exact marker of this version exists (one HEAD): for a key the loaded marker page can't vouch for. */
async function hasMarker(bucket: LakeBucket, object: { key: string; etag?: string }): Promise<boolean> {
	if (!object.etag) return false;
	const key = corruptMarkerKey(object.key, object.etag);
	if (bucket.head) return (await bucket.head(key)) !== null;
	const found = await bucket.get(key);
	await found?.body?.cancel().catch(() => undefined);
	return found !== null;
}

/** Whether listed object `object` is a version already marked as corrupt. */
const isMarked = (marks: Map<string, Set<string>>, object: { key: string; etag?: string }) => !!object.etag && !!marks.get(object.key)?.has(object.etag);

/**
 * Splits up to `budget` raw objects of closed arrival hours (oldest first; at most COMPACT_LINES
 * events held) into create-only compact parts (events without viewer keys by event-id shard,
 * viewer pairs by viewer shard), then deletes them. An object with unreadable lines gets its
 * diagnostic first; an object that can't be decoded is marked and left (see markCorrupt), and
 * marked versions are skipped.
 *
 * Marked objects are never deleted, so they stay at the front of the list: the run keeps a cursor
 * (`after`, the last key everything up to which is done: compacted, gone or marked) and lists from
 * there, so any number of marked objects never hides a healthy one behind them. Returns what it
 * did, the new cursor, and whether raw objects of closed hours may be left (false only once the
 * listing reached an open hour or its end with everything before it done). A file written while
 * the run lists, under a key before its cursor, is compacted by the next run (each starts at the
 * front).
 */
export async function compactClosedHours(
	bucket: LakeBucket,
	now: number,
	budget = COMPACT_READS,
	after: string | null = null,
): Promise<{ objects: number; parts: number; rejected: number; quarantined: number; corrupt: number; more: boolean; after: string | null }> {
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const none = { objects: 0, parts: 0, rejected: 0, quarantined: 0, corrupt: 0, more: false, after };
	const page = await bucket.list({ prefix: LAKE_EVENTS_PREFIX, limit: 1000, ...(after ? { startAfter: after } : {}) });
	if (!page.objects.length) return none;
	const { marks, covered } = await corruptMarks(bucket, page.objects[0]!.key, page.objects.at(-1)!.key);
	/** Closed-hour keys looked at, in key order, and whether they are passed over (marked, or not a raw file name) */
	const examined: Array<{ key: string; skip: boolean }> = [];
	const take: string[] = [];
	/** The closed hours end inside this page */
	let exhausted = !page.truncated;
	for (const object of page.objects) {
		const hour = arrivalHourOfKey(object.key);
		if (hour !== null && hour >= closedBefore) {
			exhausted = true; // keys sort by arrival: the rest are open
			break;
		}
		const marked = hour === null || (object.key <= covered ? isMarked(marks, object) : await hasMarker(bucket, object));
		if (marked) {
			examined.push({ key: object.key, skip: true });
			continue;
		}
		if (take.length >= budget) {
			exhausted = false;
			break;
		}
		take.push(object.key);
		examined.push({ key: object.key, skip: false });
	}
	/** Taken keys this delivery finished: compacted and deleted, gone already, or marked */
	const handled = new Set<string>();
	const cursorOf = () => {
		let cursor = after;
		for (const e of examined) {
			if (!e.skip && !handled.has(e.key)) break;
			cursor = e.key;
		}
		return cursor;
	};
	if (!take.length) return { ...none, after: cursorOf(), more: !exhausted };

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
	let objects = 0;
	let parts = 0;
	let rejected = 0;
	let quarantined = 0;
	let corrupt = 0;
	let held = 0;
	for (const [hour, keys] of byHour) {
		const read: string[] = [];
		const groups = new Map<string, unknown[]>();
		const push = (prefix: string, item: unknown) => {
			const list = groups.get(prefix) ?? [];
			list.push(item);
			groups.set(prefix, list);
		};
		for (const key of keys) {
			if (held >= COMPACT_LINES) break; // the rest wait for the next delivery (not handled: the cursor stops before them)
			let object: Awaited<ReturnType<typeof readLakeObject>>;
			try {
				object = await readLakeObject(bucket, key);
			} catch (error) {
				// Bytes that never decode: marked and left (an R2 read error or a short read is thrown, and retried)
				if (!(error instanceof LakeCorruptObjectError)) throw error;
				if (await markCorrupt(bucket, error)) corrupt++;
				handled.add(key);
				continue;
			}
			if (!object) {
				handled.add(key); // another delivery compacted it already
				continue;
			}
			objects++;
			read.push(key);
			held += object.events.length;
			let unreadable = object.bad;
			for (const event of object.events) {
				if (!validEvent(event)) {
					unreadable++;
					continue;
				}
				const pair = pairOf(event);
				if (pair) push(viewerShardPrefix(event.day, lakeViewerShardOf(pair.viewer_key)), { v: LAKE_SCHEMA_VERSION, day: event.day, ...pair });
				// The event parts never hold a viewer key: only the pairs do, and they are deleted once final
				delete event.viewer_key;
				push(compactShardPrefix(event.day, lakeShardOf(event)), event);
			}
			if (unreadable) {
				// Durable before the raw object goes
				if (await quarantine(bucket, key)) quarantined++;
				rejected += unreadable;
			}
		}
		if (read.length) {
			// The part's identity is the set of raw objects it holds: a rerun over the same objects names
			// the same parts (create-only: no-op), a delivery that read fewer objects writes other parts
			const tag = await sha256Hex(read.join('\n'));
			const stamp = String(hour).padStart(13, '0');
			for (const [prefix, items] of groups) {
				for (let i = 0; i * COMPACT_PART_EVENTS < items.length; i++) {
					await putLakeObject(bucket, `${prefix}${stamp}-${tag}-${i}.ndjson.gz`, items.slice(i * COMPACT_PART_EVENTS, (i + 1) * COMPACT_PART_EVENTS) as LakeEvent[], { createOnly: true });
					parts++;
				}
			}
			groups.clear();
			await deleteKeys(bucket, read);
			for (const key of read) handled.add(key);
		}
		if (held >= COMPACT_LINES) break;
	}
	const cursor = cursorOf();
	return { objects, parts, rejected, quarantined, corrupt, more: !exhausted || examined.some((e) => !e.skip && !handled.has(e.key)), after: cursor };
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
	/**
	 * Distinct qualified-viewer pairs, `${video_id}\u0000${viewer_key}`: one flat string each (half the
	 * memory of a Set per video); sorted, they group by video, and each group's size is its viewers.
	 */
	pairs: Set<string>;
}

/** Distinct viewers per video, from an aggregate's pairs. */
export function viewerCounts(agg: Pick<ShardAggregate, 'pairs'>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const pair of agg.pairs) {
		const video = pair.slice(0, pair.indexOf('\u0000'));
		counts.set(video, (counts.get(video) ?? 0) + 1);
	}
	return counts;
}

export const totalKey = (entityType: string, entityId: string, metric: string) => `${entityType}\u0000${entityId}\u0000${metric}`;

export const emptyAggregate = (): ShardAggregate => ({ events: 0, duplicates: 0, unknownSchema: 0, totals: new Map(), pairs: new Set() });

function add(totals: Map<string, number>, entityType: string, entityId: string, metric: string, value: number) {
	if (!entityId || !(value > 0)) return;
	const key = totalKey(entityType, entityId, metric);
	totals.set(key, (totals.get(key) ?? 0) + value);
}

/** Adds one event to `into`, counting each event_id once (across every call with the same `seen`). */
export function aggregateEvent(event: LakeEvent, day: string, seen: Set<string>, into: ShardAggregate): void {
	if (!event || event.v !== LAKE_SCHEMA_VERSION || typeof event.event_id !== 'string' || event.day !== day) {
		into.unknownSchema++;
		return;
	}
	if (seen.has(event.event_id)) {
		into.duplicates++;
		return;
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

/** Adds one day's events to `into`, counting each event_id once (across every call with the same `seen`). */
export function aggregateEvents(events: Iterable<LakeEvent>, day: string, seen: Set<string>, into: ShardAggregate = emptyAggregate()): ShardAggregate {
	for (const event of events) aggregateEvent(event, day, seen, into);
	return into;
}

/** Adds one qualified-viewer pair to `into` (distinct per video); returns 1 when it was new. */
export function aggregatePair(raw: unknown, day: string, into: ShardAggregate): number {
	const pair = raw as { v?: unknown; day?: unknown; video_id?: unknown; viewer_key?: unknown } | null;
	if (!pair || pair.v !== LAKE_SCHEMA_VERSION || pair.day !== day || typeof pair.video_id !== 'string' || !pair.video_id || typeof pair.viewer_key !== 'string' || !pair.viewer_key) {
		into.unknownSchema++;
		return 0;
	}
	const key = `${pair.video_id}\u0000${pair.viewer_key}`;
	if (into.pairs.has(key)) return 0;
	into.pairs.add(key);
	return 1;
}

/** Adds one day's qualified-viewer pairs to `into` (distinct per video); returns how many were new. */
export function aggregatePairs(pairs: Iterable<LakeEvent>, day: string, into: ShardAggregate): number {
	let added = 0;
	for (const pair of pairs) added += aggregatePair(pair, day, into);
	return added;
}

interface ShardCounts {
	events: number;
	duplicates: number;
	unknownSchema: number;
	badLines: number;
	parts: number;
}

/** A shard in progress (R2, written last after its segments): what the next delivery needs to carry on exactly. */
interface PartialIndex extends ShardCounts {
	seq: number;
	kind: 'events' | 'viewers';
	/** The last part read whole */
	after: string | null;
	/** The part being read, the line to go on from, and the version of it that was read (etag, size) */
	cur: ({ key: string; line: number } & LakeObjectIdentity) | null;
	pairs: number;
	segs: { seen: number; pairs: number; totals: number };
}

/** A finished shard (R2, written last after its sorted segments). */
export interface ShardFinal extends ShardCounts {
	totals: number;
	viewers: number;
	/** The last key of each segment (segments are sorted and do not overlap) */
	totalsLast: Key3[];
	viewersLast: Key3[];
	fpTotals: string;
	fpViewers: string;
	/** The day's viewer counts were final already: no pairs were read */
	viewersSkipped: boolean;
}

const shardBase = (now: number, day: string, shard: number) => `${LAKE_STATE_PREFIX}run=${now}/day=${day}/shard=${shard}/`;
const partialIndexKey = (base: string) => `${base}partial/index.json`;
const partialSegKey = (base: string, seq: number, name: string, i: number) => `${base}partial/${seq}/${name}-${i}.json`;
const finalIndexKey = (base: string) => `${base}final/index.json`;
const finalSegKey = (base: string, kind: 'totals' | 'viewers', i: number) => `${base}final/${kind}-${i}.json`;

/** Writes `items` as JSON segments of `size`; returns how many. */
async function writeSegments<T>(bucket: LakeBucket, keyOf: (i: number) => string, items: Iterable<T>, size: number): Promise<number> {
	let chunk: T[] = [];
	let n = 0;
	for (const item of items) {
		chunk.push(item);
		if (chunk.length >= size) {
			await putJson(bucket, keyOf(n++), chunk);
			chunk = [];
		}
	}
	if (chunk.length) await putJson(bucket, keyOf(n++), chunk);
	return n;
}

async function readSegments<T>(bucket: LakeBucket, keyOf: (i: number) => string, n: number, each: (item: T) => void): Promise<void> {
	for (let i = 0; i < n; i++) {
		const items = await getJson<T[]>(bucket, keyOf(i));
		if (!items) throw new Error(`analytics lake checkpoint segment missing: ${keyOf(i)}`);
		for (const item of items) each(item);
	}
}

/** Writes rows given in sorted order as segments of FINAL_SEGMENT, with each segment's last key and a fingerprint of all of them. */
class SortedWriter {
	private rows: Row[] = [];
	private readonly last: Key3[] = [];
	private readonly hashes: string[] = [];
	private count = 0;
	constructor(
		private readonly bucket: LakeBucket,
		private readonly keyOf: (i: number) => string,
	) {}
	async add(row: Row): Promise<void> {
		this.rows.push(row);
		this.count++;
		if (this.rows.length >= FINAL_SEGMENT) await this.flush();
	}
	private async flush(): Promise<void> {
		if (!this.rows.length) return;
		const text = JSON.stringify(this.rows);
		await this.bucket.put(this.keyOf(this.last.length), text, { httpMetadata: { contentType: 'application/json' } });
		this.last.push(keyOf3(this.rows[this.rows.length - 1]!));
		this.hashes.push(await sha256Hex(text, 32));
		this.rows = [];
	}
	async done(): Promise<{ last: Key3[]; fp: string; count: number }> {
		await this.flush();
		return { last: this.last, fp: await sha256Hex(`${this.count}:${this.hashes.join(',')}`, 32), count: this.count };
	}
}

const keyOf3 = (row: Row): Key3 => [row[0], row[1], row[2]];

/** What one delivery may still do. */
export interface AggregateBudget {
	lists: number;
	reads: number;
	lines: number;
	bytes: number;
}

export const aggregateBudget = (): AggregateBudget => ({ lists: AGG_LISTS, reads: AGG_READS, lines: STEP_LINES, bytes: STEP_BYTES });
const spent = (budget: AggregateBudget) => budget.lists <= 0 || budget.reads <= 0 || budget.lines <= 0 || budget.bytes <= 0;

function* totalEntries(totals: Map<string, number>): Generator<[string, number]> {
	yield* totals.entries();
}

/**
 * Aggregates one shard of one day from its compact parts of closed hours (events, then viewer
 * pairs unless `skipViewers`), within `budget`, streaming each part and stopping inside one when
 * the budget runs out. Resumes from the shard's partial checkpoint when `resume` is set, and
 * saves one (segments, then their index) when it stops early. Returns done once the shard's
 * sorted result and its index are written.
 */
export async function aggregateShardStep(
	bucket: LakeBucket,
	now: number,
	day: string,
	shard: number,
	budget: AggregateBudget,
	resume: boolean,
	skipViewers = false,
	/** Every corrupt marker (loadCorruptMarks), or null/absent to load them per page of parts */
	allMarks: Map<string, Set<string>> | null = null,
): Promise<{ done: boolean; corrupt: number }> {
	// A redelivered step recomputes the shard: the result is the same (create-only parts, a fixed snapshot)
	const base = shardBase(now, day, shard);
	const closedBefore = Math.floor(now / HOUR_MS) * HOUR_MS;
	const agg = emptyAggregate();
	const seen = new Set<string>();
	let seq = 0;
	let kind: PartialIndex['kind'] = 'events';
	let after: string | null = null;
	let cur: PartialIndex['cur'] = null;
	let badLines = 0;
	let parts = 0;
	if (resume) {
		const saved = await getJson<PartialIndex>(bucket, partialIndexKey(base));
		if (saved) {
			({ seq, kind, after, cur, badLines, parts } = saved);
			agg.events = saved.events;
			agg.duplicates = saved.duplicates;
			agg.unknownSchema = saved.unknownSchema;
			await readSegments<string>(bucket, (i) => partialSegKey(base, seq, 'seen', i), saved.segs.seen, (id) => seen.add(id));
			await readSegments<string>(bucket, (i) => partialSegKey(base, seq, 'pairs', i), saved.segs.pairs, (pair) => agg.pairs.add(pair));
			await readSegments<[string, number]>(bucket, (i) => partialSegKey(base, seq, 'totals', i), saved.segs.totals, ([key, value]) => agg.totals.set(key, value));
		}
	}

	/**
	 * Counts the shard again from its first part: the part it stopped inside is gone or another
	 * version, so its counted lines and the rest of it would not be one version of the input.
	 */
	let restarts = 0;
	let corrupt = 0;
	/** Parts this step marked (skipped after the restart whichever way the markers were loaded) */
	const marked = new Map<string, Set<string>>();
	const restart = (why: string, counted = true) => {
		// A corrupt part is marked before its restart, and skipped after it: that is progress, not churn
		if (counted && ++restarts > 3) throw new Error(`analytics lake shard ${shard} of ${day} keeps changing under the rebuild (${why})`);
		logger.warn('[Lake] Shard counted again', { day, shard, why });
		agg.events = 0;
		agg.duplicates = 0;
		agg.unknownSchema = 0;
		agg.totals.clear();
		agg.pairs.clear();
		seen.clear();
		kind = 'events';
		after = null;
		cur = null;
		badLines = 0;
		parts = 0;
	};

	const each = (event: LakeEvent) => {
		if (kind === 'events') aggregateEvent(event, day, seen, agg);
		else aggregatePair(event, day, agg);
		if (seen.size + agg.pairs.size + agg.totals.size > SHARD_KEYS_MAX) {
			throw new Error(`analytics lake shard ${shard} of ${day} holds over ${SHARD_KEYS_MAX} events, viewers and totals: raise LAKE_SHARDS (wiki AUN-ANALYTICS-LAKE, scale triggers)`);
		}
	};
	/**
	 * Reads `key` from line `from` (expecting the version `expect` when resuming inside it): 'done'
	 * when the part is done (or gone before any of it was read), 'stopped' when the budget ran out
	 * inside it, 'restart' when the shard must be counted again (a resumed part gone or replaced, or
	 * a part that can't be decoded, which is marked first and then skipped: some of its lines may
	 * be counted already).
	 */
	const readPart = async (key: string, from: number, expect?: LakeObjectIdentity): Promise<'done' | 'stopped' | 'restart'> => {
		let read: Awaited<ReturnType<typeof readLakeLines>>;
		try {
			read = await readLakeLines(bucket, key, { skip: from, maxLines: budget.lines, maxBytes: budget.bytes, each, ...(expect ? { expect } : {}) });
		} catch (error) {
			if (!(error instanceof LakeCorruptObjectError)) throw error;
			budget.reads--;
			// Some of its lines may be counted already: mark it, then count the shard without it
			if (await markCorrupt(bucket, error)) corrupt++;
			if (error.etag) marked.set(key, (marked.get(key) ?? new Set()).add(error.etag));
			restart(`corrupt part ${key}`, !error.etag);
			return 'restart';
		}
		budget.reads--;
		if (!read || read.changed) {
			if (from === 0) return 'done';
			restart(`${read ? 'replaced' : 'missing'} part ${key}`);
			return 'restart';
		}
		budget.lines -= read.next - from;
		budget.bytes -= read.bytes;
		badLines += read.bad;
		if (read.done) {
			parts++;
			return 'done';
		}
		cur = { key, line: read.next, ...read.identity };
		return 'stopped';
	};

	for (;;) {
		if (spent(budget)) {
			const next = seq + 1;
			const segs = {
				seen: await writeSegments(bucket, (i) => partialSegKey(base, next, 'seen', i), seen, CHECKPOINT_SEGMENT),
				pairs: await writeSegments(bucket, (i) => partialSegKey(base, next, 'pairs', i), agg.pairs, CHECKPOINT_SEGMENT),
				totals: await writeSegments(bucket, (i) => partialSegKey(base, next, 'totals', i), totalEntries(agg.totals), CHECKPOINT_SEGMENT),
			};
			const index: PartialIndex = { seq: next, kind, after, cur, pairs: agg.pairs.size, segs, events: agg.events, duplicates: agg.duplicates, unknownSchema: agg.unknownSchema, badLines, parts };
			await putJson(bucket, partialIndexKey(base), index);
			// The previous checkpoint's segments are no longer referenced
			if (seq) {
				const old = await bucket.list({ prefix: `${base}partial/${seq}/`, limit: 1000 });
				await deleteKeys(bucket, old.objects.map((o) => o.key));
			}
			// Let go of the working set now. The part it stopped inside is still closing its streams, which
			// hold this step's callbacks and so the set; the next step loads its own copy meanwhile.
			seen.clear();
			agg.pairs.clear();
			agg.totals.clear();
			return { done: false, corrupt };
		}
		if (cur) {
			const { key, line, etag, size } = cur;
			cur = null;
			if ((await readPart(key, line, { etag, size })) === 'done') after = key;
			continue;
		}
		const prefix = kind === 'events' ? compactShardPrefix(day, shard) : viewerShardPrefix(day, shard);
		const page = await bucket.list({ prefix, limit: Math.min(1000, Math.max(1, budget.reads)), ...(after ? { startAfter: after } : {}) });
		budget.lists--;
		let kindDone = !page.truncated;
		let marks = allMarks ?? new Map<string, Set<string>>();
		let covered = page.objects.at(-1)?.key ?? '';
		if (!allMarks && page.objects.length) {
			({ marks, covered } = await corruptMarks(bucket, page.objects[0]!.key, covered));
			budget.lists--;
		}
		for (const object of page.objects) {
			const hour = arrivalHourOfKey(object.key);
			if (hour !== null && hour >= closedBefore) {
				kindDone = true; // parts sort by arrival hour: the rest are of open hours
				break;
			}
			if (spent(budget) || object.key > covered) {
				kindDone = false;
				break;
			}
			if (hour === null || isMarked(marks, object) || isMarked(marked, object)) {
				after = object.key; // not a part name, or a version marked as corrupt
				continue;
			}
			const outcome = await readPart(object.key, 0);
			if (outcome === 'done') {
				after = object.key;
				continue;
			}
			kindDone = false;
			break;
		}
		if (!kindDone) continue;
		if (kind === 'events' && !skipViewers) {
			kind = 'viewers';
			after = null;
			seen.clear(); // only the events pass needs it
			continue;
		}
		break;
	}

	// Finished: sorted segments, then the index that marks the shard done. Rows are built one segment
	// at a time from sorted key lists (joined keys sort like their parts: \u0000 is the lowest code point).
	seen.clear();
	const totalKeys = [...agg.totals.keys()].sort(compareText);
	const t = new SortedWriter(bucket, (i) => finalSegKey(base, 'totals', i));
	for (const key of totalKeys) {
		const [type, id, metric] = key.split('\u0000') as Key3;
		await t.add([type, id, metric, agg.totals.get(key)!]);
	}
	totalKeys.length = 0;
	agg.totals.clear();
	const totals = await t.done();
	const pairKeys = [...agg.pairs].sort(compareText);
	agg.pairs.clear();
	const v = new SortedWriter(bucket, (i) => finalSegKey(base, 'viewers', i));
	let video: string | null = null;
	let count = 0;
	for (const pair of pairKeys) {
		const of = pair.slice(0, pair.indexOf('\u0000'));
		if (of !== video) {
			if (video !== null) await v.add(['video', video, 'viewers', count]);
			video = of;
			count = 0;
		}
		count++;
	}
	if (video !== null) await v.add(['video', video, 'viewers', count]);
	pairKeys.length = 0;
	const viewers = await v.done();
	const index: ShardFinal = {
		events: agg.events,
		duplicates: agg.duplicates,
		unknownSchema: agg.unknownSchema,
		badLines,
		parts,
		totals: totals.count,
		viewers: viewers.count,
		totalsLast: totals.last,
		viewersLast: viewers.last,
		fpTotals: totals.fp,
		fpViewers: viewers.fp,
		viewersSkipped: skipViewers,
	};
	await putJson(bucket, finalIndexKey(base), index);
	return { done: true, corrupt };
}

// ---------------------------------------------------------------------------
// 3. Publish: write a new generation in pages, switch the day's pointer, reclaim, purge
// ---------------------------------------------------------------------------

const JSON_CHUNK = 500;

function chunks<T>(rows: T[], size = JSON_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
	return out;
}

async function readShardFinals(bucket: LakeBucket, now: number, day: string): Promise<ShardFinal[]> {
	const finals: ShardFinal[] = [];
	for (let shard = 0; shard < LAKE_SHARDS; shard++) {
		const index = await getJson<ShardFinal>(bucket, finalIndexKey(shardBase(now, day, shard)));
		if (!index) throw new Error(`analytics lake checkpoint missing for ${day} shard ${shard}`);
		finals.push(index);
	}
	return finals;
}

interface DayRow {
	gen: string;
	fingerprint: string;
	viewers_gen: string;
	viewers_fingerprint: string;
	viewers_final: number;
	checked_at: string;
}

const dayRow = (db: D1Database, day: string) =>
	db.prepare('SELECT gen, fingerprint, viewers_gen, viewers_fingerprint, viewers_final, checked_at FROM lake_days WHERE day = ?').bind(day).first<DayRow>();

/** The run's plan for a day, from its shards' indexes and the day's published row. */
async function planDay(finals: ShardFinal[], row: DayRow | null): Promise<DayPlan> {
	const sum = (pick: (f: ShardFinal) => number) => finals.reduce((n, f) => n + pick(f), 0);
	const viewersSkipped = finals.some((f) => f.viewersSkipped);
	const fingerprint = await sha256Hex(finals.map((f) => f.fpTotals).join(','), 32);
	const viewersFingerprint = viewersSkipped && row ? row.viewers_fingerprint : await sha256Hex(finals.map((f) => f.fpViewers).join(','), 32);
	return {
		events: sum((f) => f.events),
		duplicates: sum((f) => f.duplicates),
		unknownSchema: sum((f) => f.unknownSchema),
		badLines: sum((f) => f.badLines),
		parts: sum((f) => f.parts),
		totals: sum((f) => f.totals),
		viewerRows: sum((f) => f.viewers),
		fingerprint,
		viewersFingerprint,
		// An unchanged day keeps its generation: nothing is rewritten
		writeTotals: !row || row.fingerprint !== fingerprint,
		writeViewers: !viewersSkipped && (!row || row.viewers_fingerprint !== viewersFingerprint),
	};
}

/**
 * The next page of a day's merged rows after `after`: each shard's segment holding the first key
 * past `after` is loaded (one per shard), the page ends at the smallest of their last keys (so every
 * shard's rows up to it are loaded), rows of the same key from different shards are summed, and
 * the page is cut at PUBLISH_ROWS.
 */
export async function mergePage(
	bucket: LakeBucket,
	now: number,
	day: string,
	finals: ShardFinal[],
	kind: 'totals' | 'viewers',
	after: Key3 | null,
): Promise<{ rows: Row[]; end: Key3 | null; more: boolean }> {
	const lastsOf = (f: ShardFinal) => (kind === 'totals' ? f.totalsLast : f.viewersLast);
	let end: Key3 | null = null;
	const loaded: Row[][] = [];
	for (let shard = 0; shard < finals.length; shard++) {
		const lasts = lastsOf(finals[shard]!);
		const i = after ? lasts.findIndex((k) => compareKey(k, after) > 0) : lasts.length ? 0 : -1;
		if (i < 0) continue;
		const rows = await getJson<Row[]>(bucket, finalSegKey(shardBase(now, day, shard), kind, i));
		if (!rows) throw new Error(`analytics lake segment missing for ${day} shard ${shard}`);
		loaded.push(rows);
		if (!end || compareKey(lasts[i]!, end) < 0) end = lasts[i]!;
	}
	if (!end) return { rows: [], end: null, more: false };
	const sums = new Map<string, number>();
	for (const rows of loaded) {
		for (const row of rows) {
			if (after && compareKey(row, after) <= 0) continue;
			if (compareKey(row, end) > 0) break;
			const key = totalKey(row[0], row[1], row[2]);
			sums.set(key, (sums.get(key) ?? 0) + row[3]);
		}
	}
	loaded.length = 0;
	let merged: Row[] = [...sums].map(([key, value]) => {
		const [t, i, m] = key.split('\u0000') as Key3;
		return [t, i, m, value];
	});
	sums.clear();
	merged.sort((a, b) => compareKey(a, b));
	if (merged.length > PUBLISH_ROWS) {
		merged = merged.slice(0, PUBLISH_ROWS);
		end = keyOf3(merged[merged.length - 1]!);
	}
	const last = end;
	const more = finals.some((f) => {
		const lasts = lastsOf(f);
		return lasts.length > 0 && compareKey(lasts[lasts.length - 1]!, last) > 0;
	});
	return { rows: merged, end, more };
}

async function writeGeneration(db: D1Database, day: string, gen: string, kind: 'totals' | 'viewers', rows: Row[]): Promise<void> {
	if (!rows.length) return;
	const sql =
		kind === 'totals'
			? `INSERT INTO lake_totals (day, gen, entity_type, entity_id, metric, value)
			   SELECT ?2, ?3, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
			   FROM json_each(?1) AS j WHERE 1
			   ON CONFLICT (day, gen, entity_type, entity_id, metric) DO UPDATE SET value = excluded.value`
			: `INSERT INTO lake_viewer_days (day, gen, video_id, viewers)
			   SELECT ?2, ?3, json_extract(j.value, '$[1]'), CAST(json_extract(j.value, '$[3]') AS INTEGER)
			   FROM json_each(?1) AS j WHERE 1
			   ON CONFLICT (day, gen, video_id) DO UPDATE SET viewers = excluded.viewers`;
	await db.batch(chunks(rows).map((part) => db.prepare(sql).bind(JSON.stringify(part), day, gen)));
}

/**
 * Switches a day to the run's generations with one upsert of its lake_days row (fenced: only over
 * an older run's row). Unchanged kinds keep their generation (and the totals their verdict). Viewer
 * counts that are final stay as they are: a newer run may have read viewers_final = 0 before an
 * older one finalized the day and deleted its pairs, so it counted none or only some; the check is
 * on the stored row, inside the upsert, so no run can slip in between.
 */
async function switchDay(db: D1Database, day: string, gen: string, plan: DayPlan, final: boolean): Promise<void> {
	await db
		.prepare(
			`INSERT INTO lake_days (day, final, events, duplicates, bad_lines, objects, gen, fingerprint, viewers_gen, viewers_fingerprint, viewers_final, checked_at, reconcile)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?7, ?9, ?2, ?7, NULL)
			 ON CONFLICT (day) DO UPDATE SET
			   final = excluded.final, events = excluded.events, duplicates = excluded.duplicates, bad_lines = excluded.bad_lines, objects = excluded.objects,
			   gen = CASE WHEN ?10 THEN excluded.gen ELSE lake_days.gen END,
			   fingerprint = CASE WHEN ?10 THEN excluded.fingerprint ELSE lake_days.fingerprint END,
			   reconcile = CASE WHEN ?10 THEN NULL ELSE lake_days.reconcile END,
			   viewers_gen = CASE WHEN ?11 AND lake_days.viewers_final = 0 THEN excluded.viewers_gen ELSE lake_days.viewers_gen END,
			   viewers_fingerprint = CASE WHEN ?11 AND lake_days.viewers_final = 0 THEN excluded.viewers_fingerprint ELSE lake_days.viewers_fingerprint END,
			   viewers_final = MAX(lake_days.viewers_final, excluded.viewers_final),
			   checked_at = excluded.checked_at
			 WHERE lake_days.checked_at < excluded.checked_at`,
		)
		.bind(day, final ? 1 : 0, plan.events, plan.duplicates, plan.badLines, plan.parts, gen, plan.fingerprint, plan.viewersFingerprint, plan.writeTotals ? 1 : 0, plan.writeViewers ? 1 : 0)
		.run();
}

const RECLAIM_TABLES = {
	totals: { table: 'lake_totals', key: 'day, gen, entity_type, entity_id, metric', active: 'gen' },
	viewers: { table: 'lake_viewer_days', key: 'day, gen, video_id', active: 'viewers_gen' },
} as const;

/**
 * Deletes up to RECLAIM_PAGES pages of a day's generations that are not active: older than the
 * active one or no newer than the day's checked_at (they can never become active again: the switch
 * is fenced on checked_at), or older than LAKE_RUN_DEAD_MS (a run that can no longer switch). A
 * newer generation still being written is left alone. Generations are found
 * one at a time on the primary key (day, gen, …), rows deleted by key in pages.
 */
async function reclaimStep(db: D1Database, day: string, now: number, progress: PublishProgress): Promise<{ progress: PublishProgress; done: boolean }> {
	const dead = new Date(now - LAKE_RUN_DEAD_MS).toISOString();
	let { reclaimTable, reclaimAfter, reclaimed } = progress;
	const row = await dayRow(db, day);
	for (let pages = 0; pages < RECLAIM_PAGES; ) {
		const t = RECLAIM_TABLES[reclaimTable];
		const active = row ? (reclaimTable === 'totals' ? row.gen : row.viewers_gen) : '';
		const next = await db.prepare(`SELECT gen FROM ${t.table} WHERE day = ?1 AND gen > ?2 ORDER BY gen LIMIT 1`).bind(day, reclaimAfter).first<{ gen: string }>();
		if (!next) {
			if (reclaimTable === 'totals') {
				reclaimTable = 'viewers';
				reclaimAfter = '';
				continue;
			}
			return { progress: { ...progress, reclaimTable, reclaimAfter, reclaimed }, done: true };
		}
		// Not active and older than the active one, or as old as the day's fence (a run that old can never
		// switch: a newer run's viewer generation kept out by final counts), or of a dead run
		const fenced = !!row && next.gen <= row.checked_at;
		if (next.gen === active || !(next.gen < active || fenced || next.gen < dead)) {
			reclaimAfter = next.gen;
			continue;
		}
		const deleted = await db
			.prepare(`DELETE FROM ${t.table} WHERE (${t.key}) IN (SELECT ${t.key} FROM ${t.table} WHERE day = ?1 AND gen = ?2 LIMIT ?3)`)
			.bind(day, next.gen, RECLAIM_PAGE)
			.run();
		reclaimed += Number(deleted.meta?.changes ?? 0);
		pages++;
	}
	return { progress: { ...progress, reclaimTable, reclaimAfter, reclaimed }, done: false };
}

// ---------------------------------------------------------------------------
// 4. Retention (bounded pages on the day-first keys)
// ---------------------------------------------------------------------------

async function retentionStep(db: D1Database, now: number): Promise<boolean> {
	const steps: Array<[string, string, string]> = [
		['lake_totals', RECLAIM_TABLES.totals.key, utcDay(now - TOTALS_KEEP_DAYS * DAY_MS)],
		['lake_viewer_days', RECLAIM_TABLES.viewers.key, utcDay(now - VIEWER_DAYS_KEEP_DAYS * DAY_MS)],
		['lake_days', 'day', utcDay(now - VIEWER_DAYS_KEEP_DAYS * DAY_MS)],
	];
	let pages = 0;
	for (const [table, key, before] of steps) {
		for (;;) {
			if (pages++ >= RECLAIM_PAGES) return false;
			const deleted = await db.prepare(`DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE day < ?1 LIMIT ?2)`).bind(before, RECLAIM_PAGE).run();
			if (Number(deleted.meta?.changes ?? 0) < RECLAIM_PAGE) break;
		}
	}
	return true;
}

// ---------------------------------------------------------------------------
// 5. Reconciliation with analytics_daily (key-ordered pages, no scans)
// ---------------------------------------------------------------------------

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function noteMismatch(result: DayReconcile, entity: string, metric: string, lake: number, counters: number) {
	result.mismatched++;
	if (result.sample.length < RECONCILE_SAMPLE) result.sample.push({ entity, metric, lake, counters });
}

const activeGen = async (db: D1Database, day: string) => (await db.prepare('SELECT gen FROM lake_days WHERE day = ?').bind(day).first<{ gen: string }>())?.gen ?? '';

/**
 * Runs up to `queries` pages of the day's reconcile, bound to the generation `progress.gen`: the
 * day's active generation is checked before and after the pages, and a change ends the comparison
 * as superseded. Pass 'lake' walks that generation's totals on the primary key and looks each up
 * in analytics_daily by primary key; pass 'counters' walks the counters' day totals (partial
 * index) and counts those the lake lacks.
 */
export async function reconcileStep(db: D1Database, progress: ReconcileProgress, queries = RECONCILE_QUERIES): Promise<{ progress: ReconcileProgress; done: boolean; superseded: boolean }> {
	if ((await activeGen(db, progress.day)) !== progress.gen) return { progress, done: true, superseded: true };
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
					 WHERE l.day = ?1 AND l.gen = ?6 AND (l.entity_type, l.entity_id, l.metric) > (?2, ?3, ?4)
					 ORDER BY l.entity_type, l.entity_id, l.metric LIMIT ?5`,
				)
				.bind(progress.day, t, i, m, RECONCILE_PAGE, progress.gen)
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
				   ON l.day = a.day AND l.gen = ?6 AND l.entity_type = a.entity_type AND l.entity_id = a.entity_id AND l.metric = a.metric
				 WHERE a.day = ?1 AND a.dim = '' AND a.metric IN ('views', 'watch_time', 'visits', 'clicks')
				   AND (a.entity_type, a.entity_id, a.metric) > (?2, ?3, ?4)
				 ORDER BY a.entity_type, a.entity_id, a.metric LIMIT ?5`,
			)
			.bind(progress.day, t, i, m, RECONCILE_PAGE, progress.gen)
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
	// The pages above count only if the generation did not change while they were read
	if ((await activeGen(db, progress.day)) !== progress.gen) return { progress, done: true, superseded: true };
	return { progress: { ...progress, pass, after, result }, done, superseded: false };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The Errors page item of a final day that does not match the counters (one per day). */
export const reconcileNeedsActionKey = (day: string) => `analytics-lake-reconcile:${day}`;

/** A run's version on the Errors page: its snapshot (the store ignores updates older than the one it holds). */
const runVersion = (now: number) => new Date(now).toISOString();

/**
 * Sends Errors page reports and waits for them. True only when at least one post was made and every
 * post was accepted (2xx): a reporter without its URL or key posts nothing and returns early, which
 * is not a delivery. On false the caller keeps what it would otherwise delete, and the next run
 * reports again.
 */
async function sendReports(env: ErrorReporterEnv, send: (ctx: { waitUntil(promise: Promise<unknown>): void }, fetchImpl: typeof fetch) => void): Promise<boolean> {
	const pending: Promise<unknown>[] = [];
	let ok = true;
	let posted = 0;
	const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
		posted++;
		return globalThis.fetch(input, init).then(
			(response) => {
				if (!response.ok) ok = false;
				return response;
			},
			(error: unknown) => {
				ok = false;
				throw error;
			},
		);
	}) as typeof fetch;
	send({ waitUntil: (promise) => void pending.push(promise) }, fetchImpl);
	await Promise.all(pending);
	return ok && posted > 0;
}

async function finish(env: LakeRebuildEnv, bucket: LakeBucket, db: D1Database, job: AdminJob, params: LakeRebuildParams, now: number): Promise<JobOutcome> {
	const reporter = env as unknown as ErrorReporterEnv;
	const gen = runVersion(now);
	const days: LakeDaySummary[] = [];
	for (const day of params.days ?? []) {
		const reconcile = day.reconcile;
		if (!day.final || !day.published || !reconcile?.covered || reconcile.superseded || !reconcile.gen) {
			days.push(day);
			continue;
		}
		// The verdict lands only on the generation it compared; the Errors page hears of it only then
		const written = await db.prepare('UPDATE lake_days SET reconcile = ?1 WHERE day = ?2 AND gen = ?3').bind(JSON.stringify(reconcile), day.day, reconcile.gen).run();
		if (!(Number(written.meta?.changes ?? 0) > 0)) {
			days.push({ ...day, reconcile: { ...reconcile, superseded: true } });
			continue;
		}
		days.push(day);
		await sendReports(reporter, (ctx, fetchImpl) => {
			if (reconcile.mismatched > 0) {
				reportNeedsAction(
					'api-videos',
					reporter,
					ctx,
					{
						key: reconcileNeedsActionKey(day.day),
						version: gen,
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
					},
					fetchImpl,
				);
			} else {
				resolveNeedsAction(reporter, ctx, [{ key: reconcileNeedsActionKey(day.day), version: gen }], fetchImpl);
			}
		});
	}

	// Lines and files that could not be counted: never silent. One plain report per run that found
	// new ones (occurrences count runs; a redelivered report only adds one). Unreadable lines of
	// compacted files are reported once, by the run that makes their day's counts final.
	const rejectedLines = params.rejectedLines ?? 0;
	const quarantined = params.quarantined ?? 0;
	const corruptFiles = params.corruptFiles ?? 0;
	const finalDay = days.find((d) => d.final && d.viewersFinal && !(params.viewersFinal ?? []).includes(d.day));
	const compactUnreadable = finalDay ? finalDay.badLines + finalDay.unknownSchema : 0;
	if (rejectedLines > 0 || compactUnreadable > 0) {
		await sendReports(reporter, (ctx, fetchImpl) =>
			reportNeedsAction(
				'api-videos',
				reporter,
				ctx,
				{
					key: LAKE_REJECTED_KEY,
					source: 'admin-job',
					title: 'Analytics lake lines could not be counted',
					message: [
						rejectedLines > 0 ? `The rebuild at ${gen} found ${rejectedLines} unreadable lines in ${quarantined} batch files (details in ${LAKE_QUARANTINE_PREFIX}: schema field types and lengths only, no values; kept 30 days).` : `The rebuild at ${gen} made ${finalDay!.day} final.`,
						compactUnreadable > 0 ? `${compactUnreadable} lines of compacted files for ${finalDay!.day} could not be counted.` : '',
						'Those events are missing from the lake totals. Each occurrence is one run.',
					]
						.filter(Boolean)
						.join(' '),
					itemType: 'admin-job',
					itemId: job.id,
					itemUrl: '/operations/jobs',
					extra: { rejectedLines, quarantined, compactUnreadable, quarantinePrefix: LAKE_QUARANTINE_PREFIX },
				},
				fetchImpl,
			),
		);
	}
	if (corruptFiles > 0) {
		await sendReports(reporter, (ctx, fetchImpl) =>
			reportNeedsAction(
				'api-videos',
				reporter,
				ctx,
				{
					key: LAKE_CORRUPT_KEY,
					source: 'admin-job',
					title: 'Analytics lake files could not be decoded',
					message: `The rebuild at ${gen} found ${corruptFiles} lake files that could not be decoded at all (corrupt gzip). Each is marked in ${LAKE_CORRUPT_PREFIX} (key, etag, size and error class), skipped by every run and left for the bucket's lifecycle rule; its events are missing from the lake totals. Each occurrence is one run.`,
					itemType: 'admin-job',
					itemId: job.id,
					itemUrl: '/operations/jobs',
					extra: { corruptFiles, markerPrefix: LAKE_CORRUPT_PREFIX },
				},
				fetchImpl,
			),
		);
	}

	// Checkpoints of runs that can no longer resume (bounded). This run's stay (a lifecycle rule removes
	// them): if the job runner fails to record this success, the redelivered step still finds them.
	const runs = await bucket.list({ prefix: LAKE_STATE_PREFIX, delimiter: '/', limit: 100 });
	let cleaned = 0;
	for (const prefix of runs.delimitedPrefixes ?? []) {
		const at = Number(/run=(\d+)\/$/.exec(prefix)?.[1]);
		if (!Number.isFinite(at) || at >= now - LAKE_RUN_DEAD_MS) continue;
		await deletePrefix(bucket, prefix, 5);
		if (++cleaned >= 3) break;
	}
	await sendReports(reporter, (ctx, fetchImpl) => resolveNeedsAction(reporter, ctx, [{ key: LAKE_FAILED_KEY, version: gen }], fetchImpl));

	const summary: LakeRunSummary = {
		at: gen,
		compactedObjects: params.compactedObjects ?? 0,
		compactedParts: params.compactedParts ?? 0,
		rejectedLines,
		quarantined,
		corruptFiles,
		days,
		restarted: params.restarted ?? 0,
	};
	logger.info('[Lake] Rebuild run', {
		at: summary.at,
		compactedObjects: summary.compactedObjects,
		rejectedLines: summary.rejectedLines,
		days: days.map((d) => ({ day: d.day, events: d.events, written: d.written, reclaimed: d.reclaimed, published: d.published, viewersFinal: d.viewersFinal, mismatched: d.reconcile?.mismatched, superseded: d.reconcile?.superseded })),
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
	const gen = runVersion(now);
	const days = rebuildDays(now);
	const next = (patch: LakeRebuildParams, note: string): JobOutcome => ({ done: false, params: { ...params, ...patch } as Record<string, unknown>, note });

	/** After publish and retention: compare the final day, or finish. */
	const afterPublish = async (summaries: LakeDaySummary[]): Promise<JobOutcome> => {
		const finalDay = summaries[0];
		if (finalDay?.published && finalDay.reconcile?.covered) {
			const bound = await activeGen(db, finalDay.day);
			const result: DayReconcile = { ...finalDay.reconcile, gen: bound };
			const updated = summaries.map((d, i) => (i === 0 ? { ...d, reconcile: result } : d));
			return next({ phase: 'reconcile', days: updated, reconcile: { day: finalDay.day, gen: bound, pass: 'lake', after: null, result } }, `Comparing ${finalDay.day} with the counters`);
		}
		return finish(env, bucket, db, job, { ...params, days: summaries }, now);
	};

	switch (params.phase ?? 'compact') {
		case 'compact': {
			const step = await compactClosedHours(bucket, now, COMPACT_READS, params.compactAfter ?? null);
			const patch: LakeRebuildParams = {
				compactAfter: step.after,
				compactedObjects: (params.compactedObjects ?? 0) + step.objects,
				compactedParts: (params.compactedParts ?? 0) + step.parts,
				rejectedLines: (params.rejectedLines ?? 0) + step.rejected,
				quarantined: (params.quarantined ?? 0) + step.quarantined,
				corruptFiles: (params.corruptFiles ?? 0) + step.corrupt,
			};
			if (step.more) return next(patch, `Compacting closed hours (${patch.compactedObjects} batch files so far)`);
			// Days whose viewer counts are final already: their pairs are gone, their counts are kept
			const final = await db
				.prepare(`SELECT day FROM lake_days WHERE day IN (${days.map((_, i) => `?${i + 1}`).join(', ')}) AND viewers_final = 1`)
				.bind(...days)
				.all<{ day: string }>();
			return next({ ...patch, phase: 'aggregate', cursor: 0, shardPartial: false, viewersFinal: (final.results ?? []).map((r) => r.day) }, 'Counting the events');
		}
		case 'aggregate': {
			let cursor = params.cursor ?? 0;
			let partial = params.shardPartial ?? false;
			const total = days.length * LAKE_SHARDS;
			const budget = aggregateBudget();
			const finalViewers = new Set(params.viewersFinal ?? []);
			const marks = await loadCorruptMarks(bucket);
			budget.lists--;
			let corruptFiles = params.corruptFiles ?? 0;
			while (cursor < total && !spent(budget)) {
				const day = days[Math.floor(cursor / LAKE_SHARDS)]!;
				const step = await aggregateShardStep(bucket, now, day, cursor % LAKE_SHARDS, budget, partial, finalViewers.has(day), marks);
				corruptFiles += step.corrupt;
				if (!step.done) {
					partial = true;
					break;
				}
				cursor++;
				partial = false;
			}
			return cursor < total
				? next({ cursor, shardPartial: partial, corruptFiles }, `Counting the events (${cursor} of ${total} day shards)`)
				: next({ phase: 'publish', cursor: 0, shardPartial: false, publish: null, days: [], corruptFiles }, 'Writing the totals');
		}
		case 'publish': {
			const cursor = params.cursor ?? 0;
			const day = days[cursor]!;
			const final = cursor === 0;
			let pub = params.publish && params.publish.day === day ? params.publish : null;
			const advance = async (p: PublishProgress | null, plan: DayPlan | null, published: boolean): Promise<JobOutcome> => {
				const started = final ? await lakeStartedAt(bucket) : null;
				const summary: LakeDaySummary = {
					day,
					final,
					events: plan?.events ?? 0,
					duplicates: plan?.duplicates ?? 0,
					unknownSchema: plan?.unknownSchema ?? 0,
					badLines: plan?.badLines ?? 0,
					parts: plan?.parts ?? 0,
					totals: plan?.totals ?? 0,
					viewerRows: plan?.viewerRows ?? 0,
					written: p?.written ?? 0,
					reclaimed: p?.reclaimed ?? 0,
					purgedPairs: p?.purged ?? 0,
					viewersFinal: p?.viewersFinal ?? false,
					published,
					...(final ? { reconcile: { checked: 0, mismatched: 0, covered: started !== null && started < dayStart(day), sample: [] } } : {}),
				};
				const done = [...(params.days ?? []), summary];
				if (cursor + 1 < days.length) return next({ cursor: cursor + 1, days: done, publish: null }, `Writing the totals (${cursor + 1} of ${days.length} days)`);
				return next({ phase: 'retention', days: done, publish: null }, 'Deleting expired totals');
			};

			if (!pub) {
				const finals = await readShardFinals(bucket, now, day);
				const row = await dayRow(db, day);
				const plan = await planDay(finals, row);
				if (row && row.checked_at > gen) return advance(null, plan, false); // a newer run published this day
				const switched = row?.checked_at === gen; // this step was redelivered after the switch
				pub = {
					day,
					step: switched ? 'reclaim' : plan.writeTotals ? 'totals' : plan.writeViewers ? 'viewers' : 'switch',
					plan,
					after: null,
					written: 0,
					reclaimed: 0,
					purged: 0,
					published: switched,
					viewersFinal: switched && row!.viewers_final === 1,
					reclaimTable: 'totals',
					reclaimAfter: '',
				};
			}
			const label = `${day} (${cursor + 1} of ${days.length} days)`;
			switch (pub.step) {
				case 'totals':
				case 'viewers': {
					const kind = pub.step;
					const page = await mergePage(bucket, now, day, await readShardFinals(bucket, now, day), kind, pub.after);
					await writeGeneration(db, day, gen, kind, page.rows);
					const written = pub.written + page.rows.length;
					if (page.more) return next({ publish: { ...pub, after: page.end, written } }, `Writing the ${kind === 'totals' ? 'totals' : 'viewer counts'} of ${label}`);
					const step = kind === 'totals' && pub.plan.writeViewers ? 'viewers' : 'switch';
					return next({ publish: { ...pub, step, after: null, written } }, `Writing the totals of ${label}`);
				}
				case 'switch': {
					await switchDay(db, day, gen, pub.plan, final);
					const row = await dayRow(db, day);
					const published = row?.checked_at === gen;
					// Lost to a newer run: its generations are the day's; ours are reclaimed later as older ones
					if (!published) return advance(pub, pub.plan, false);
					return next({ publish: { ...pub, step: 'reclaim', published, viewersFinal: row!.viewers_final === 1 } }, `Switched ${label}`);
				}
				case 'reclaim': {
					const step = await reclaimStep(db, day, now, pub);
					if (!step.done) return next({ publish: step.progress }, `Deleting old totals of ${label}`);
					if (final && step.progress.viewersFinal) return next({ publish: { ...step.progress, step: 'purge' } }, `Deleting the viewer pairs of ${day}`);
					return advance(step.progress, pub.plan, pub.published);
				}
				case 'purge': {
					// The day's viewer counts are final: no viewer hash of it stays in the lake. The whole prefix
					// goes, marked corrupt pair files included: corrupt handling leaves an object in place, but
					// the privacy purge still removes it (their markers stay, harmless, until the 395-day rule).
					const purge = await deletePrefix(bucket, `${LAKE_VIEWERS_PREFIX}day=${day}/`, PURGE_LISTS);
					const progress = { ...pub, purged: pub.purged + purge.deleted };
					if (purge.more) return next({ publish: progress }, `Deleting the viewer pairs of ${day} (${progress.purged} files)`);
					return advance(progress, pub.plan, pub.published);
				}
				default:
					throw new Error(`unknown analytics lake publish step ${String((pub as { step?: unknown }).step)}`);
			}
		}
		case 'retention': {
			if (!(await retentionStep(db, now))) return next({}, 'Deleting expired totals');
			return afterPublish(params.days ?? []);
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

/**
 * Errors page item for a run that failed after its retries: one stable item, resolved by the next
 * good run. Versioned with the failed run's snapshot, so an older run's late success cannot resolve it.
 */
export function flagLakeRebuildFailed(env: unknown, job: Pick<AdminJob, 'id' | 'kind'> & { params?: unknown }, error: string): Promise<boolean> {
	const reporter = env as ErrorReporterEnv;
	const now = (job.params as LakeRebuildParams | undefined)?.now;
	return sendReports(reporter, (ctx, fetchImpl) =>
		reportNeedsAction(
			'api-videos',
			reporter,
			ctx,
			{
				key: LAKE_FAILED_KEY,
				...(typeof now === 'number' ? { version: runVersion(now) } : {}),
				source: 'admin-job',
				title: 'Analytics totals were not rebuilt',
				message: `The hourly analytics lake rebuild failed after its retries: ${error.slice(0, 400)}. Studio and ranking still read the counters; the lake totals keep their last good values until a run succeeds.`,
				itemType: 'admin-job',
				itemId: job.id,
				itemUrl: '/operations/jobs',
				retry: { kind: 'service', service: 'api-videos', path: '/internal/admin/jobs/retry', body: { jobId: job.id, kind: job.kind } },
				retryLabel: 'Retry job',
				extra: { jobId: job.id },
			},
			fetchImpl,
		),
	);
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
