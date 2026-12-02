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
 *   L1: Cache API (per-colo, 90s TTL) for the final response per (language, limit).
 *   L2: Shared precomputed snapshot in global_settings R2 ('discovery/home/v1/snapshot.json'),
 *       written by the hourly discovery.rank job and lazily refreshed (stale-while-revalidate,
 *       coalesced per isolate) when older than HOME_SNAPSHOT_TTL_MS, with a 60s isolate memory
 *       cache in front of R2.
 *   L3: Batched D1 read (2 batch calls instead of ~34 queries) when no fresh snapshot exists.
 *       If D1 fails, a 60s D1 backoff marker (isolate + Cache API) and stale-if-error fallback
 *       prevent D1 failures from repeating per request.
 */
import type { VideoObject } from '@al-ummah/shared-types';
import { channelNamesByIds } from '../channelNames';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../edge-cache';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { isVideoPubliclyVisible } from '../visibility';
import type { RailId } from './job';
import type { ItemReason } from './rank';
import { feedItem } from './sectionResponse';
import { encodeRailCursor, railLabelFields, railScope, type RailMeta } from './serve';

export const HOME_RAIL_KEYS = ['featured', 'trending', 'new', 'popular', 'categories'] as const;
export type HomeRailKey = (typeof HOME_RAIL_KEYS)[number];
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

export const VIDEO_TTL = 30;
export const HOME_TTL = 120 - VIDEO_TTL;
export const HOME_SNAPSHOT_KEY = 'discovery/home/v1/snapshot.json';
export const HOME_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
export const HOME_MEMORY_TTL_MS = 60 * 1000;
export const D1_FAILURE_BACKOFF_MS = 60 * 1000;
export const D1_FAILURE_BACKOFF_SECONDS = Math.ceil(D1_FAILURE_BACKOFF_MS / 1000);
export const HOME_STALE_TTL_SECONDS = 24 * 60 * 60;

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

let snapshotMemByBucket = new WeakMap<object, { snapshot: HomeSnapshot; readAt: number }>();
const inFlightSnapshotReads = new Map<string, Promise<HomeSnapshot | null>>();
const inFlightSnapshotBuilds = new Map<string, Promise<BuildResult>>();
const inFlightRequestBuilds = new Map<string, Promise<BuildResponseResult>>();
const d1BackoffByOrigin = new Map<string, number>();

export function resetHomeCacheForTests(): void {
	snapshotMemByBucket = new WeakMap<object, { snapshot: HomeSnapshot; readAt: number }>();
	inFlightSnapshotReads.clear();
	inFlightSnapshotBuilds.clear();
	inFlightRequestBuilds.clear();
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

/** Pure: drop repeats (videos and headings) and thin rails, in order. */
export function dedupeHome<T extends { key: HomeRailKey; category?: string; page: { meta: RailMeta; entries: Array<{ video: { id?: unknown } }> } }>(
	rails: T[],
	limit: number,
): Array<T & { videos: T['page']['entries'] }> {
	const seenVideos = new Set<string>();
	const seenLabels = new Set<string>();
	const out: Array<T & { videos: T['page']['entries'] }> = [];
	for (const r of rails) {
		// Category rails share the 'top' label: their heading is the category name
		const heading = r.key === 'categories' ? `cat:${r.category}` : r.page.meta.label;
		if (seenLabels.has(heading)) continue;
		const videos = r.page.entries.filter((e) => typeof e.video.id === 'string' && !seenVideos.has(e.video.id)).slice(0, limit);
		if (videos.length < MIN_HOME_ITEMS) continue;
		seenLabels.add(heading);
		for (const v of videos) seenVideos.add(v.video.id as string);
		out.push({ ...r, videos });
	}
	return out;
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
	const rails = displayed.map((r) => ({
		key: r.key,
		rail: r.rail,
		...(r.category ? { category: r.category, categoryLabel: r.categoryLabel } : {}),
		info: railLabelFields(r.page.meta),
		data: r.videos.map((entry) => entry.video),
		...(r.nextCursor ? { cursor: r.nextCursor } : {}),
	}));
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

async function runBatch(db: HomeDb, statements: HomeStatement[]): Promise<Array<{ results?: unknown[] }>> {
	if (db.batch) return db.batch(statements);
	const out: Array<{ results?: unknown[] }> = [];
	for (const s of statements) out.push(await s.all());
	return out;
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

	try {
		const [orderRes, catRes, metaRes] = await runBatch(db, [
			db.prepare('SELECT rail, enabled FROM discovery_home_rails ORDER BY position, rail'),
			db.prepare('SELECT value, label_en, label_ar FROM video_categories WHERE retired = 0 ORDER BY position, value'),
			db.prepare("SELECT rail, scope, mode, label, items, signal_items, computed_at FROM discovery_rails WHERE scope IN ('', 'lang:ar', 'lang:en') OR scope LIKE 'cat:%'"),
		]);
		order = parseRailOrderRows((orderRes?.results ?? []) as Array<{ rail: string; enabled: number }>);
		categories = ((catRes?.results ?? []) as CategoryRow[]).slice(0, MAX_CATEGORY_RAILS * 3);
		metaRows = (metaRes?.results ?? []) as MetaRow[];
	} catch (error) {
		if (isMissingTableError(error)) return { snapshot: null, d1Failed: false, r2Failed: false };
		logger.warn('[Discovery] Home rails D1 read failed', { error: error instanceof Error ? error.message : String(error) });
		return { snapshot: null, d1Failed: true, r2Failed: false };
	}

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
	const itemFetchLimit = options.readLimit + OVERFETCH_ITEMS;
	try {
		const itemResults = await runBatch(
			db,
			uniquePairs.map((p) =>
				db
					.prepare('SELECT position, video_id, reason, score FROM discovery_rail_items WHERE rail = ? AND scope = ? AND position > 0 ORDER BY position LIMIT ?')
					.bind(p.rail, p.scope, itemFetchLimit),
			),
		);
		uniquePairs.forEach((p, idx) => {
			rowsByPair.set(`${p.rail}\u0000${p.scope}`, (itemResults[idx]?.results ?? []) as ItemRow[]);
		});
	} catch (error) {
		if (isMissingTableError(error)) return { snapshot: null, d1Failed: false, r2Failed: false };
		logger.warn('[Discovery] Home rail items D1 read failed', { error: error instanceof Error ? error.message : String(error) });
		return { snapshot: null, d1Failed: true, r2Failed: false };
	}

	const allVideoIds = new Set<string>();
	for (const rows of rowsByPair.values()) {
		for (const row of rows) allVideoIds.add(row.video_id);
	}

	let r2Failed = false;
	const repo = new R2Repository<VideoObject>(env.videos);
	const defaultReadVideo = async (id: string): Promise<VideoObject | null> => {
		try {
			return await repo.getObject(id, { logLevel: 'warn' });
		} catch {
			r2Failed = true;
			options.onR2Failure?.();
			return null;
		}
	};
	const readVideo = options.readVideo ?? defaultReadVideo;
	const videoMap = new Map<string, VideoObject | null>();
	const pendingReads = new Map<string, Promise<VideoObject | null>>();
	const loadOnce = (id: string) => {
		let p = pendingReads.get(id);
		if (!p) {
			p = readVideo(id).catch(() => {
				r2Failed = true;
				options.onR2Failure?.();
				return null;
			});
			pendingReads.set(id, p);
		}
		return p;
	};
	await Promise.all(
		[...allVideoIds].map(async (id) => {
			videoMap.set(id, await loadOnce(id));
		}),
	);

	const keptChannelIds = new Set<string>();
	const railEntries = new Map<string, { meta: RailMeta; entries: Array<{ video: VideoObject; position: number; reason: ItemReason; score: number }>; nextCursor?: string }>();
	for (const p of uniquePairs) {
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
			if (!isVideoPubliclyVisible(video)) continue;
			const v = video as VideoObject;
			if (v.channelId) keptChannelIds.add(v.channelId);
			kept.push({ video: v, position: lastPosition, reason: rows[i].reason, score: Number(rows[i].score) || 0 });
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
		},
		d1Failed: false,
		r2Failed,
	};
}

/** Precomputes and writes the shared home rails snapshot into global_settings R2. */
export async function buildAndStoreHomeSnapshot(env: HomeCacheEnv, now = Date.now()): Promise<HomeSnapshot | null> {
	if (!env.global_settings || !env.SEARCH_DB || !env.videos) return null;
	const { snapshot, d1Failed, r2Failed } = await readHomeRailsFromD1(env, {
		scopes: ['', 'lang:en', 'lang:ar'],
		readLimit: SNAPSHOT_READ_LIMIT,
	});
	if (d1Failed || !snapshot) return null;
	snapshot.generatedAt = now;
	if (!r2Failed && snapshot.rails.length > 0) {
		try {
			await env.global_settings.put(HOME_SNAPSHOT_KEY, JSON.stringify(snapshot), {
				httpMetadata: { contentType: 'application/json' },
			});
			snapshotMemByBucket.set(env.global_settings, { snapshot, readAt: now });
		} catch (error) {
			logger.warn('[Discovery] Failed to write home snapshot', { error: error instanceof Error ? error.message : String(error) });
		}
	}
	return snapshot;
}

async function readSharedSnapshot(bucket: R2Bucket, now = Date.now()): Promise<HomeSnapshot | null> {
	const mem = snapshotMemByBucket.get(bucket);
	if (mem && now - mem.readAt < HOME_MEMORY_TTL_MS) return mem.snapshot;
	const inflightKey = 'snapshot-read';
	const existing = inFlightSnapshotReads.get(inflightKey);
	if (existing) return existing;
	const work = (async () => {
		try {
			const obj = await bucket.get(HOME_SNAPSHOT_KEY);
			if (!obj) return null;
			const parsed = JSON.parse(await obj.text()) as HomeSnapshot;
			if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.rails) || !Array.isArray(parsed.order)) return null;
			snapshotMemByBucket.set(bucket, { snapshot: parsed, readAt: Date.now() });
			return parsed;
		} catch (error) {
			logger.warn('[Discovery] Failed to read home snapshot from R2', { error: error instanceof Error ? error.message : String(error) });
			return null;
		} finally {
			inFlightSnapshotReads.delete(inflightKey);
		}
	})();
	inFlightSnapshotReads.set(inflightKey, work);
	return work;
}

async function coalescedSnapshotBuild(env: HomeCacheEnv, requestUrl: string, waitUntil: WaitUntil): Promise<BuildResult> {
	const key = originOfUrl(requestUrl);
	const existing = inFlightSnapshotBuilds.get(key);
	if (existing) return existing;
	const work = (async (): Promise<BuildResult> => {
		try {
			const built = await readHomeRailsFromD1(env, {
				scopes: ['', 'lang:en', 'lang:ar'],
				readLimit: SNAPSHOT_READ_LIMIT,
			});
			if (built.d1Failed) {
				tripD1Backoff(requestUrl, waitUntil);
				return built;
			}
			if (built.snapshot && built.snapshot.rails.length > 0 && !built.r2Failed && env.global_settings) {
				const putPromise = env.global_settings
					.put(HOME_SNAPSHOT_KEY, JSON.stringify(built.snapshot), {
						httpMetadata: { contentType: 'application/json' },
					})
					.then(() => {
						if (env.global_settings) snapshotMemByBucket.set(env.global_settings, { snapshot: built.snapshot!, readAt: Date.now() });
					})
					.catch((error) => {
						logger.warn('[Discovery] Failed to write home snapshot', { error: error instanceof Error ? error.message : String(error) });
					});
				if (waitUntil) waitUntil(putPromise);
				else await putPromise;
			}
			return built;
		} finally {
			inFlightSnapshotBuilds.delete(key);
		}
	})();
	inFlightSnapshotBuilds.set(key, work);
	return work;
}

export async function serveDiscoveryHome(
	env: HomeCacheEnv,
	options: {
		requestUrl: string;
		language: 'ar' | 'en' | undefined;
		limit: number;
		waitUntil: WaitUntil;
	},
): Promise<{ body: HomeApiResponse; cacheControl: string; d1Failed: boolean; r2Failed: boolean }> {
	const { requestUrl, language, limit, waitUntil } = options;
	const cacheUrl = edgeCacheUrl(requestUrl, `discovery-home/${language ?? ''}/${limit}`);
	const staleUrl = edgeCacheUrl(requestUrl, `discovery-home-stale/${language ?? ''}/${limit}`);

	// L1: Per-colo Edge Cache
	const cached = await readEdgeCache<HomeApiResponse>(cacheUrl);
	if (cached) {
		return { body: cached, cacheControl: `public, max-age=${HOME_TTL}`, d1Failed: false, r2Failed: false };
	}

	const emptyBody: HomeApiResponse = { success: true, data: { rails: [] } };
	const scope = railScope({ language });
	const now = Date.now();

	// L2: Shared R2 precomputed snapshot (used in production/stage/qa when global_settings is bound)
	if (env.global_settings) {
		const snapshot = await readSharedSnapshot(env.global_settings, now);
		if (snapshot) {
			const body = materializeHomeResponse(snapshot, language, limit);
			const isStale = now - snapshot.generatedAt >= HOME_SNAPSHOT_TTL_MS;
			if (isStale && !(await checkD1Backoff(requestUrl, now))) {
				const refresh = coalescedSnapshotBuild(env, requestUrl, waitUntil).then(() => undefined);
				if (waitUntil) waitUntil(refresh);
			}
			if (body.data.rails.length > 0) {
				writeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil);
				writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
			}
			return { body, cacheControl: `public, max-age=${HOME_TTL}`, d1Failed: false, r2Failed: false };
		}
	}

	// If D1 recently failed in this colo/isolate, never hammer D1 again on subsequent requests
	if (await checkD1Backoff(requestUrl, now)) {
		const stale = await readEdgeCache<HomeApiResponse>(staleUrl);
		const fallback = stale ?? emptyBody;
		writeEdgeCache(cacheUrl, fallback, D1_FAILURE_BACKOFF_SECONDS, waitUntil);
		return { body: fallback, cacheControl: `public, max-age=${D1_FAILURE_BACKOFF_SECONDS}`, d1Failed: true, r2Failed: false };
	}

	// L3: Build from D1 (coalesced per isolate)
	if (env.global_settings) {
		const built = await coalescedSnapshotBuild(env, requestUrl, waitUntil);
		if (built.d1Failed) {
			const stale = await readEdgeCache<HomeApiResponse>(staleUrl);
			const fallback = stale ?? emptyBody;
			writeEdgeCache(cacheUrl, fallback, D1_FAILURE_BACKOFF_SECONDS, waitUntil);
			return { body: fallback, cacheControl: `public, max-age=${D1_FAILURE_BACKOFF_SECONDS}`, d1Failed: true, r2Failed: built.r2Failed };
		}
		if (!built.snapshot) {
			logger.debug('[Discovery] Home has no rails yet (no ranking run)');
			return { body: emptyBody, cacheControl: `public, max-age=${HOME_TTL}`, d1Failed: false, r2Failed: built.r2Failed };
		}
		const body = materializeHomeResponse(built.snapshot, language, limit);
		if (body.data.rails.length > 0 && !built.r2Failed) {
			writeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil);
			writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
		}
		if (!body.data.rails.length) logger.debug('[Discovery] Home has no rails yet (no ranking run)');
		return {
			body,
			cacheControl: built.r2Failed ? 'no-store' : `public, max-age=${HOME_TTL}`,
			d1Failed: false,
			r2Failed: built.r2Failed,
		};
	}

	// Fallback when global_settings is not bound (local dev / unit tests): still coalesce and cache video cards + back off on D1 failure
	const reqKey = `${originOfUrl(requestUrl)}|${language ?? ''}|${limit}`;
	let pending = inFlightRequestBuilds.get(reqKey);
	if (!pending) {
		pending = (async (): Promise<BuildResponseResult> => {
			try {
				if (!env.videos) return { body: emptyBody, d1Failed: false, r2Failed: false };
				const repo = new R2Repository<VideoObject>(env.videos);
				let r2Failed = false;
				const readVideo = async (id: string): Promise<VideoObject | null> => {
					const videoKey = edgeCacheUrl(requestUrl, `discovery-home-video/${encodeURIComponent(id)}`);
					const hit = await readEdgeCache<VideoObject>(videoKey);
					if (hit) return hit;
					try {
						const video = await repo.getObject(id, { logLevel: 'warn' });
						if (video && isVideoPubliclyVisible(video)) {
							writeEdgeCache(
								videoKey,
								{
									...feedItem(video as never),
									isPublic: true,
									uploadStatus: 'ready',
								},
								VIDEO_TTL,
								waitUntil,
							);
						}
						return video;
					} catch {
						r2Failed = true;
						return null;
					}
				};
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
					return { body: null, d1Failed: true, r2Failed: built.r2Failed || r2Failed };
				}
				if (!built.snapshot) return { body: emptyBody, d1Failed: false, r2Failed: built.r2Failed || r2Failed };
				const preBody = materializeHomeResponse(built.snapshot, language, limit);
				const names = await channelNamesByIds(
					env.channels,
					preBody.data.rails.flatMap((rail) => rail.data.map((v) => v.channelId as string | undefined)),
					() => {
						r2Failed = true;
					},
				);
				const body: HomeApiResponse = {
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
				return { body, d1Failed: false, r2Failed: built.r2Failed || r2Failed };
			} finally {
				inFlightRequestBuilds.delete(reqKey);
			}
		})();
		inFlightRequestBuilds.set(reqKey, pending);
	}

	const res = await pending;
	if (res.d1Failed) {
		const stale = await readEdgeCache<HomeApiResponse>(staleUrl);
		const fallback = stale ?? emptyBody;
		writeEdgeCache(cacheUrl, fallback, D1_FAILURE_BACKOFF_SECONDS, waitUntil);
		return { body: fallback, cacheControl: `public, max-age=${D1_FAILURE_BACKOFF_SECONDS}`, d1Failed: true, r2Failed: res.r2Failed };
	}
	const body = res.body ?? emptyBody;
	if (body.data.rails.length > 0 && !res.r2Failed) {
		writeEdgeCache(cacheUrl, body, HOME_TTL, waitUntil);
		writeEdgeCache(staleUrl, body, HOME_STALE_TTL_SECONDS, waitUntil);
	}
	if (!body.data.rails.length) logger.debug('[Discovery] Home has no rails yet (no ranking run)');
	return {
		body,
		cacheControl: res.r2Failed ? 'no-store' : `public, max-age=${HOME_TTL}`,
		d1Failed: false,
		r2Failed: res.r2Failed,
	};
}
