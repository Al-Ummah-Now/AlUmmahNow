/**
 * The discovery ranking run (wiki E07 "Discovery ranking"): admin job
 * 'discovery.rank' on the admin-jobs queue (retry with backoff, DLQ, "failed —
 * Retry" in the videos admin, an Errors page item when it gives up).
 *
 * The hourly cron queues one (scheduleDiscoveryRank); an admin can run one now
 * (videos admin → Discovery). A run:
 *   1. reads every listed video from the search index (SEARCH_DB.search_videos,
 *      narrow columns, keyset pages by rowid: the whole library, no cap);
 *   2. reads qualified engagement: unique viewers per day (NOTIFICATIONS_DB
 *      discovery_viewers, written by the processor for views that may count),
 *      likes per day (liked_videos), comment authors per day (channel_comments,
 *      the video owner left out);
 *   3. builds every rail (./rank.ts) and rewrites only the rails whose content
 *      changed (discovery_rail_items, discovery_rails), so an idle library costs
 *      reads and almost no writes;
 *   4. trims viewer rows older than the longest window and keeps a run summary
 *      in search_meta ('discovery:last-run') for the admin.
 */
import { DISCOVERY_PIN_RAILS, isKidsCategory, loadVideoCategories, reportNeedsAction, resolveNeedsAction, type AdminJob, type DiscoveryPinSkip, type ErrorReporterEnv } from '@al-ummah/shared-types';
import { createJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';
import { buildAndStoreHomeSnapshot } from './homeCache';
import { SALT_KEY_PREFIX } from './viewer';
import { purgeViewerDays, rollupViewerDays } from './viewer-rollup';
import {
	DAY_MS,
	POPULAR_PARAMS,
	buildFeatured,
	buildNew,
	buildPopular,
	buildTop,
	buildTrending,
	pinFit,
	qualityScore,
	railHash,
	type BuildOptions,
	type Engagement,
	type EngagementDay,
	type Pin,
	type PinSkip,
	type Rail,
	type RankInputs,
	type RankVideo,
} from './rank';

export const DISCOVERY_RANK_JOB = 'discovery.rank' as const;
/** Job target: one ranking for the whole site. */
export const DISCOVERY_TARGET = { kind: 'video', id: 'discovery-rails' } as const;
export const LAST_RUN_KEY = 'discovery:last-run';

/** Items kept per rail: home rails and their "see all" pages, and per category. */
export const RAIL_LIMIT = 240;
export const CATEGORY_RAIL_LIMIT = 120;
/** Rows per page when reading the index. */
export const READ_PAGE = 2000;
/** A scheduled run is skipped when the last one finished less than this long ago. */
export const MIN_RUN_INTERVAL_MS = 50 * 60 * 1000;

/** Languages that get their own (boosted) rails; everything else uses the unscoped one. */
export const RAIL_LANGUAGES = ['ar', 'en'] as const;

/** Rails the job writes; endpoints ask for these. */
export const RAIL_IDS = ['trending:day', 'trending:week', 'trending:month', 'popular', 'new', 'featured', 'top'] as const;
export type RailId = (typeof RAIL_IDS)[number];
/** Rails also built per category. */
export const CATEGORY_RAILS: readonly RailId[] = ['top', 'new', 'trending:week'];
/** Rails also built for one content language only (Explore's language filter on /api/trending) */
export const ONLY_LANGUAGE_RAILS: readonly RailId[] = ['trending:day', 'trending:week', 'trending:month'];

/** Admin pin targets (discovery_pins.rail) → the rails they apply to. */
export const PIN_RAILS = DISCOVERY_PIN_RAILS;

/** Accounts whose uploads never rank: E2E run accounts and production throwaways (seedOwners: the exception). */
const TEST_OWNER = /(@e2e\.alummahnow\.net|@delivered\.resend\.dev)$/i;

export function isTestOwnerEmail(email: unknown): boolean {
	return typeof email === 'string' && TEST_OWNER.test(email.trim());
}

/**
 * The seed accounts whose videos rank anyway: exact addresses in RANK_SEED_OWNERS (QA and stage, whose
 * whole public library belongs to the seed's creator; without them every rail there is empty).
 * Fails closed: ignored unless SITES_ENV says exactly qa or stage, and ENVIRONMENT does not say production.
 */
export function seedOwners(env: Pick<DiscoveryEnv, 'ENVIRONMENT' | 'SITES_ENV' | 'RANK_SEED_OWNERS'>): ReadonlySet<string> {
	if (env.SITES_ENV !== 'qa' && env.SITES_ENV !== 'stage') return new Set();
	if ((env.ENVIRONMENT ?? '').trim().toLowerCase() === 'production') return new Set();
	const listed = (env.RANK_SEED_OWNERS ?? '').split(',').map((email) => email.trim().toLowerCase());
	// An address, never a domain or a pattern
	return new Set(listed.filter((email) => /^[^\s@*]+@[^\s@*]+$/.test(email)));
}

/** Whether videos of this owner stay off every rail. */
const neverRanks = (email: unknown, seeds: ReadonlySet<string>): boolean =>
	isTestOwnerEmail(email) && !seeds.has(String(email).trim().toLowerCase());

interface Statement {
	bind(...values: unknown[]): Statement;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
	run(): Promise<unknown>;
}
interface Db {
	prepare(sql: string): Statement;
	batch(statements: Statement[]): Promise<unknown[]>;
}

export interface DiscoveryEnv extends JobEnv {
	NOTIFICATIONS_DB?: unknown;
	videos?: R2Bucket;
	channels?: R2Bucket;
	global_settings?: R2Bucket;
	ENVIRONMENT?: string;
	/** production | qa | stage (white-label sites' marker, set in every wrangler env) */
	SITES_ENV?: string;
	/** Exact seed addresses whose videos rank on QA and stage (seedOwners) */
	RANK_SEED_OWNERS?: string;
}

const db = (env: DiscoveryEnv) => env.SEARCH_DB as unknown as Db | undefined;
const counters = (env: DiscoveryEnv) => env.NOTIFICATIONS_DB as Db | undefined;

interface VideoRow {
	rid: number;
	id: string;
	channel_id: string | null;
	category: string | null;
	kids?: number;
	language: string | null;
	is_short: number;
	is_live: number;
	duration: number | null;
	created_at: number | null;
	added_at: string | null;
	thumb: number;
	t_ar: number;
	t_en: number;
	has_desc: number;
	captions: number;
	verified: number;
	owner_email: string | null;
	excluded: number;
}

const VIDEO_SQL = `SELECT v.rowid AS rid, v.id, v.channel_id, v.category, v.kids, v.language, v.is_short, v.is_live, v.duration, v.created_at,
  json_extract(v.payload, '$.addedAt') AS added_at,
  (coalesce(json_extract(v.payload, '$.thumbnailUrl'), '') <> '') AS thumb,
  (json_extract(v.payload, '$.titleLocalized.ar') IS NOT NULL) AS t_ar,
  (json_extract(v.payload, '$.titleLocalized.en') IS NOT NULL) AS t_en,
  (coalesce(json_extract(v.payload, '$.description'), '') <> '') AS has_desc,
  coalesce(json_extract(v.payload, '$.hasCaptions'), 0) AS captions,
  coalesce(c.is_verified, 0) AS verified,
  u.email AS owner_email,
  (EXISTS (SELECT 1 FROM discovery_exclusions x WHERE (x.kind = 'video' AND x.target_id = v.id) OR (x.kind = 'channel' AND x.target_id = v.channel_id))) AS excluded
FROM search_videos v
LEFT JOIN search_channels c ON c.id = v.channel_id
LEFT JOIN content_ownership o ON o.kind = 'video' AND o.id = v.id
LEFT JOIN content_ownership u ON u.kind = 'profile' AND u.id = o.owner_id
WHERE v.visible = 1 AND v.rowid > ?
ORDER BY v.rowid
LIMIT ?`;

function timeOf(value: string | number | null | undefined): number | null {
	if (value === null || value === undefined || value === '') return null;
	const t = typeof value === 'number' ? value : Date.parse(value);
	return Number.isFinite(t) ? t : null;
}

/** Pure: one index row → the ranking's view of the video. */
export function toRankVideo(row: VideoRow, seeds: ReadonlySet<string> = new Set()): RankVideo {
	const publishedAt = timeOf(row.created_at);
	const language = row.language || null;
	// Both site languages: the title itself is in `language`, titleLocalized adds others
	const hasAr = row.t_ar === 1 || language === 'ar';
	const hasEn = row.t_en === 1 || language === 'en';
	return {
		id: row.id,
		channelId: row.channel_id || null,
		category: row.category || null,
		...(isKidsCategory(row.category) && Number(row.kids) !== 2 ? { kidsHeld: true } : {}),
		language,
		isShort: row.is_short === 1,
		isLive: row.is_live === 1,
		duration: Number(row.duration) || 0,
		addedAt: timeOf(row.added_at) ?? publishedAt,
		publishedAt,
		hasThumbnail: row.thumb === 1,
		bilingualTitle: hasAr && hasEn,
		hasDescription: row.has_desc === 1,
		hasCaptions: row.captions === 1 || row.captions === (true as unknown as number),
		channelVerified: row.verified === 1,
		excluded: row.excluded === 1 || neverRanks(row.owner_email, seeds),
		ownerExcluded: neverRanks(row.owner_email, seeds),
	};
}

/**
 * The admin's exclusions now: videos and channels kept off every rail. Read whole on purpose: the
 * run needs every row (it is the set), and the table only holds what admins excluded by hand (one
 * row per video or channel, tens of rows), so no index would make the read smaller. It is read only
 * when the curation revision changed while a run ranked.
 */
export async function loadExclusions(database: Db): Promise<{ videos: Set<string>; channels: Set<string> }> {
	const { results = [] } = await database.prepare('SELECT kind, target_id FROM discovery_exclusions').all<{ kind: string; target_id: string }>();
	return {
		videos: new Set(results.filter((r) => r.kind === 'video').map((r) => r.target_id)),
		channels: new Set(results.filter((r) => r.kind === 'channel').map((r) => r.target_id)),
	};
}

/** Pure: the loaded videos with the admin's exclusions applied again (a test account's videos stay out). */
export function applyExclusions(videos: readonly RankVideo[], exclusions: { videos: ReadonlySet<string>; channels: ReadonlySet<string> }): RankVideo[] {
	return videos.map((v) => ({ ...v, excluded: v.ownerExcluded === true || exclusions.videos.has(v.id) || (v.channelId !== null && exclusions.channels.has(v.channelId)) }));
}

/** Every listed video, in keyset pages (no cap). */
export async function loadRankVideos(database: Db, seeds: ReadonlySet<string> = new Set(), pageSize = READ_PAGE): Promise<RankVideo[]> {
	const out: RankVideo[] = [];
	let after = 0;
	for (;;) {
		const { results = [] } = await database.prepare(VIDEO_SQL).bind(after, pageSize).all<VideoRow>();
		for (const row of results) out.push(toRankVideo(row, seeds));
		if (results.length < pageSize) break;
		after = Number(results[results.length - 1].rid);
	}
	return out;
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const ageOf = (day: string, now: number) => Math.max(0, Math.round((Date.parse(`${utcDay(now)}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS));

/**
 * Qualified engagement per video over the popular window (the longest), as
 * days with an age. Views: unique qualified viewers (processor). Likes: one
 * per member. Comments: distinct authors, the video's owner left out.
 */
export async function loadEngagement(env: DiscoveryEnv, now: number): Promise<Map<string, Engagement>> {
	const since = now - POPULAR_PARAMS.days * DAY_MS;
	const sinceDay = utcDay(since);
	const byVideo = new Map<string, Map<number, EngagementDay>>();
	const bump = (videoId: string, age: number, field: 'viewers' | 'likes' | 'comments', n: number) => {
		let days = byVideo.get(videoId);
		if (!days) byVideo.set(videoId, (days = new Map()));
		let day = days.get(age);
		if (!day) days.set(age, (day = { age, viewers: 0, likes: 0, comments: 0 }));
		day[field] += Number(n) || 0;
	};
	const notif = counters(env);
	if (notif) {
		const viewers = await notif
			.prepare('SELECT video_id, day, COUNT(*) AS n FROM discovery_viewers WHERE day >= ? GROUP BY video_id, day')
			.bind(sinceDay)
			.all<{ video_id: string; day: string; n: number }>();
		for (const r of viewers.results ?? []) bump(r.video_id, ageOf(r.day, now), 'viewers', r.n);
		// Closed days moved into counts (D1-3a): added to whatever raw rows are left for the day
		const moved = await notif
			.prepare('SELECT video_id, day, viewers AS n FROM discovery_viewer_days WHERE day >= ?')
			.bind(sinceDay)
			.all<{ video_id: string; day: string; n: number }>()
			.catch(() => ({ results: [] as { video_id: string; day: string; n: number }[] })); // before notifications migration 0024
		for (const r of moved.results ?? []) bump(r.video_id, ageOf(r.day, now), 'viewers', r.n);
		const likes = await notif
			.prepare(`SELECT video_id, date(liked_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM liked_videos WHERE liked_at >= ? GROUP BY video_id, day`)
			.bind(since)
			.all<{ video_id: string; day: string; n: number }>();
		for (const r of likes.results ?? []) bump(r.video_id, ageOf(r.day, now), 'likes', r.n);
	}
	const search = db(env);
	if (search) {
		const comments = await search
			.prepare(
				`SELECT cc.target_id AS video_id, substr(cc.created_at, 1, 10) AS day, COUNT(DISTINCT cc.author_user_id) AS n
				 FROM channel_comments cc
				 LEFT JOIN content_ownership o ON o.kind = 'video' AND o.id = cc.target_id
				 WHERE cc.target_kind = 'video' AND cc.status = 'published' AND cc.created_at >= ?
				   AND cc.author_user_id <> coalesce(o.owner_id, '')
				 GROUP BY cc.target_id, day`,
			)
			.bind(new Date(since).toISOString())
			.all<{ video_id: string; day: string; n: number }>();
		for (const r of comments.results ?? []) bump(r.video_id, ageOf(r.day, now), 'comments', r.n);
	}
	return new Map([...byVideo].map(([id, days]) => [id, [...days.values()]]));
}

export interface PinRow {
	id?: string;
	rail: string;
	kind: 'video' | 'channel';
	target_id: string;
	position: number;
}

/**
 * Active pins (inside their start/end window). Two pins on one slot of one place: the newest change
 * takes the slot and the other moves down one ("Make this one win" saves the pin again; owner,
 * 2026-12-10: the newest wins).
 */
export async function loadPins(database: Db, now: number): Promise<PinRow[]> {
	const { results = [] } = await database
		.prepare('SELECT id, rail, kind, target_id, position FROM discovery_pins WHERE (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?) ORDER BY position, updated_at DESC, created_at DESC, id')
		.bind(now, now)
		.all<PinRow>();
	return results;
}

/** Pure: the pins of one built rail (rail id + category scope). */
export function pinsFor(pins: readonly PinRow[], rail: RailId, category: string | null, exploreWeekly = false): Pin[] {
	const target = category ? `category:${category}` : rail === 'top' ? 'explore' : rail.startsWith('trending') ? 'trending' : rail;
	// A category's pins apply to its top and new lists, not to its trending list
	if (category && rail === 'trending:week') return [];
	return pins.filter((p) => (p.rail === target || (exploreWeekly && p.rail === 'explore'))).map((p) => ({ ...(p.id ? { id: p.id } : {}), kind: p.kind, targetId: p.target_id, position: Number(p.position) || 1 }));
}

/** A pin some rail of the run could not place: which pin, why, and in which rails (`<rail>` or `<rail>@<scope>`). */
export type PinSkipSummary = DiscoveryPinSkip;

/** Skipped pins listed in a run summary at most (the admin shows them; a run never grows without bound). */
export const MAX_PIN_SKIPS = 200;

/** Pure: the pin's place (discovery_pins.rail) a built rail takes its pins from. */
export function pinTargetOf(rail: RailId, scope: string): string {
	if (scope.startsWith('cat:')) return `category:${scope.slice(4)}`;
	return rail === 'top' ? 'explore' : rail.startsWith('trending') ? 'trending' : rail;
}

/** Pure: every pin the run's rails skipped, one entry per pin and reason, with the rails it missed. */
export function summarizePinSkips(rails: readonly BuiltRail[], pins: readonly PinRow[] = []): PinSkipSummary[] {
	const targets = new Map(pins.map(pin => [pin.id, pin.rail]));
	const byKey = new Map<string, PinSkipSummary>();
	for (const { rail, scope, result } of rails) {
		for (const skip of result.skippedPins ?? []) {
			const pin = (skip.id && targets.get(skip.id)) || pinTargetOf(rail, scope);
			const key = `${skip.id ?? `${pin}:${skip.kind}:${skip.targetId}`}\u0000${skip.reason}`;
			let entry = byKey.get(key);
			if (!entry) {
				if (byKey.size >= MAX_PIN_SKIPS) continue;
				byKey.set(key, (entry = { pinId: skip.id ?? null, pin, kind: skip.kind, targetId: skip.targetId, position: skip.position, reason: skip.reason, rails: [] }));
			}
			entry.rails.push(scope ? `${rail}@${scope}` : rail);
		}
	}
	return [...byKey.values()];
}

/** search_meta key admin-api bumps with every pin or exclusion write (in the same batch) */
export const CURATION_REVISION_KEY = 'discovery:curation-rev';

/**
 * The curation revision: admin-api writes a new value to search_meta with every pin or exclusion
 * change, in the same batch as the change. A run compares it before and after ranking to tell that
 * a pin or exclusion changed while it ran: the admin's "rank soon" found that run active and queued
 * nothing, so the run itself builds again once (the pin shows within minutes, not after the next
 * hourly run). One primary-key read, no scan of the curation tables.
 */
export async function curationRevision(database: Db): Promise<string> {
	const row = await database
		.prepare('SELECT value FROM search_meta WHERE key = ?')
		.bind(CURATION_REVISION_KEY)
		.first<{ value: string }>()
		.catch(() => null);
	return row?.value ?? '';
}

export interface BuiltRail {
	rail: RailId;
	scope: string;
	result: Rail;
}

function build(inputs: RankInputs, rail: RailId, options: BuildOptions): Rail {
	switch (rail) {
		case 'trending:day':
			return buildTrending(inputs, 'day', options);
		case 'trending:week':
			return buildTrending(inputs, 'week', options);
		case 'trending:month':
			return buildTrending(inputs, 'month', options);
		case 'popular':
			return buildPopular(inputs, options);
		case 'new':
			return buildNew(inputs, options);
		case 'featured':
			return buildFeatured(inputs, options);
		case 'top':
			return buildTop(inputs, options);
	}
}

/**
 * Pure: every rail of a run. Unscoped and per language for each rail id,
 * per category for CATEGORY_RAILS. Shorts stay out (they have their own shelf).
 */
export function buildAllRails(inputs: RankInputs, pins: readonly PinRow[]): BuiltRail[] {
	const out: BuiltRail[] = [];
	for (const rail of RAIL_IDS) {
		const base = { limit: RAIL_LIMIT, excludeShorts: true, pins: pinsFor(pins, rail, null) };
		out.push({ rail, scope: '', result: build(inputs, rail, { ...base, pins: pinsFor(pins, rail, null, rail === 'trending:week') }) });
		for (const language of RAIL_LANGUAGES) out.push({ rail, scope: `lang:${language}`, result: build(inputs, rail, { ...base, language }) });
	}
	// Explore's content-language filter: Trending of one language only (scope 'only:<lang>')
	for (const rail of ONLY_LANGUAGE_RAILS) {
		for (const language of RAIL_LANGUAGES) {
			out.push({ rail, scope: `only:${language}`, result: build(inputs, rail, { limit: CATEGORY_RAIL_LIMIT, excludeShorts: true, onlyLanguage: language, language, pins: pinsFor(pins, rail, null, rail === 'trending:week') }) });
		}
	}
	const categories = [...new Set(inputs.videos.map((v) => v.category).filter((c): c is string => !!c))].sort();
	for (const category of categories) {
		for (const rail of CATEGORY_RAILS) {
			out.push({ rail, scope: `cat:${category}`, result: build(inputs, rail, { limit: CATEGORY_RAIL_LIMIT, excludeShorts: true, category, pins: pinsFor(pins, rail, category) }) });
		}
	}
	return out;
}

/**
 * Pure: pins on a category no indexed video has (a new or emptied category): no rail of that
 * category is built, so nothing would say why the pin is missing. Each becomes a skip of the
 * category's lists it would go in (never a written rail): a video pin's own reason (pinFit; for a
 * public video of another category, 'category'), a channel pin 'no_video'.
 */
export function emptyCategoryPinSkips(inputs: Pick<RankInputs, 'videos'>, pins: readonly PinRow[], built: readonly BuiltRail[]): BuiltRail[] {
	const present = new Set(built.filter((r) => r.scope.startsWith('cat:')).map((r) => r.scope.slice(4)));
	const byId = new Map(inputs.videos.map((v) => [v.id, v]));
	const out: BuiltRail[] = [];
	const slugs = [...new Set(pins.filter((p) => p.rail.startsWith('category:')).map((p) => p.rail.slice('category:'.length)))].filter((slug) => !present.has(slug)).sort();
	for (const category of slugs) {
		for (const rail of CATEGORY_RAILS) {
			const railPins = pinsFor(pins, rail, category);
			if (railPins.length === 0) continue;
			const skippedPins: PinSkip[] = railPins.map((pin) => ({
				...(pin.id ? { id: pin.id } : {}),
				kind: pin.kind,
				targetId: pin.targetId,
				position: pin.position,
				reason: pin.kind === 'video' ? (pinFit(byId.get(pin.targetId), { excludeShorts: true, category }) ?? 'category') : 'no_video',
			}));
			out.push({ rail, scope: `cat:${category}`, result: { items: [], skippedPins } as unknown as Rail });
		}
	}
	return out;
}

/** Rows per bulk insert statement (one JSON parameter). */
const INSERT_CHUNK = 250;

export interface WriteResult {
	written: number;
	unchanged: number;
	removed: number;
	/** The rails (`<rail>\u0000<scope>`) this write rewrote and removed, so a run that writes twice counts each once */
	writtenKeys?: string[];
	removedKeys?: string[];
}

/** Rewrite only rails whose content changed; drop rails no longer built (a category emptied). */
export async function writeRails(database: Db, rails: readonly BuiltRail[], now: number): Promise<WriteResult> {
	const { results: existing = [] } = await database.prepare('SELECT rail, scope, hash FROM discovery_rails').all<{ rail: string; scope: string; hash: string }>();
	const stored = new Map(existing.map((r) => [`${r.rail}\u0000${r.scope}`, r.hash]));
	const seen = new Set<string>();
	let written = 0;
	let unchanged = 0;
	const writtenKeys: string[] = [];
	for (const { rail, scope, result } of rails) {
		const key = `${rail}\u0000${scope}`;
		seen.add(key);
		const hash = railHash(result);
		if (stored.get(key) === hash) {
			unchanged += 1;
			continue;
		}
		const statements: Statement[] = [database.prepare('DELETE FROM discovery_rail_items WHERE rail = ? AND scope = ?').bind(rail, scope)];
		for (let i = 0; i < result.items.length; i += INSERT_CHUNK) {
			const rows = result.items.slice(i, i + INSERT_CHUNK).map((item, j) => [i + j + 1, item.id, item.score, item.reason]);
			statements.push(
				database
					.prepare(
						`INSERT INTO discovery_rail_items (rail, scope, position, video_id, score, reason)
						 SELECT ?, ?, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
						 FROM json_each(?) AS j`,
					)
					.bind(rail, scope, JSON.stringify(rows)),
			);
		}
		statements.push(
			database
				.prepare(
					`INSERT INTO discovery_rails (rail, scope, mode, label, items, signal_items, hash, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT (rail, scope) DO UPDATE SET mode = excluded.mode, label = excluded.label, items = excluded.items,
					   signal_items = excluded.signal_items, hash = excluded.hash, computed_at = excluded.computed_at`,
				)
				.bind(rail, scope, result.mode, result.label, result.items.length, result.signalItems, hash, now),
		);
		await database.batch(statements);
		written += 1;
		writtenKeys.push(key);
	}
	let removed = 0;
	const removedKeys: string[] = [];
	for (const r of existing) {
		if (seen.has(`${r.rail}\u0000${r.scope}`)) continue;
		removedKeys.push(`${r.rail}\u0000${r.scope}`);
		await database.batch([
			database.prepare('DELETE FROM discovery_rail_items WHERE rail = ? AND scope = ?').bind(r.rail, r.scope),
			database.prepare('DELETE FROM discovery_rails WHERE rail = ? AND scope = ?').bind(r.rail, r.scope),
		]);
		removed += 1;
	}
	return { written, unchanged, removed, writtenKeys, removedKeys };
}

export interface RunSummary {
	at: string;
	videos: number;
	eligible: number;
	excluded: number;
	engaged: number;
	rails: number;
	written: number;
	unchanged: number;
	removed: number;
	/** Mode of the main home rails right now (cold start shows 'new' / 'featured') */
	modes: Record<string, string>;
	/** Closed days of raw viewer rows moved into counts this run (D1-3a) */
	viewerRollup?: { days: number; videos: number; timedOut: boolean };
	/** Live pins some rail could not place, and why (never dropped silently) */
	pinSkips?: PinSkipSummary[];
	placements?: Record<string, NonNullable<Rail['placements']>>;
	/** A pin or exclusion changed while the run ranked, so it built again */
	rebuilt?: boolean;
	ms: number;
}

// One score per channel across all its listed, non-excluded uploads. Reuse the quality
// component of the ranking prior; freshness and engagement are properties of a video.
async function storeChannelQuality(database: Db, videos: RankVideo[], now: number): Promise<void> {
	const channels = new Map<string, { total: number; count: number }>();
	for (const video of videos) {
		if (!video.channelId || video.excluded) continue;
		const tally = channels.get(video.channelId) ?? { total: 0, count: 0 };
		tally.total += Math.round(qualityScore(video) * 100);
		tally.count++;
		channels.set(video.channelId, tally);
	}
	const rows = Array.from(channels, ([id, { total, count }]) => [id, total / (100 * count)]);
	for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
		await database.prepare(
			`INSERT INTO search_meta (key, value, updated_at)
			 SELECT 'discovery:channel-quality:' || json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?
			 FROM json_each(?) WHERE true
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			 WHERE search_meta.value <> excluded.value`,
		).bind(now, JSON.stringify(rows.slice(i, i + INSERT_CHUNK))).run();
	}
}

/** One full ranking run. Throws on failure (the job is retried with backoff). */
export async function runDiscoveryRank(env: DiscoveryEnv, now = Date.now()): Promise<RunSummary> {
	const database = db(env);
	if (!database) throw new Error('SEARCH_DB is not bound');
	const started = Date.now();
	// Which categories are for kids (their rails take only videos found suitable)
	await loadVideoCategories(env.SEARCH_DB as never);
	// Closed days of raw viewer rows become counts first (D1-3a); time-boxed, the rest waits for the next run
	const notifDb = counters(env);
	const rollup = notifDb
		? await rollupViewerDays(notifDb as unknown as D1Database, now).catch((error) => {
				logger.warn('[Discovery] Viewer rollup failed; raw rows are still counted', { error: error instanceof Error ? error.message : String(error) });
				return null;
			})
		: null;
	const curation = await curationRevision(database);
	const [loaded, engagement, firstPins] = await Promise.all([loadRankVideos(database, seedOwners(env)), loadEngagement(env, now), loadPins(database, now)]);
	let videos = loaded;
	const rank = async (pins: PinRow[]) => {
		const featuredChannels = new Set(pins.filter((p) => p.kind === 'channel').map((p) => p.target_id));
		const inputs: RankInputs = { videos, engagement, ctx: { now, featuredChannels } };
		const built = buildAllRails(inputs, pins);
		await storeChannelQuality(database, videos, now);
		return { rails: built, result: await writeRails(database, built, now) };
	};
	let lastPins = firstPins;
	let { rails, result } = await rank(firstPins);
	// A pin or exclusion saved while this run ranked: its "rank soon" found this run and queued none,
	// so the run reads both again and ranks once more (the rows written count both passes)
	let rebuilt = false;
	if ((await curationRevision(database)) !== curation) {
		// Pins whose start time came while the run ranked count too
		const [pins, exclusions] = await Promise.all([loadPins(database, now + (Date.now() - started)), loadExclusions(database)]);
		videos = applyExclusions(videos, exclusions);
		lastPins = pins;
		const first = result;
		({ rails, result } = await rank(pins));
		// Each rail counted once: written in either pass, removed in either pass
		const writtenKeys = [...new Set([...(first.writtenKeys ?? []), ...(result.writtenKeys ?? [])])];
		const removedKeys = [...new Set([...(first.removedKeys ?? []), ...(result.removedKeys ?? [])])];
		const built = new Set(rails.map((r) => `${r.rail}\u0000${r.scope}`));
		result = { written: writtenKeys.length, unchanged: rails.length - writtenKeys.filter((k) => built.has(k)).length, removed: removedKeys.length };
		rebuilt = true;
	}
	const pinSkips = summarizePinSkips([...rails, ...emptyCategoryPinSkips({ videos }, lastPins, rails)], lastPins);
	if (pinSkips.length > 0) logger.warn('[Discovery] Pins not placed', { count: pinSkips.length, reasons: [...new Set(pinSkips.map((p) => p.reason))] });
	if (env.global_settings && env.videos) {
		await buildAndStoreHomeSnapshot(env, now).catch((error) => {
			logger.warn('[Discovery] Failed to precompute home snapshot', { error: error instanceof Error ? error.message : String(error) });
		});
	}

	// Viewer rows beyond the longest window are no longer needed (they hold a salted hash per day)
	const notif = counters(env);
	if (notif) {
		await notif.prepare('DELETE FROM discovery_viewers WHERE day < ?').bind(utcDay(now - (POPULAR_PARAMS.days + 1) * DAY_MS)).run();
		await purgeViewerDays(notif as unknown as D1Database, now).catch(() => undefined); // before notifications migration 0024
	}
	// Yesterday's salt is kept for views that straddle midnight; older ones go, so no old hash can be rebuilt
	await database
		.prepare('DELETE FROM search_meta WHERE key >= ? AND key < ?')
		.bind(SALT_KEY_PREFIX, `${SALT_KEY_PREFIX}${utcDay(now - DAY_MS)}`)
		.run();

	const modes: Record<string, string> = {};
	for (const r of rails) if (r.scope === '') modes[r.rail] = `${r.result.mode}:${r.result.label}`;
	const summary: RunSummary = {
		at: new Date(now).toISOString(),
		videos: videos.length,
		eligible: videos.filter((v) => !v.excluded && v.hasThumbnail && v.duration > 0 && !v.isLive).length,
		excluded: videos.filter((v) => v.excluded).length,
		engaged: engagement.size,
		rails: rails.length,
		written: result.written,
		unchanged: result.unchanged,
		removed: result.removed,
		modes,
		...(rollup ? { viewerRollup: rollup } : {}),
		placements: Object.fromEntries(rails.filter(r => r.result.placements?.length).map(r => [`${r.rail}@${r.scope}`, r.result.placements!])),
		...(pinSkips.length > 0 ? { pinSkips } : {}),
		...(rebuilt ? { rebuilt } : {}),
		ms: Date.now() - started,
	};
	await database
		.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
		.bind(LAST_RUN_KEY, JSON.stringify(summary), now)
		.run();
	logger.info('[Discovery] Ranking run', { ...summary, modes: undefined });
	return summary;
}

/** The admin job's handler (one delivery = one full run). */
export async function runDiscoveryRankJob(env: DiscoveryEnv, _job: AdminJob): Promise<JobOutcome> {
	const summary = await runDiscoveryRank(env);
	// A run that works again clears the Errors page item of one that gave up
	resolveNeedsAction(env as DiscoveryEnv & ErrorReporterEnv, undefined, DISCOVERY_NEEDS_ACTION_KEY);
	return { done: true, result: summary as unknown as Record<string, unknown> };
}

export async function readLastRun(env: DiscoveryEnv): Promise<RunSummary | null> {
	const row = await db(env)?.prepare('SELECT value FROM search_meta WHERE key = ?').bind(LAST_RUN_KEY).first<{ value: string }>();
	if (!row) return null;
	try {
		return JSON.parse(row.value) as RunSummary;
	} catch {
		return null;
	}
}

/** Recent ranking jobs, newest first. */
export function discoveryJobs(env: DiscoveryEnv, limit = 10): Promise<AdminJob[]> {
	return listJobs(env, { targetKind: DISCOVERY_TARGET.kind, targetId: DISCOVERY_TARGET.id, limit });
}

/**
 * Queue a run unless one is queued/running/retrying, or (scheduled runs) the
 * last one finished recently. Returns the job and whether it already existed.
 */
export async function startDiscoveryRank(env: DiscoveryEnv, actorId: string, options: { scheduled?: boolean; now?: number } = {}): Promise<{ job: AdminJob | null; existing: boolean }> {
	const jobs = await discoveryJobs(env, 5);
	const active = jobs.find((j) => j.status === 'queued' || j.status === 'running' || j.status === 'retrying');
	if (active) return { job: active, existing: true };
	if (options.scheduled) {
		const now = options.now ?? Date.now();
		const last = jobs.find((j) => j.status === 'succeeded');
		if (last?.finishedAt && now - Date.parse(last.finishedAt) < MIN_RUN_INTERVAL_MS) return { job: last, existing: true };
	}
	const job = await createJob(env, { kind: DISCOVERY_RANK_JOB, targetKind: DISCOVERY_TARGET.kind, targetId: DISCOVERY_TARGET.id, actorId });
	return { job, existing: false };
}

/** The Errors page item of a ranking run that gave up (one item, whatever the run). */
export const DISCOVERY_NEEDS_ACTION_KEY = 'discovery-rank';

/** A run gave up after its retries: flag the admin with a Retry that queues a new run. */
export function flagDiscoveryRankFailed(env: DiscoveryEnv & ErrorReporterEnv, job: Pick<AdminJob, 'id'>, error: string): void {
	reportNeedsAction('api-videos', env, undefined, {
		key: DISCOVERY_NEEDS_ACTION_KEY,
		source: 'admin-job',
		title: 'Discovery rails were not updated',
		message: `The ranking run failed after its retries: ${error.slice(0, 400)}. Home rails, Trending and Popular keep their last good order until a run succeeds.`,
		itemType: 'admin-job',
		itemId: job.id,
		itemUrl: '/discovery',
		retry: { kind: 'service', service: 'api-videos', path: '/internal/discovery/rank', body: {} },
		retryLabel: 'Run now',
		extra: { jobId: job.id },
	});
}
