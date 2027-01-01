/**
 * Shared cache and D1 overload protection for GET /api/discovery/home.
 *
 * Why this exists:
 * Previously DiscoveryHome only cached per-colo in Cache API (90s TTL), fanned out up to
 * 16 parallel railPage() calls (~34 D1 queries) on every miss, and sent Cache-Control: no-store
 * (without caching) whenever any rail read failed — creating a per-request retry storm when
 * SEARCH_DB was busy.
 *
 * Layering:
 *   L1: Cache API (per-colo, 60s TTL) for the final response per (language, limit).
 *   L2: Shared precomputed snapshot in global_settings R2 ('discovery/home/v1/snapshot.json'),
 *       written by the hourly discovery.rank job and lazily refreshed (stale-while-revalidate,
 *       coalesced per isolate) when older than HOME_SNAPSHOT_TTL_MS, with a 60s isolate memory
 *       cache in front of R2.
 *   L3: Batched D1 read (2 batch calls instead of ~34 queries) when no fresh snapshot exists.
 *       If D1 fails, a 60s D1 backoff marker (isolate + Cache API) and stale-if-error fallback
 *       prevent D1 failures from repeating per request.
 */
import { discoveryVisibilityEpochs, isKidsCategory, DISCOVERY_HOME_RAILS, type DiscoveryHomeRail, type VideoObject, tenantMap, tenantCacheKey } from '@al-ummah/shared-types';
import { channelNamesByIds } from '../channelNames';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../edge-cache';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { isVideoPubliclyVisible } from '../visibility';
import type { RailId } from './job';
import type { ItemReason } from './rank';
import { mapVideoReads } from './videoReads';
import { feedItem } from './sectionResponse';
import { encodeRailCursor, isKidsScope, railItemsSql, railLabelFields, railScope, type RailMeta } from './serve';

export const HOME_RAIL_KEYS = DISCOVERY_HOME_RAILS;
export type HomeRailKey = DiscoveryHomeRail;
export const DEFAULT_HOME_RAILS: readonly HomeRailKey[] = HOME_RAIL_KEYS;

export const HOME_RAIL_ID: Record<Exclude<HomeRailKey, 'categories'>, RailId> = {
	featured: 'featured',
	trending: 'trending:week',
	new: 'new',
	popular: 'popular',
};

/** A rail with fewer videos than this stays off the home page. */
export const MIN_HOME_ITEMS = 4;
/** Category rails shown at most (the admin's category order). */
export const MAX_CATEGORY_RAILS = 4;
export const MAX_HOME_LIMIT = 24;
const HOME_OVERFETCH = 8;
const SNAPSHOT_READ_LIMIT = MAX_HOME_LIMIT + HOME_OVERFETCH;
const OVERFETCH_ITEMS = 8;

export const HOME_TTL = 60;
export const VIDEO_TTL = HOME_TTL;
export const HOME_SNAPSHOT_KEY = 'discovery/home/v1/snapshot.json';
/**
 * A snapshot older than this is served and rebuilt in the background. The hourly discovery.rank
 * run rewrites it anyway, and the rails it reads change only then, so a rebuild mostly refreshes
 * card details. Every rebuild reads each listed video from R2: at 5 minutes, idle production read
 * the videos bucket ~8,500 times an hour. Snapshot requests independently revalidate visibility.
 */
export const HOME_SNAPSHOT_TTL_MS = 30 * 60 * 1000;
/** Past this a snapshot is not served from L2 while D1 is healthy (a missed hourly run plus margin). */
export const HOME_SNAPSHOT_MAX_AGE_MS = 90 * 60 * 1000;
export const HOME_MEMORY_TTL_MS = 60 * 1000;
export const D1_FAILURE_BACKOFF_MS = 60 * 1000;
export const D1_FAILURE_BACKOFF_SECONDS = Math.ceil(D1_FAILURE_BACKOFF_MS / 1000);
export const HOME_STALE_TTL_SECONDS = 60 * 60;

type WaitUntil = ((promise: Promise<unknown>) => void) | null;

export interface HomeStatement {
	bind(...values: unknown[]): HomeStatement;
	all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
	first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface HomeDb {
	prepare(sql: string): HomeStatement;
	batch?<T = unknown>(statements: HomeStatement[]): Promise<Array<{ results?: T[] }>>;
}

export interface CategoryRow {
	value: string;
	label_en: string;
	label_ar: string;
}

export interface HomeRailOut {
	key: HomeRailKey;
	rail: RailId;
	category?: string;
	categoryLabel?: { en: string; ar: string };
	meta: RailMeta;
	entries: Array<{ video: Record<string, unknown>; position: number; reason: ItemReason; score: number }>;
	nextCursor?: string;
}

export interface HomeSnapshotRail extends HomeRailOut {
	scope: string;
}

export interface HomeSnapshot {
	/** Withdrawal epochs sampled before checking the R2 video bodies. Absent on older snapshots. */
	visibilityEpochs?: Record<string, string>;
	v: 1;
	generatedAt: number;
	order: HomeRailKey[];
	rails: HomeSnapshotRail[];
}

export interface HomeApiResponse {
	success: true;
	data: {
		rails: Array<{
			key: HomeRailKey;
			rail: RailId;
			category?: string;
			categoryLabel?: { en: string; ar: string };
			info: ReturnType<typeof railLabelFields>;
			data: Record<string, unknown>[];
			cursor?: string;
		}>;
	};
}

export interface HomeCacheEnv {
	SEARCH_DB?: unknown;
	videos?: R2Bucket;
	channels?: R2Bucket;
	global_settings?: R2Bucket;
}

// tenant-safe: kept by bucket, and each tenant has its own
let snapshotMemByBucket = new WeakMap<object, { snapshot: HomeSnapshot; readAt: number; etag?: string }>();
// A cancelled request may never run its finally block.
const BUILD_LEASE_MS = 15_000;
const buildingByOrigin = tenantMap<string, { until: number }>();
const d1BackoffByOrigin = tenantMap<string, number>();

function claimHomeBuild(requestUrl: string): (() => void) | null {
	const origin = originOfUrl(requestUrl);
	const now = Date.now();
	const active = buildingByOrigin.get(origin);
	if (active && active.until > now) return null;
	const lease = { until: now + BUILD_LEASE_MS };
	buildingByOrigin.set(origin, lease);
	return () => {
		if (buildingByOrigin.get(origin) === lease) buildingByOrigin.delete(origin);
	};
}

export function resetHomeCacheForTests(): void {
	snapshotMemByBucket = new WeakMap<object, { snapshot: HomeSnapshot; readAt: number }>();
	buildingByOrigin.clear();
	d1BackoffByOrigin.clear();
}

export function originOfUrl(requestUrl: string): string {
	try {
		return new URL(requestUrl).origin;
	} catch {
		return 'https://videos.internal';
	}
}

export function isD1BackoffActive(origin: string, now = Date.now()): boolean {
	const until = d1BackoffByOrigin.get(origin);
	if (!until) return false;
	if (until <= now) {
		d1BackoffByOrigin.delete(origin);
		return false;
	}
	return true;
}

export async function checkD1Backoff(requestUrl: string, now = Date.now()): Promise<boolean> {
	const origin = originOfUrl(requestUrl);
	if (isD1BackoffActive(origin, now)) return true;
	const edgeHit = await readEdgeCache<{ until?: number }>(edgeCacheUrl(requestUrl, 'discovery-home/v1/d1-backoff'));
	if (edgeHit?.until && edgeHit.until > now) {
		d1BackoffByOrigin.set(origin, edgeHit.until);
		return true;
	}
	return false;
}

export function tripD1Backoff(requestUrl: string | undefined, waitUntil: WaitUntil, now = Date.now()): void {
	const until = now + D1_FAILURE_BACKOFF_MS;
	if (requestUrl) {
		d1BackoffByOrigin.set(originOfUrl(requestUrl), until);
		writeEdgeCache(edgeCacheUrl(requestUrl, 'discovery-home/v1/d1-backoff'), { until }, D1_FAILURE_BACKOFF_SECONDS, waitUntil);
	}
}

/** The admin's order and on/off, or the default. */
export async function homeRailOrder(db: HomeDb | undefined): Promise<HomeRailKey[]> {
	if (!db) return [...DEFAULT_HOME_RAILS];
	try {
		const { results = [] } = await db.prepare('SELECT rail, enabled FROM discovery_home_rails ORDER BY position, rail').all<{ rail: string; enabled: number }>();
		return parseRailOrderRows(results);
	} catch {
		return [...DEFAULT_HOME_RAILS];
	}
}

function parseRailOrderRows(results: Array<{ rail: string; enabled: number }>): HomeRailKey[] {
	if (results.length === 0) return [...DEFAULT_HOME_RAILS];
	const known = results.filter((r) => (HOME_RAIL_KEYS as readonly string[]).includes(r.rail));
	return known.filter((r) => Number(r.enabled) === 1).map((r) => r.rail as HomeRailKey);
}

/**
 * Pure: the first `limit` entries with each pinned one in its slot (its rail position): repeats
 * left out of a rail move the ranked videos up, never a pin out of its place. Only a pin whose slot
 * is within the row is held there; one past the row's end keeps its place in position order, so it
 * shows here when repeats moved it up, or on the next page (the cursor is the last position shown).
 */
export function keepPinnedSlots<E extends { reason?: string; position?: number }>(entries: readonly E[], limit: number): E[] {
	const held = (e: E) => e.reason === 'pinned' && e.position !== undefined && e.position <= limit;
	const pinned = entries.filter(held);
	if (pinned.length === 0) return entries.slice(0, limit);
	const others = entries.filter((e) => !held(e));
	const out: E[] = [];
	let p = 0;
	let o = 0;
	while (out.length < limit && (p < pinned.length || o < others.length)) {
		const pin = pinned[p];
		if (pin && ((pin.position ?? out.length + 1) <= out.length + 1 || o >= others.length)) {
			out.push(pin);
			p += 1;
		} else {
			out.push(others[o]!);
			o += 1;
		}
	}
	return out;
}

const headingOf = (r: { key: HomeRailKey; category?: string; page: { meta: RailMeta } }) =>
	// Category rails share the 'top' label: their heading is the category name
	r.key === 'categories' ? `cat:${r.category}` : r.page.meta.label;

/**
 * Pure: drop repeats (videos and headings) and thin rails, in order. A video an admin pinned to a
 * rail stays in that rail's slot and is left out of the others, earlier ones included (before, a
 * pinned recent video was shown once in an earlier rail at its ranked place, and the rail it was
 * pinned to dropped it as a repeat).
 *
 * Which rail holds a pinned video is decided over the rails that are actually shown: a pin is
 * reserved for the first shown rail that pins it within its first `limit` slots, the rails are
 * deduplicated, and when that changes which rails show (a thin rail drops out and frees a heading,
 * or a later category moves up into the first MAX_CATEGORY_RAILS) the reservation is made again over
 * the rails now shown, at most once per rail.
 */
export function dedupeHome<T extends { key: HomeRailKey; category?: string; page: { meta: RailMeta; entries: Array<{ video: { id?: unknown }; reason?: string; position?: number }> } }>(
	rails: T[],
	limit: number,
): Array<T & { videos: T['page']['entries'] }> {
	const reserve = (shown: ReadonlySet<T>) => {
		const pinnedTo = new Map<string, T>();
		for (const r of rails) {
			if (!shown.has(r)) continue;
			r.page.entries.forEach((e, i) => {
				// Only a pin its rail can show: in the first `limit` slots
				if (e.reason === 'pinned' && typeof e.video.id === 'string' && (e.position ?? i + 1) <= limit && !pinnedTo.has(e.video.id)) pinnedTo.set(e.video.id, r);
			});
		}
		return pinnedTo;
	};
	const pass = (pinnedTo: ReadonlyMap<string, T>) => {
		const seenVideos = new Set<string>();
		const seenLabels = new Set<string>();
		const out: Array<{ rail: T; row: T & { videos: T['page']['entries'] } }> = [];
		for (const r of rails) {
			const heading = headingOf(r);
			if (seenLabels.has(heading)) continue;
			const kept = r.page.entries.filter((e) => typeof e.video.id === 'string' && !seenVideos.has(e.video.id) && (pinnedTo.get(e.video.id) ?? r) === r);
			const videos = keepPinnedSlots(kept, limit);
			if (videos.length < MIN_HOME_ITEMS) continue;
			seenLabels.add(heading);
			for (const v of videos) seenVideos.add(v.video.id as string);
			out.push({ rail: r, row: { ...r, videos } });
		}
		return out;
	};
	// The rails a viewer sees: only the first category rails show (materializeHomeResponse)
	const shownOf = (out: ReturnType<typeof pass>) => {
		let categories = 0;
		return new Set(out.filter((o) => o.rail.key !== 'categories' || ++categories <= MAX_CATEGORY_RAILS).map((o) => o.rail));
	};
	const keyOf = (set: ReadonlySet<T>) => rails.map((r) => (set.has(r) ? '1' : '0')).join('');
	// Rails that held a reservation in a pass and still did not show: they lose their claim
	const failed = new Set<T>();
	const run = (shown: ReadonlySet<T>) => {
		const pinnedTo = reserve(shown);
		const out = pass(pinnedTo);
		const next = shownOf(out);
		for (const r of new Set(pinnedTo.values())) if (!next.has(r)) failed.add(r);
		return { out, next };
	};
	let shown: ReadonlySet<T> = new Set(rails);
	const seen = new Set<string>([keyOf(shown)]);
	let { out, next } = run(shown);
	for (let i = 0; i < rails.length; i++) {
		const key = keyOf(next);
		if (key === keyOf(shown)) return out.map((o) => o.row);
		if (seen.has(key)) {
			// Two states taking turns (a reservation makes its rail show, which hides the rail that
			// freed it, and back): settle by leaving out the rails that failed while holding a pin
			return pass(reserve(new Set(rails.filter((r) => !failed.has(r))))).map((o) => o.row);
		}
		seen.add(key);
		shown = next;
		({ out, next } = run(shown));
	}
	return out.map((o) => o.row);
}

/** Pure: the snapshot as viewers may see it: without its category rows while categories are hidden from them (viewer-categories.ts). */
export function snapshotForViewers(snapshot: HomeSnapshot, categories: boolean): HomeSnapshot {
	if (categories) return snapshot;
	return { ...snapshot, order: snapshot.order.filter((key) => key !== 'categories'), rails: snapshot.rails.filter((rail) => rail.key !== 'categories') };
}

/** Pure: materialize a language + limit view from a precomputed HomeSnapshot without hitting D1 or R2. */
export function materializeHomeResponse(snapshot: HomeSnapshot, language: 'ar' | 'en' | undefined, limit: number): HomeApiResponse {
	const preferredScope = railScope({ language });
	const byKeyAndScope = new Map<string, HomeSnapshotRail>();
	for (const r of snapshot.rails) {
		byKeyAndScope.set(`${r.key}\u0000${r.category ?? ''}\u0000${r.scope}`, r);
	}
	const ordered: Array<{
		key: HomeRailKey;
		rail: RailId;
		category?: string;
		categoryLabel?: { en: string; ar: string };
		nextCursor?: string;
		page: { meta: RailMeta; entries: HomeRailOut['entries'] };
	}> = [];
	const categoryRails: HomeSnapshotRail[] = [];
	for (const r of snapshot.rails) {
		if (r.key === 'categories') categoryRails.push(r);
	}
	for (const key of snapshot.order) {
		if (key !== 'categories') {
			const hit =
				byKeyAndScope.get(`${key}\u0000\u0000${preferredScope}`) ??
				(preferredScope ? byKeyAndScope.get(`${key}\u0000\u0000`) : undefined);
			if (hit) {
				ordered.push({
					key: hit.key,
					rail: hit.rail,
					nextCursor: hit.nextCursor,
					page: { meta: hit.meta, entries: hit.entries },
				});
			}
		} else {
			for (const catRail of categoryRails) {
				ordered.push({
					key: catRail.key,
					rail: catRail.rail,
					category: catRail.category,
					categoryLabel: catRail.categoryLabel,
					nextCursor: catRail.nextCursor,
					page: { meta: catRail.meta, entries: catRail.entries },
				});
			}
		}
	}
	let categories = 0;
	const displayed = dedupeHome(ordered, limit).filter((r) => r.key !== 'categories' || ++categories <= MAX_CATEGORY_RAILS);
	const rails = displayed.map((r) => {
		// The furthest position shown (a pin can sit in an early slot at the end of the list)
		const lastDisplayed = r.videos.length ? Math.max(...r.videos.map((v) => v.position)) : null;
		const lastEntry = r.page.entries.at(-1);
		const cursor =
			lastDisplayed !== null && lastEntry && lastDisplayed < lastEntry.position
				? encodeRailCursor(lastDisplayed)
				: r.nextCursor;
		return {
			key: r.key,
			rail: r.rail,
			...(r.category ? { category: r.category, categoryLabel: r.categoryLabel } : {}),
			info: railLabelFields(r.page.meta),
			data: r.videos.map((entry) => entry.video),
			...(cursor ? { cursor } : {}),
		};
	});
	return { success: true, data: { rails } };
}

interface MetaRow {
	rail: RailId;
	scope: string;
	mode: RailMeta['mode'];
	label: RailMeta['label'];
	items: number;
	signal_items: number;
	computed_at: number;
}

interface ItemRow {
	position: number;
	video_id: string;
	reason: ItemReason;
	score: number;
}

type BatchSettledResult = {
	ok: boolean;
	results?: unknown[];
	error?: unknown;
};

/**
 * Runs D1 statements in a single batch when supported.
 * Note: Cloudflare D1's db.batch() is atomic, so the per-statement allSettled partial-rails
 * branch only runs against non-batch D1 mocks or tests.
 */
async function runBatchSettled(db: HomeDb, statements: HomeStatement[]): Promise<BatchSettledResult[]> {
	if (db.batch) {
		try {
			const res = await db.batch(statements);
			return res.map((r) => ({ ok: true, results: r?.results }));
		} catch (error) {
			return statements.map(() => ({ ok: false, error }));
		}
	}
	const settled = await Promise.allSettled(statements.map((s) => s.all()));
	return settled.map((r) =>
		r.status === 'fulfilled'
			? { ok: true, results: r.value?.results }
			: { ok: false, error: r.reason },
	);
}

function isMissingTableError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return /no such table/i.test(msg);
}

interface WantedRail {
	key: HomeRailKey;
	rail: RailId;
	scope: string;
	category?: string;
	categoryLabel?: { en: string; ar: string };
}

interface BuildResult {
	snapshot: HomeSnapshot | null;
	d1Failed: boolean;
	r2Failed: boolean;
}

interface BuildResponseResult {
	body: HomeApiResponse | null;
	d1Failed: boolean;
	r2Failed: boolean;
}

/**
 * Reads home rails from D1 in at most 2 batch round-trips and loads each referenced video / channel once.
 */
async function readHomeRailsFromD1(
	env: HomeCacheEnv,
	options: {
		scopes: readonly string[];
		readLimit: number;
		readVideo?: (id: string) => Promise<VideoObject | null>;
		onR2Failure?: () => void;
		resolveChannels?: boolean;
	},
): Promise<BuildResult> {
	const db = env.SEARCH_DB as HomeDb | undefined;
	if (!db || !env.videos) return { snapshot: null, d1Failed: false, r2Failed: false };

	let order: HomeRailKey[] = [...DEFAULT_HOME_RAILS];
	let categories: CategoryRow[] = [];
	let metaRows: MetaRow[] = [];
	let partialD1Failure = false;

	const metaSql =
		"SELECT rail, scope, mode, label, items, signal_items, computed_at FROM discovery_rails WHERE (rail IN ('featured', 'trending:week', 'new', 'popular') AND scope IN ('', 'lang:ar', 'lang:en')) OR (rail = 'top' AND scope >= 'cat:' AND scope < 'cat;')";
	const [orderRes, catRes, metaRes] = await runBatchSettled(db, [
		db.prepare('SELECT rail, enabled FROM discovery_home_rails ORDER BY position, rail'),
		db.prepare('SELECT value, label_en, label_ar FROM video_categories WHERE retired = 0 ORDER BY position, value'),
		db.prepare(metaSql),
	]);
	if (!metaRes.ok) {
		if (isMissingTableError(metaRes.error)) return { snapshot: null, d1Failed: false, r2Failed: false };
		logger.warn('[Discovery] Home rails D1 read failed', { error: metaRes.error instanceof Error ? metaRes.error.message : String(metaRes.error) });
		return { snapshot: null, d1Failed: true, r2Failed: false };
	}
	metaRows = (metaRes.results ?? []) as MetaRow[];
	if (orderRes.ok) order = parseRailOrderRows((orderRes.results ?? []) as Array<{ rail: string; enabled: number }>);
	else if (!isMissingTableError(orderRes.error)) partialD1Failure = true;
	if (catRes.ok) categories = ((catRes.results ?? []) as CategoryRow[]).slice(0, MAX_CATEGORY_RAILS * 3);
	else if (!isMissingTableError(catRes.error)) partialD1Failure = true;

	const metaByKey = new Map<string, RailMeta>();
	for (const row of metaRows) {
		metaByKey.set(`${row.rail}\u0000${row.scope}`, {
			rail: row.rail,
			scope: row.scope,
			mode: row.mode,
			label: row.label,
			items: Number(row.items) || 0,
			signalItems: Number(row.signal_items) || 0,
			computedAt: new Date(Number(row.computed_at)).toISOString(),
		});
	}

	const wanted: WantedRail[] = [];
	for (const key of order) {
		if (key !== 'categories') {
			const rail = HOME_RAIL_ID[key];
			for (const reqScope of options.scopes) {
				let resolvedScope = reqScope;
				if (!metaByKey.has(`${rail}\u0000${resolvedScope}`) && reqScope.startsWith('lang:')) {
					resolvedScope = '';
				}
				if (metaByKey.has(`${rail}\u0000${resolvedScope}`)) {
					wanted.push({ key, rail, scope: resolvedScope });
				}
			}
		} else {
			for (const cat of categories) {
				const catScope = railScope({ category: cat.value });
				if (metaByKey.has(`top\u0000${catScope}`)) {
					wanted.push({
						key,
						rail: 'top',
						scope: catScope,
						category: cat.value,
						categoryLabel: { en: cat.label_en, ar: cat.label_ar },
					});
				}
			}
		}
	}

	if (wanted.length === 0) {
		return {
			snapshot: { v: 1, generatedAt: Date.now(), order, rails: [] },
			d1Failed: false,
			r2Failed: false,
		};
	}

	const uniquePairs: Array<{ rail: RailId; scope: string }> = [];
	const seenPair = new Set<string>();
	for (const w of wanted) {
		const k = `${w.rail}\u0000${w.scope}`;
		if (!seenPair.has(k)) {
			seenPair.add(k);
			uniquePairs.push({ rail: w.rail, scope: w.scope });
		}
	}

	const rowsByPair = new Map<string, ItemRow[]>();
	const successfulPairs: Array<{ rail: RailId; scope: string }> = [];
	const itemFetchLimit = options.readLimit + OVERFETCH_ITEMS;
	const itemResults = await runBatchSettled(
		db,
		uniquePairs.map((p) =>
			db
				.prepare(railItemsSql(isKidsScope(p.scope)))
				.bind(p.rail, p.scope, 0, itemFetchLimit),
		),
	);
	let itemFailures = 0;
	let firstItemError: unknown = null;
	uniquePairs.forEach((p, idx) => {
		const res = itemResults[idx];
		if (res?.ok) {
			rowsByPair.set(`${p.rail}\u0000${p.scope}`, (res.results ?? []) as ItemRow[]);
			successfulPairs.push(p);
		} else {
			itemFailures++;
			firstItemError ??= res?.error;
		}
	});
	if (itemFailures > 0) {
		partialD1Failure = true;
		if (successfulPairs.length === 0) {
			if (isMissingTableError(firstItemError)) return { snapshot: null, d1Failed: false, r2Failed: false };
			logger.warn('[Discovery] Home rail items D1 read failed', {
				error: firstItemError instanceof Error ? firstItemError.message : String(firstItemError),
			});
			return { snapshot: null, d1Failed: true, r2Failed: false };
		}
		logger.warn('[Discovery] Partial home rail items D1 read failed', {
			failedCount: itemFailures,
			succeededCount: successfulPairs.length,
			error: firstItemError instanceof Error ? firstItemError.message : String(firstItemError),
		});
	}

	const allVideoIds = new Set<string>();
	for (const rows of rowsByPair.values()) {
		for (const row of rows) allVideoIds.add(row.video_id);
	}

	let r2Failed = false;
	const repo = new R2Repository<VideoObject>(env.videos);
	const epoch = env.global_settings && !options.readVideo ? await readVisibilityEpochs(env.global_settings) : () => null;
	const visibilityEpochs = new Map<string, string>();
	const readVideo = options.readVideo ?? ((id: string) => repo.getObject(id, { logLevel: 'warn' }));
	const videoMap = new Map<string, VideoObject>();
	await mapVideoReads([...allVideoIds], async (id) => {
		try {
			const video = await readVideo(id);
			if (video?.id === id && isVideoPubliclyVisible(video)) {
				videoMap.set(id, video);
				const stamp = epoch(id);
				if (stamp !== null) visibilityEpochs.set(id, stamp);
			}
		} catch {
			r2Failed = true;
			options.onR2Failure?.();
		}
	});

	const keptChannelIds = new Set<string>();
	const railEntries = new Map<string, { meta: RailMeta; entries: Array<{ video: VideoObject; position: number; reason: ItemReason; score: number }>; nextCursor?: string }>();
	for (const p of successfulPairs) {
		const key = `${p.rail}\u0000${p.scope}`;
		const meta = metaByKey.get(key)!;
		const rows = rowsByPair.get(key) ?? [];
		const kept: Array<{ video: VideoObject; position: number; reason: ItemReason; score: number }> = [];
		let lastPosition = 0;
		let consumed = 0;
		for (let i = 0; i < rows.length && kept.length < options.readLimit; i++) {
			consumed = i + 1;
			lastPosition = Number(rows[i].position);
			const video = videoMap.get(rows[i].video_id);
			if (!video) continue;
			if (video.channelId) keptChannelIds.add(video.channelId);
			kept.push({ video, position: lastPosition, reason: rows[i].reason, score: Number(rows[i].score) || 0 });
		}
		const more = consumed < rows.length || lastPosition < meta.items;
		railEntries.set(key, {
			meta: { ...meta, scope: p.scope },
			entries: kept,
			nextCursor: more && kept.length > 0 ? encodeRailCursor(lastPosition) : undefined,
		});
	}

	const names = options.resolveChannels === false
		? new Map<string, { channelName?: string; channelNameLocalized?: Record<string, string> }>()
		: await channelNamesByIds(env.channels, [...keptChannelIds], () => {
			r2Failed = true;
			options.onR2Failure?.();
		});

	const snapshotRails: HomeSnapshotRail[] = [];
	const materializedByPair = new Map<string, { entries: HomeRailOut['entries']; meta: RailMeta; nextCursor?: string }>();
	for (const [key, data] of railEntries) {
		materializedByPair.set(key, {
			meta: data.meta,
			nextCursor: data.nextCursor,
			entries: data.entries.map((entry) => {
				const name = entry.video.channelId ? names.get(entry.video.channelId) : undefined;
				const named = name ? { ...entry.video, ...name } : entry.video;
				return {
					position: entry.position,
					reason: entry.reason,
					score: entry.score,
					video: options.resolveChannels === false ? (named as unknown as Record<string, unknown>) : feedItem(named as never),
				};
			}),
		});
	}

	for (const w of wanted) {
		const data = materializedByPair.get(`${w.rail}\u0000${w.scope}`);
		if (!data) continue;
		snapshotRails.push({
			key: w.key,
			rail: w.rail,
			scope: w.scope,
			...(w.category ? { category: w.category, categoryLabel: w.categoryLabel } : {}),
			meta: data.meta,
			entries: data.entries,
			...(data.nextCursor ? { nextCursor: data.nextCursor } : {}),
		});
	}

	return {
		snapshot: {
			v: 1,
			generatedAt: Date.now(),
			order,
			rails: snapshotRails,
			visibilityEpochs: Object.fromEntries(visibilityEpochs),
		},
		d1Failed: partialD1Failure,
		r2Failed,
	};
}

function hasPersistableRails(snapshot: HomeSnapshot): boolean {
	return snapshot.rails.length > 0 && snapshot.rails.some((r) => r.entries.length > 0);
}

/** Precomputes and writes the shared home rails snapshot into global_settings R2. */
export async function buildAndStoreHomeSnapshot(env: HomeCacheEnv, now = Date.now()): Promise<HomeSnapshot | null> {
	if (!env.global_settings || !env.SEARCH_DB || !env.videos) return null;
	const { snapshot, d1Failed } = await readHomeRailsFromD1(env, {
		scopes: ['', 'lang:en', 'lang:ar'],
		readLimit: SNAPSHOT_READ_LIMIT,
	});
	if (d1Failed || !snapshot) return null;
	snapshot.generatedAt = now;
	if (hasPersistableRails(snapshot)) {
		try {
			const written = await env.global_settings.put(HOME_SNAPSHOT_KEY, JSON.stringify(snapshot), {
				httpMetadata: { contentType: 'application/json' },
			});
			snapshotMemByBucket.set(env.global_settings, { snapshot, readAt: now, etag: written?.etag });
		} catch (error) {
			logger.warn('[Discovery] Failed to write home snapshot', { error: error instanceof Error ? error.message : String(error) });
		}
	}
	return snapshot;
}

async function readSharedSnapshot(bucket: R2Bucket, now = Date.now()): Promise<HomeSnapshot | null> {
	const mem = snapshotMemByBucket.get(bucket);
	if (mem && now - mem.readAt < HOME_MEMORY_TTL_MS) return mem.snapshot;
	try {
		const obj = await bucket.get(HOME_SNAPSHOT_KEY);
		if (!obj) {
			const latest = snapshotMemByBucket.get(bucket);
			return latest && latest !== mem ? latest.snapshot : null;
		}
		const parsed = JSON.parse(await obj.text()) as HomeSnapshot;
		if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.rails) || !Array.isArray(parsed.order)) return null;
		const latest = snapshotMemByBucket.get(bucket);
		if (latest && latest !== mem && latest.snapshot.generatedAt > parsed.generatedAt) return latest.snapshot;
		snapshotMemByBucket.set(bucket, { snapshot: parsed, readAt: Date.now(), etag: obj.etag });
		return parsed;
	} catch (error) {
		logger.warn('[Discovery] Failed to read home snapshot from R2', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Fewer than this are read again by each location until the next build: a withdrawal touches one or two, a release all. */
const MIN_RESTAMP = 4;

/**
 * Writes the marks under which this request found the snapshot's videos public into the stored snapshot, so the next
 * requests read none of them. Each mark was read before its video, as in a build. Without this, a release (new marks
 * for everything) made each location read every video again each minute until the next build, up to half an hour.
 * Only over the very snapshot that was read: a newer one is left alone. What it lists and its age stay as they are.
 */
async function restampSnapshot(bucket: R2Bucket, snapshot: HomeSnapshot, confirmed: Map<string, string>): Promise<void> {
	const held = snapshotMemByBucket.get(bucket);
	if (confirmed.size < MIN_RESTAMP || held?.snapshot !== snapshot || !held.etag) return;
	const stamped: HomeSnapshot = { ...snapshot, visibilityEpochs: { ...snapshot.visibilityEpochs, ...Object.fromEntries(confirmed) } };
	try {
		const written = await bucket.put(HOME_SNAPSHOT_KEY, JSON.stringify(stamped), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: { etagMatches: held.etag },
		});
		if (snapshotMemByBucket.get(bucket) !== held) return;
		if (written) snapshotMemByBucket.set(bucket, { snapshot: stamped, readAt: held.readAt, etag: written.etag });
		// Another build or stamp was first: the next request reads that one
		else snapshotMemByBucket.delete(bucket);
	} catch (error) {
		logger.warn('[Discovery] Could not stamp the home snapshot', { error: error instanceof Error ? error.message : String(error) });
	}
}

async function trySnapshotBuild(env: HomeCacheEnv, requestUrl: string, waitUntil: WaitUntil): Promise<BuildResult | null> {
	const release = claimHomeBuild(requestUrl);
	if (!release) return null;
	let writingInBackground = false;
	try {
		const built = await readHomeRailsFromD1(env, {
			scopes: ['', 'lang:en', 'lang:ar'],
			readLimit: SNAPSHOT_READ_LIMIT,
		});
		if (built.d1Failed) {
			tripD1Backoff(requestUrl, waitUntil);
			return built;
		}
		// A build with nothing to persist (all video reads failing, everything hidden) also backs off,
		// so requests never rebuild from D1 one after another
		if (!built.snapshot || !hasPersistableRails(built.snapshot)) tripD1Backoff(requestUrl, waitUntil);
		if (built.snapshot && hasPersistableRails(built.snapshot) && env.global_settings) {
			const putPromise = env.global_settings
				.put(HOME_SNAPSHOT_KEY, JSON.stringify(built.snapshot), {
					httpMetadata: { contentType: 'application/json' },
				})
				.then((written) => {
					if (env.global_settings) snapshotMemByBucket.set(env.global_settings, { snapshot: built.snapshot!, readAt: Date.now(), etag: written?.etag });
				})
				.catch((error) => {
					logger.warn('[Discovery] Failed to write home snapshot', { error: error instanceof Error ? error.message : String(error) });
				});
			if (waitUntil) {
				waitUntil(putPromise.finally(release));
				writingInBackground = true;
			} else await putPromise;
		}
		return built;
	} finally {
		if (!writingInBackground) release();
	}
}

/** The visibility epoch of each video now; null for all when the markers cannot be read. */
export async function readVisibilityEpochs(settings: R2Bucket): Promise<(id: string) => string | null> {
	try {
		return await discoveryVisibilityEpochs(settings);
	} catch (error) {
		logger.warn('[Discovery] Visibility markers unavailable', { error: String(error) });
		return () => null;
	}
}

function createCachedVideoReader(requestUrl: string | null, bucket: R2Bucket, waitUntil: WaitUntil, onR2Failure: () => void) {
	const repo = new R2Repository<VideoObject>(bucket);
	return async (id: string, epoch: string | null = null): Promise<VideoObject | null> => {
		const key = requestUrl && edgeCacheUrl(requestUrl, `discovery-home-video/v3/${encodeURIComponent(id)}`);
		const hit = key && await readEdgeCache<{ video: VideoObject | null; epoch?: string | null; etag?: string }>(key);
		if (hit?.video === null) return null;
		try {
			if (hit?.video?.id === id) {
				if (epoch !== null && hit.epoch === epoch) return hit.video;
				if (hit.etag && (await bucket.head(id).catch(() => null))?.etag === hit.etag) return hit.video;
			}
			let etag: string | undefined;
			const video = await repo.getObject(id, { logLevel: 'warn', onRead: (obj) => { etag = obj.etag; } });
			const visible = video?.id === id && isVideoPubliclyVisible(video);
			if (key) writeEdgeCache(key, visible ? { video: feedItem(video as never), etag, epoch } : { video: null }, VIDEO_TTL, waitUntil);
			return visible ? video : null;
		} catch {
			onR2Failure();
			return null;
		}
	};
}

/** search_videos contains projectVideo's full public-listing decision. Ownership can already
 * reflect a withdrawal while search catches up. Unknown, out-of-sync and repair rows use R2.
 * A single JSON bind also covers more candidates than D1's 100 bind variables per statement.
 */
async function indexedVisibility(db: HomeDb, ids: string[], requestUrl: string | null, waitUntil: WaitUntil) {
	const known = new Map<string, boolean>();
	// Found suitable for young children (kids-check.ts): the only videos a kids category's row shows
	const kids = new Set<string>();
	try {
		const statement = db.prepare(`
			SELECT v.id, CASE
				WHEN v.visible = 0 OR o.is_public = 0 OR o.is_hidden = 1 OR o.is_deleted = 1
					OR o.upload_status NOT IN ('ready', '') OR o.schedule_status IN ('scheduled', 'publishing')
					OR o.studio_status IN ('drafts', 'scheduled', 'in_review', 'not_approved') THEN 0
				WHEN v.visible = 1 AND o.is_public = 1 AND o.is_hidden = 0 AND o.is_deleted = 0
					AND o.studio_status = 'published' AND o.source_version = v.source_version
					AND v.source_version > 0 AND r.id IS NULL THEN 1
			END AS visible, v.kids AS kids
			FROM search_videos v
			LEFT JOIN content_ownership o ON o.kind = 'video' AND o.id = v.id
			LEFT JOIN index_repairs r ON r.entity = 'video' AND r.id = v.id
			WHERE v.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids));
		const [result] = await runBatchSettled(db, [statement]);
		if (!result?.ok || !Array.isArray(result.results)) throw result?.error ?? new Error('Missing visibility results');
		for (const { id, visible, kids: state } of result.results as { id: string; visible: number | null; kids?: number }[]) {
			if (state === 2) kids.add(id);
			if (visible === 0 || visible === 1) known.set(id, visible === 1);
		}
	} catch (error) {
		logger.warn('[Discovery] Snapshot visibility lookup failed', { error: String(error) });
		tripD1Backoff(requestUrl ?? undefined, waitUntil);
	}
	return { known, kids };
}

export async function revalidateSnapshotForRequest(
	env: HomeCacheEnv,
	snapshot: HomeSnapshot,
	language: 'ar' | 'en' | undefined,
	limit: number,
	requestUrl: string | null,
	waitUntil: WaitUntil,
	/** The visibility marks as read in this request, when the caller asked for them beside the snapshot */
	marks?: Promise<(id: string) => string | null>,
	/** Filled with the mark of each video whose record was read, or checked by its etag, and is public, when the snapshot has another */
	confirmed?: Map<string, string>,
): Promise<{ body: HomeApiResponse; r2Failed: boolean }> {
	// No canonical visibility check is possible without the videos bucket.
	if (!env.videos) {
		return { body: { success: true, data: { rails: [] } }, r2Failed: true };
	}
	const preferredScope = railScope({ language });
	const byKeyAndScope = new Map<string, HomeSnapshotRail>();
	const categoryRails: HomeSnapshotRail[] = [];
	for (const r of snapshot.rails) {
		byKeyAndScope.set(`${r.key}\u0000${r.scope}`, r);
		if (r.key === 'categories') categoryRails.push(r);
	}
	const primaryRails: HomeSnapshotRail[] = [];
	for (const key of snapshot.order) {
		if (key !== 'categories') {
			const hit = byKeyAndScope.get(`${key}\u0000${preferredScope}`) ?? (preferredScope ? byKeyAndScope.get(`${key}\u0000`) : undefined);
			if (hit) primaryRails.push(hit);
		}
	}
	let r2Failed = false;
	const idsOf = (entries: HomeRailOut['entries']) => entries
		.map((entry) => entry.video.id)
		.filter((id): id is string => typeof id === 'string' && !!id);
	const ids = [...new Set([...primaryRails, ...categoryRails].flatMap((rail) => idsOf(rail.entries)))];

	const readVideo = createCachedVideoReader(requestUrl, env.videos, waitUntil, () => {
		r2Failed = true;
	});
	const db = env.SEARCH_DB as HomeDb | undefined;
	const [epoch, indexed] = await Promise.all([
		marks ?? (env.global_settings ? readVisibilityEpochs(env.global_settings) : () => null),
		db && ids.length && !(requestUrl && await checkD1Backoff(requestUrl))
			? indexedVisibility(db, ids, requestUrl, waitUntil)
			: { known: new Map<string, boolean>(), kids: new Set<string>() },
	]);
	const resolved = new Map<string, boolean>();
	const validateEntries = async (entries: HomeRailOut['entries']) => {
		const missing = [...new Set(idsOf(entries))].filter((id) => !resolved.has(id));
		await mapVideoReads(missing, async (id) => {
			const visible = indexed.known.get(id);
			const stamp = epoch(id);
			if (visible === false) {
				resolved.set(id, false);
			} else if (visible === true && stamp !== null && snapshot.visibilityEpochs?.[id] === stamp) {
				resolved.set(id, true);
			} else {
				const isPublic = isVideoPubliclyVisible(await readVideo(id, stamp));
				resolved.set(id, isPublic);
				// Videos are also read while the index can't answer or is behind: nothing to write then
				if (isPublic && stamp !== null && snapshot.visibilityEpochs?.[id] !== stamp) confirmed?.set(id, stamp);
			}
		});
	};
	const checkedCounts = new Map<HomeSnapshotRail, number>();
	const validateRails = async (rails: HomeSnapshotRail[]) => {
		const window = limit + HOME_OVERFETCH;
		await validateEntries(rails.flatMap((rail) => rail.entries.slice(0, window)));
		// Exactly limit visible head entries still need the tail to produce the correct continuation cursor.
		const tails = rails.filter((rail) => rail.entries.length > window &&
			idsOf(rail.entries.slice(0, window)).filter((id) => resolved.get(id)).length <= limit);
		await validateEntries(tails.flatMap((rail) => rail.entries.slice(window)));
		for (const rail of rails) checkedCounts.set(rail, tails.includes(rail) ? rail.entries.length : Math.min(window, rail.entries.length));
	};

	await validateRails([...primaryRails, ...categoryRails.slice(0, MAX_CATEGORY_RAILS)]);

	const filteredSnapshot = (): HomeSnapshot => ({
		...snapshot,
		rails: snapshot.rails.flatMap((r) => {
			const checkedCount = checkedCounts.get(r);
			if (checkedCount === undefined) return [];
			const checkedSlice = r.entries.slice(0, checkedCount);
			// Without the index a kids row stays empty: "not known" is never "suitable"
			const kidsOnly = isKidsCategory(r.category);
			const kept = checkedSlice.filter((e) => typeof e.video.id === 'string' && resolved.get(e.video.id) === true && (!kidsOnly || indexed.kids.has(e.video.id)));
			const hasUncheckedTail = checkedCount < r.entries.length;
			const lastCheckedPos = checkedSlice.at(-1)?.position;
			// Preserve continuation into the unchecked tail (e.g. a pin at position 21) instead of jumping to the snapshot's end cursor
			const nextCursor = hasUncheckedTail && lastCheckedPos !== undefined ? encodeRailCursor(lastCheckedPos) : r.nextCursor;
			return [{ ...r, entries: kept, nextCursor }];
		}),
	});

	let body = materializeHomeResponse(filteredSnapshot(), language, limit);
	if (categoryRails.length > MAX_CATEGORY_RAILS) {
		const displayedCats = body.data.rails.filter((r) => r.key === 'categories').length;
		if (displayedCats < MAX_CATEGORY_RAILS) {
			for (const extraCat of categoryRails.slice(MAX_CATEGORY_RAILS)) {
				await validateRails([extraCat]);
				body = materializeHomeResponse(filteredSnapshot(), language, limit);
				if (body.data.rails.filter((r) => r.key === 'categories').length >= MAX_CATEGORY_RAILS) break;
			}
		}
	}
	return { body, r2Failed };
}

async function resolveChannelNamesOnBody(
	env: HomeCacheEnv,
	preBody: HomeApiResponse,
	onR2Failure: () => void,
): Promise<HomeApiResponse> {
	const names = await channelNamesByIds(
		env.channels,
		preBody.data.rails.flatMap((rail) => rail.data.map((v) => v.channelId as string | undefined)),
		onR2Failure,
	);
	return {
		success: true,
		data: {
			rails: preBody.data.rails.map((rail) => ({
				...rail,
				data: rail.data.map((video) => {
					const cid = typeof video.channelId === 'string' ? video.channelId : undefined;
					const name = cid ? names.get(cid) : undefined;
					return feedItem((name ? { ...video, ...name } : video) as never);
				}),
			})),
		},
	};
}

/** Revalidates a cached stale edge body before serving. */
async function revalidateStaleBody(
	env: HomeCacheEnv,
	stale: HomeApiResponse,
	requestUrl: string,
	waitUntil: WaitUntil,
): Promise<{ body: HomeApiResponse; clean: boolean; r2Failed: boolean }> {
	if (!env.videos) return { body: { success: true, data: { rails: [] } }, clean: false, r2Failed: true };
	let r2Failed = false;
	let dropped = false;
	const readVideo = createCachedVideoReader(requestUrl, env.videos, waitUntil, () => {
		r2Failed = true;
	});
	// Only the index knows what is suitable for kids, and it is what failed: leave those rows out
	const staleRails = stale.data.rails.filter((rail) => !isKidsCategory(rail.category));
	if (staleRails.length < stale.data.rails.length) dropped = true;
	const uniqueIds = [
		...new Set(
			staleRails
				.flatMap((r) => r.data.map((v) => (typeof v.id === 'string' ? v.id : null)))
				.filter((id): id is string => !!id),
		),
	];
	const visible = new Map<string, boolean>();
	await mapVideoReads(uniqueIds, async (id) => {
		const ok = isVideoPubliclyVisible(await readVideo(id));
		visible.set(id, ok);
		if (!ok) dropped = true;
	});
	const rails = staleRails
		.map((rail) => {
			const data = rail.data.filter((v) => typeof v.id === 'string' && visible.get(v.id) === true);
			if (data.length < rail.data.length) dropped = true;
			return { ...rail, data };
		})
		.filter((rail) => rail.data.length >= MIN_HOME_ITEMS);
	if (rails.length < staleRails.length) dropped = true;
	return {
		body: { success: true, data: { rails } },
		clean: !dropped && !r2Failed,
		r2Failed,
	};
}

async function respondD1Failure(
	env: HomeCacheEnv,
	requestUrl: string,
	cacheUrl: string,
	staleUrl: string,
	partialBody: HomeApiResponse | null,
	waitUntil: WaitUntil,
	r2Failed: boolean,
	now: number,
	cacheStale = true,
): Promise<{ body: HomeApiResponse; cacheControl: string; d1Failed: boolean; r2Failed: boolean }> {
	if (partialBody && partialBody.data.rails.length > 0) {
		return { body: partialBody, cacheControl: 'no-store', d1Failed: true, r2Failed };
	}
	const stale = await readEdgeCache<HomeApiResponse>(staleUrl);
	if (stale && stale.data.rails.length > 0) {
		const revalidated = await revalidateStaleBody(env, stale, requestUrl, waitUntil);
		if (revalidated.body.data.rails.length > 0) {
			if (revalidated.clean && cacheStale) {
				writeHomeEdgeCache(cacheUrl, revalidated.body, D1_FAILURE_BACKOFF_SECONDS, waitUntil, now);
			}
			return {
				body: revalidated.body,
				cacheControl: revalidated.clean && cacheStale ? `public, max-age=${D1_FAILURE_BACKOFF_SECONDS}` : 'no-store',
				d1Failed: true,
				r2Failed: r2Failed || revalidated.r2Failed,
			};
		}
		return { body: { success: true, data: { rails: [] } }, cacheControl: 'no-store', d1Failed: true, r2Failed: r2Failed || revalidated.r2Failed };
	}
	return { body: { success: true, data: { rails: [] } }, cacheControl: 'no-store', d1Failed: true, r2Failed };
}

function writeHomeEdgeCache(url: string, value: HomeApiResponse, ttlSeconds: number, waitUntil: WaitUntil, now: number): void {
	const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
	if (!cache) return;
	const write = cache
		.put(
			tenantCacheKey(url),
			new Response(JSON.stringify(value), {
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': `public, max-age=${ttlSeconds}`,
					'X-Cached-At': String(now),
				},
			}),
		)
		.catch((error) => {
			logger.warn('[EdgeCache] Write failed', { url, error: error instanceof Error ? error.message : String(error) });
		});
	waitUntil?.(write);
}

async function readHomeEdgeCache(url: string, now = Date.now()): Promise<{ body: HomeApiResponse; cacheControl: string } | null> {
	try {
		const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
		const hit = await cache?.match(tenantCacheKey(url));
		if (!hit) return null;
		const storedControl = hit.headers.get('Cache-Control') || `public, max-age=${HOME_TTL}`;
		const match = /max-age=(\d+)/i.exec(storedControl);
		const origTtl = match ? Number(match[1]) : HOME_TTL;
		const cachedAt = Number(hit.headers.get('X-Cached-At'));
		// An entry without X-Cached-At (written before it existed) has an unknown age: treat it as a miss
		if (!(Number.isFinite(cachedAt) && cachedAt > 0)) return null;
		const elapsedSeconds = Math.max(0, Math.floor((now - cachedAt) / 1000));
		const remaining = origTtl - elapsedSeconds;
		if (remaining <= 0) return null;
		const cacheControl = match ? storedControl.replace(/max-age=\d+/i, `max-age=${remaining}`) : `public, max-age=${remaining}`;
		return { body: await hit.json<HomeApiResponse>(), cacheControl };
	} catch {
		return null;
	}
}

export async function serveDiscoveryHome(
	env: HomeCacheEnv,
	options: {
		requestUrl: string;
		language: 'ar' | 'en' | undefined;
		limit: number;
		waitUntil: WaitUntil;
		/** false: viewers don't see categories now; the stored snapshot keeps them for when they do */
		categories?: boolean;
	},
): Promise<{ body: HomeApiResponse; cacheControl: string; d1Failed: boolean; r2Failed: boolean }> {
	const { requestUrl, language, limit, waitUntil } = options;
	const categories = options.categories !== false;
	const forViewers = (snapshot: HomeSnapshot) => snapshotForViewers(snapshot, categories);
	// Kept apart by the switch: a change never serves the other state's copy, the stale one included
	const view = `${language ?? ''}/${limit}${categories ? '' : '/no-categories'}`;
	const cacheUrl = edgeCacheUrl(requestUrl, `discovery-home/${view}`);
	const staleUrl = edgeCacheUrl(requestUrl, `discovery-home-stale/${view}`);
	const now = Date.now();

	// L1: Per-colo Edge Cache (returns remaining TTL via X-Cached-At)
	const cached = await readHomeEdgeCache(cacheUrl, now);
	if (cached) {
		return { body: cached.body, cacheControl: cached.cacheControl, d1Failed: false, r2Failed: false };
	}

	const emptyBody: HomeApiResponse = { success: true, data: { rails: [] } };
	const scope = railScope({ language });

	// L2: Shared R2 precomputed snapshot (used in production/stage/qa when global_settings is bound)
	if (env.global_settings) {
		// Read beside the snapshot: every snapshot that is served is checked against the marks of this request
		const marks = readVisibilityEpochs(env.global_settings);
		const snapshot = await readSharedSnapshot(env.global_settings, now);
		if (snapshot) {
			const age = now - snapshot.generatedAt;
			if (age < HOME_SNAPSHOT_MAX_AGE_MS) {
				const confirmed = new Map<string, string>();
				const { body, r2Failed } = await revalidateSnapshotForRequest(env, forViewers(snapshot), language, limit, requestUrl, waitUntil, marks, confirmed);
				const isStale = age >= HOME_SNAPSHOT_TTL_MS;
				// A stale one is built again below, marks included
				if (!isStale) {
					const stamping = restampSnapshot(env.global_settings, snapshot, confirmed);
					if (waitUntil) waitUntil(stamping);
					else await stamping;
				}
				if (isStale && !(await checkD1Backoff(requestUrl, now))) {
					const refresh = trySnapshotBuild(env, requestUrl, waitUntil).catch((error) => {
						logger.warn('[Discovery] Background snapshot refresh failed', { error: error instanceof Error ? error.message : String(error) });
					});
					if (waitUntil) waitUntil(refresh);
					else await refresh;
				}
				if (body.data.rails.length > 0 && !r2Failed) {
					writeHomeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil, now);
					writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
				}
				return {
					body,
					cacheControl: r2Failed || body.data.rails.length === 0 ? 'no-store' : `public, max-age=${HOME_TTL}`,
					d1Failed: false,
					r2Failed,
				};
			}

			// Snapshot exceeded HOME_SNAPSHOT_MAX_AGE_MS: attempt a D1 rebuild if backoff is inactive,
			// otherwise (or if D1 rebuild fails) serve the snapshot revalidated through R2 with no-store.
			if (!(await checkD1Backoff(requestUrl, now))) {
				const built = await trySnapshotBuild(env, requestUrl, waitUntil);
				if (built && !built.d1Failed && built.snapshot) {
					const body = materializeHomeResponse(forViewers(built.snapshot), language, limit);
					if (body.data.rails.length > 0 && !built.r2Failed) {
						writeHomeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil, now);
						writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
					}
					return {
						body,
						cacheControl: built.r2Failed || body.data.rails.length === 0 ? 'no-store' : `public, max-age=${HOME_TTL}`,
						d1Failed: false,
						r2Failed: built.r2Failed,
					};
				}
				const { body, r2Failed } = await revalidateSnapshotForRequest(env, forViewers(snapshot), language, limit, requestUrl, waitUntil, marks);
				return {
					body,
					cacheControl: 'no-store',
					d1Failed: built?.d1Failed ?? false,
					r2Failed: (built?.r2Failed ?? false) || r2Failed,
				};
			}

			const { body, r2Failed } = await revalidateSnapshotForRequest(env, forViewers(snapshot), language, limit, requestUrl, waitUntil, marks);
			return { body, cacheControl: 'no-store', d1Failed: true, r2Failed };
		}
	}

	// Only when no snapshot exists (or is unreadable): if D1 recently failed, never hammer D1 again
	if (await checkD1Backoff(requestUrl, now)) {
		return respondD1Failure(env, requestUrl, cacheUrl, staleUrl, null, waitUntil, false, now);
	}

	// L3: Cold build from D1 (one admitted per origin in this isolate)
	if (env.global_settings) {
		const built = await trySnapshotBuild(env, requestUrl, waitUntil);
		if (!built) return respondD1Failure(env, requestUrl, cacheUrl, staleUrl, null, waitUntil, false, now, false);
		if (built.d1Failed) {
			const partialBody = built.snapshot ? materializeHomeResponse(forViewers(built.snapshot), language, limit) : null;
			return respondD1Failure(env, requestUrl, cacheUrl, staleUrl, partialBody, waitUntil, built.r2Failed, now);
		}
		if (!built.snapshot) {
			logger.debug('[Discovery] Home has no rails yet (no ranking run)');
			return { body: emptyBody, cacheControl: 'no-store', d1Failed: false, r2Failed: built.r2Failed };
		}
		const body = materializeHomeResponse(forViewers(built.snapshot), language, limit);
		if (body.data.rails.length > 0 && !built.r2Failed) {
			writeHomeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil, now);
			writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
		}
		if (!body.data.rails.length) logger.debug('[Discovery] Home has no rails yet (no ranking run)');
		return {
			body,
			cacheControl: built.r2Failed || body.data.rails.length === 0 ? 'no-store' : `public, max-age=${HOME_TTL}`,
			d1Failed: false,
			r2Failed: built.r2Failed,
		};
	}

	// Local fallback uses the same D1 admission guard as snapshot builds.
	const release = claimHomeBuild(requestUrl);
	if (!release) return respondD1Failure(env, requestUrl, cacheUrl, staleUrl, null, waitUntil, false, now, false);
	const res = await (async (): Promise<BuildResponseResult> => {
		try {
			if (!env.videos) return { body: emptyBody, d1Failed: false, r2Failed: false };
			let r2Failed = false;
			const readVideo = createCachedVideoReader(requestUrl, env.videos, waitUntil, () => {
				r2Failed = true;
			});
			const built = await readHomeRailsFromD1(env, {
				scopes: [scope],
				readLimit: limit + HOME_OVERFETCH,
				readVideo,
				resolveChannels: false,
				onR2Failure: () => {
					r2Failed = true;
				},
			});
			if (built.d1Failed) {
				tripD1Backoff(requestUrl, waitUntil);
				if (built.snapshot && built.snapshot.rails.length > 0) {
					const partialPre = materializeHomeResponse(forViewers(built.snapshot), language, limit);
					const partialBody =
						partialPre.data.rails.length > 0
							? await resolveChannelNamesOnBody(env, partialPre, () => {
									r2Failed = true;
								})
							: null;
					return { body: partialBody, d1Failed: true, r2Failed: built.r2Failed || r2Failed };
				}
				return { body: null, d1Failed: true, r2Failed: built.r2Failed || r2Failed };
			}
			if (!built.snapshot) return { body: emptyBody, d1Failed: false, r2Failed: built.r2Failed || r2Failed };
			const preBody = materializeHomeResponse(forViewers(built.snapshot), language, limit);
			const body = await resolveChannelNamesOnBody(env, preBody, () => {
				r2Failed = true;
			});
			return { body, d1Failed: false, r2Failed: built.r2Failed || r2Failed };
		} finally {
			release();
		}
	})();

	if (res.d1Failed) {
		return respondD1Failure(env, requestUrl, cacheUrl, staleUrl, res.body, waitUntil, res.r2Failed, now);
	}
	const body = res.body ?? emptyBody;
	if (body.data.rails.length > 0 && !res.r2Failed) {
		writeHomeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil, now);
		writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
	}
	if (!body.data.rails.length) logger.debug('[Discovery] Home has no rails yet (no ranking run)');
	return {
		body,
		cacheControl: res.r2Failed || body.data.rails.length === 0 ? 'no-store' : `public, max-age=${HOME_TTL}`,
		d1Failed: false,
		r2Failed: res.r2Failed,
	};
}
