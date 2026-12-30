/**
 * The featured video on Home and Explore (wiki AUN-FEED-RANKING §3, rollout phase 1; owner
 * decisions F1–F12, FR-D 2026-12-03).
 *
 * Resolution per request (§3.2):
 *   1. The surface's pins, active now, for this viewer's audience and interface language, highest
 *      priority first (ties: newest pin; F11). A pin whose video is no longer public is skipped.
 *      Owner decision 2026-12-10 ("pinned was supposed to be the featured video on home"): a live
 *      pin is the featured video for every viewer it targets, whatever the surface's
 *      Manual/Automatic mode (the mode is kept, and no longer hides pins) and whether or not the
 *      viewer already watched it (F2 now applies to the automatic pick only).
 *   2. The automatic pick (§3.4): the site's quality × freshness ranking (E07 'top' rail, the
 *      viewer's language first), limited to landscape videos of 2 minutes or more that arrived in the
 *      last 7 days (30 when none did, F9), with channel Q ≥ 0.5 and HD artwork where known, never Shorts (F7) or a video on the "Never feature
 *      automatically" list (F8). Guests get one of the top 5, rotated every 6 hours with a seeded
 *      shuffle (F3, cache-friendly); a signed-in viewer skips what they watched (R4) and, with
 *      subscriptions, gets a fresh (48 h) upload from one when it scores ≥ 80 % of the best (F10).
 *      A paused watch history means nothing personal (R9).
 *   3. The newest ready landscape video in the viewer's language (today's rule, last resort).
 *
 * Never an empty frame: when the surface has live pins but none applies to this viewer, the
 * automatic pick shows (`fallback`) and the admin page says so.
 *
 * The pins, modes and the never list live in the search D1 (migration 0145), written by admin-api
 * (videos admin › Discovery › Featured video) and cached in the isolate for 60 s (§5.3).
 */
import { mapVideoReads } from './videoReads';
import {
	softDeleteDueRanges,
	FEATURED_FALLBACK_AGE_DAYS,
	FEATURED_FINISHED_PERCENT,
	FEATURED_KEEP_DAYS,
	FEATURED_MAX_AGE_DAYS,
	FEATURED_MIN_DURATION_S,
	FEATURED_ROTATION_HOURS,
	FEATURED_ROTATION_POOL,
	FEATURED_SUBSCRIPTION_HOURS,
	FEATURED_SUBSCRIPTION_SHARE,
	FEATURED_SURFACES,
	isShortOrFlag,
	isVideoPubliclyVisible,
	reportNeedsAction,
	resolveNeedsAction,
	type ErrorReporterEnv,
	type FeaturedAudience,
	type FeaturedLanguage,
	type FeaturedMode,
	type FeaturedSource,
	type FeaturedSurface,
	type VideoObject,
	perTenant,
	tenantMap,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { subscribedChannelIds, subscriptionsAsChannel, type ChannelWithLegacySubscriptions } from '../subscription-store';
import { hdThumbnail, railEntries, railPage, type RailEntry, type RailRow } from './serve';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
export const FEATURED_CACHE_MS = 60 * 1000;
/** How many of the ranked list are read for the automatic pick */
const AUTO_CANDIDATES = 50;
/**
 * How many of them are read before a guest's pick: one round of reads (mapVideoReads). A guest gets one of the
 * best FEATURED_ROTATION_POOL that qualify, so when that many are among these, the rest can't change the pick.
 */
const FIRST_CANDIDATES = 16;
/** R4: watched = finished (≥ 90 %), or at least half of it in the last 30 days */
const WATCHED_HALF_PERCENT = 50;
const WATCHED_HALF_DAYS = 30;

export interface FeaturedPinRow {
	id: string;
	surface: FeaturedSurface;
	video_id: string;
	audience: FeaturedAudience;
	language: FeaturedLanguage;
	priority: number;
	starts_at: number | null;
	ends_at: number | null;
	created_at: number;
	/** Last change (the admin's live status: "Updating Home…" until the caches catch up) */
	updated_at?: number;
}

export interface FeaturedConfig {
	modes: Record<FeaturedSurface, FeaturedMode>;
	/** Pins not removed and not past their end */
	pins: FeaturedPinRow[];
	never: Set<string>;
}

interface Stmt {
	bind(...values: unknown[]): Stmt;
	all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	run(): Promise<{ meta?: { changes?: number } }>;
}
interface Db {
	prepare(sql: string): Stmt;
}

export interface FeaturedEnv {
	SEARCH_DB?: unknown;
	NOTIFICATIONS_DB?: unknown;
	videos: R2Bucket;
	channels?: R2Bucket;
	profiles?: R2Bucket;
	watch_history?: R2Bucket;
}

/** The viewer a featured video is resolved for. */
export interface FeaturedViewer {
	/** Populated from the validated request context. */
	actingChannelId?: string;
	userId: string | null;
	language: 'en' | 'ar';
	/** Videos this viewer is not interested in: never featured to them, pinned or not (lib/notInterested.ts) */
	hidden?: ReadonlySet<string>;
}

export interface FeaturedResult {
	surface: FeaturedSurface;
	mode: FeaturedMode;
	source: FeaturedSource;
	fallback: boolean;
	pinId: string | null;
	/** With the channel name stored on it: the caller reads the current one for the video it shows (withChannelNames) */
	video: VideoObject | null;
}

const DEFAULT_CONFIG = (): FeaturedConfig => ({ modes: { home: 'automatic', explore: 'automatic' }, pins: [], never: new Set() });

const cached = perTenant<{ at: number; config: FeaturedConfig } | null>(() => null);

export function resetFeaturedCacheForTests(): void {
	cached.value = null;
	autoCache.clear();
}

/** The surfaces' modes, live pins and the never list as stored now. Throws when they can't be read. */
export async function readFeaturedConfig(env: { SEARCH_DB?: unknown }, now: number): Promise<FeaturedConfig> {
	const db = env.SEARCH_DB as Db;
	const [modes, pins, never] = await Promise.all([
		db.prepare('SELECT surface, mode FROM featured_settings').all<{ surface: FeaturedSurface; mode: FeaturedMode }>(),
		db
			.prepare(
				'SELECT id, surface, video_id, audience, language, priority, starts_at, ends_at, created_at, updated_at FROM featured_pins WHERE deleted_at IS NULL AND (ends_at IS NULL OR ends_at > ?) ORDER BY surface, priority DESC, created_at DESC',
			)
			.bind(now)
			.all<FeaturedPinRow>(),
		db.prepare('SELECT video_id FROM featured_never').all<{ video_id: string }>(),
	]);
	const config = DEFAULT_CONFIG();
	for (const m of modes.results ?? []) {
		if ((FEATURED_SURFACES as readonly string[]).includes(m.surface) && (m.mode === 'manual' || m.mode === 'automatic')) config.modes[m.surface] = m.mode;
	}
	config.pins = (pins.results ?? []).map((p) => ({ ...p, priority: Number(p.priority), starts_at: p.starts_at === null ? null : Number(p.starts_at), ends_at: p.ends_at === null ? null : Number(p.ends_at), created_at: Number(p.created_at), updated_at: p.updated_at === undefined || p.updated_at === null ? Number(p.created_at) : Number(p.updated_at) }));
	config.never = new Set((never.results ?? []).map((r) => r.video_id));
	return config;
}

/** The same, cached 60 s; fails soft (Automatic, no pins) before migration 0145. */
export async function loadFeaturedConfig(env: { SEARCH_DB?: unknown }, now = Date.now(), fresh = false): Promise<FeaturedConfig> {
	if (!fresh && cached.value && now - cached.value.at < FEATURED_CACHE_MS) return cached.value.config;
	if (!env.SEARCH_DB) return DEFAULT_CONFIG();
	try {
		const config = await readFeaturedConfig(env, now);
		if (!fresh) cached.value = { at: now, config };
		return config;
	} catch (error) {
		logger.warn('[Featured] Config unavailable; Automatic with no pins', { error: error instanceof Error ? error.message : String(error) });
		return DEFAULT_CONFIG();
	}
}

/** Pure: the pin's schedule covers now. */
export function pinActive(pin: Pick<FeaturedPinRow, 'starts_at' | 'ends_at'>, now: number): boolean {
	return (pin.starts_at === null || pin.starts_at <= now) && (pin.ends_at === null || pin.ends_at > now);
}

/** Pure: the pin is meant for this viewer (F4). Guests count as not subscribed. */
export function pinMatches(
	pin: Pick<FeaturedPinRow, 'audience' | 'language'>,
	viewer: { signedIn: boolean; language: 'en' | 'ar'; subscribed: boolean },
): boolean {
	if (pin.language !== 'any' && pin.language !== viewer.language) return false;
	switch (pin.audience) {
		case 'everyone':
			return true;
		case 'guests':
			return !viewer.signedIn;
		case 'signed_in':
			return viewer.signedIn;
		case 'subscribers':
			return viewer.signedIn && viewer.subscribed;
		case 'not_subscribed':
			return !viewer.subscribed;
		default:
			return false;
	}
}

/** Pure: pins in the order they win (F11: highest priority, then the newest). */
export function orderPins<T extends Pick<FeaturedPinRow, 'priority' | 'created_at' | 'id'>>(pins: readonly T[]): T[] {
	return [...pins].sort((a, b) => b.priority - a.priority || b.created_at - a.created_at || a.id.localeCompare(b.id));
}

/** A viewer as the pin pick sees them: signed in or not, their interface language, and their subscriptions. */
export interface PinPickViewer {
	signedIn: boolean;
	language: 'en' | 'ar';
	isSubscribed: (channelId: string) => boolean | Promise<boolean>;
}

/** Pure: the surface's pins that are live now (scheduled ones not yet), in the order they win. */
export function livePins<T extends FeaturedPinRow>(pins: readonly T[], surface: FeaturedSurface, now: number): T[] {
	return orderPins(pins.filter((p) => p.surface === surface && pinActive(p, now)));
}

/**
 * The pin one viewer sees on a surface (§3.2): the first live pin, in winning order, whose video is
 * public and that targets the viewer. Watched or not, a pin is the featured video for the viewers it
 * targets, and the surface's Manual/Automatic mode never hides it (owner, 2026-12-10).
 *
 * The site (resolveFeatured) and the admin's per-pin live status (pinStatus.ts) both call this, so
 * what the admin page says is what viewers get.
 */
export async function pickFeaturedPin<T extends FeaturedPinRow>(
	pins: readonly T[],
	surface: FeaturedSurface,
	viewer: PinPickViewer,
	readVideo: (id: string) => Promise<VideoObject | null>,
	now: number,
): Promise<{ pin: T; video: VideoObject } | null> {
	for (const pin of livePins(pins, surface, now)) {
		if (pin.language !== 'any' && pin.language !== viewer.language) continue;
		const video = await readVideo(pin.video_id);
		if (!video) continue; // unavailable: skipped at once (§3.3)
		const needsSubs = pin.audience === 'subscribers' || pin.audience === 'not_subscribed';
		const subscribed = needsSubs && viewer.signedIn && video.channelId ? await viewer.isSubscribed(video.channelId) : false;
		if (!pinMatches(pin, { signedIn: viewer.signedIn, language: viewer.language, subscribed })) continue;
		return { pin, video };
	}
	return null;
}

/** When the video reached the platform or was released, whichever is later (an import keeps its old original date). */
function arrivedAt(video: VideoObject): number {
	const v = video as VideoObject & { publishedAt?: string; dateCreated?: string };
	const times = [v.publishedAt, v.dateCreated].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
	return times.length ? Math.max(...times) : 0;
}

/** Pure: a video the automatic pick may show (§3.4, F7, F8, F9). */
export function autoEligible(video: VideoObject, never: ReadonlySet<string>, now: number, maxAgeDays: number): boolean {
	const v = video as VideoObject & { width?: number | null; height?: number | null; duration?: number | null; thumbnailUrl?: string };
	if (!v.id || never.has(v.id) || !isVideoPubliclyVisible(v as never)) return false;
	if (isShortOrFlag(v as never)) return false;
	if (v.width && v.height && v.height >= v.width) return false;
	if (!(Number(v.duration) >= FEATURED_MIN_DURATION_S)) return false;
	if (!v.thumbnailUrl) return false;
	return now - arrivedAt(video) <= maxAgeDays * DAY_MS;
}

/** Pure: 32-bit FNV-1a, for the seeded shuffle. */
function fnv(text: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h;
}

/** The 6-hour bucket the rotation uses (F3). */
export const rotationBucket = (now: number) => Math.floor(now / (FEATURED_ROTATION_HOURS * HOUR_MS));

/**
 * Pure: the top 5 in a seeded order that changes every 6 hours (F3). Everyone in a segment gets
 * the same order, so guests share a cache entry; a signed-in viewer takes the next one once they
 * watched the first.
 */
export function rotationOrder<T extends { id: string }>(ranked: readonly T[], seed: string): T[] {
	return ranked.slice(0, FEATURED_ROTATION_POOL).sort((a, b) => fnv(`${seed}:${a.id}`) - fnv(`${seed}:${b.id}`) || a.id.localeCompare(b.id));
}

/** R4 on one video for one viewer: finished (F2) and watched. */
export async function watchStateOf(env: FeaturedEnv, userId: string, videoId: string, now: number): Promise<{ finished: boolean; watched: boolean }> {
	try {
		const object = await env.watch_history?.get(`${userId}:${videoId}`);
		if (!object) return { finished: false, watched: false };
		const entry = await object.json<{ percentageWatched?: number; completed?: boolean; lastWatchedAt?: string }>();
		const percent = Number(entry.percentageWatched) || 0;
		const finished = entry.completed === true || percent >= FEATURED_FINISHED_PERCENT;
		const recent = entry.lastWatchedAt ? now - Date.parse(entry.lastWatchedAt) <= WATCHED_HALF_DAYS * DAY_MS : false;
		return { finished, watched: finished || (percent >= WATCHED_HALF_PERCENT && recent) };
	} catch {
		return { finished: false, watched: false };
	}
}

interface Ranked {
	at: number;
	entries: RailEntry[];
	/** Positions whose videos are not read yet, after a guest's pick from the first ones */
	unread: RailRow[];
}
const autoCache = tenantMap<string, Ranked>();

/** Work to do once the viewer has their answer. */
export type AfterAnswer = (work: () => Promise<unknown>) => void;

/** The ranked candidates for a language ('top' rail, the viewer's language first), cached 60 s. */
async function rankedCandidates(env: FeaturedEnv, language: 'en' | 'ar', now: number, fresh: boolean, first?: number): Promise<{ ranked: Ranked; fromCache: boolean }> {
	const hit = autoCache.get(language);
	if (!fresh && hit && now - hit.at < FEATURED_CACHE_MS) return { ranked: hit, fromCache: true };
	const page = await railPage(env as never, { rail: 'top', scope: `lang:${language}`, limit: AUTO_CANDIDATES, featuredSignals: true, names: false, first }).catch(() => null);
	const ranked = { at: now, entries: page?.entries ?? [], unread: page?.unread ?? [] };
	if (!fresh) autoCache.set(language, ranked);
	return { ranked, fromCache: false };
}

/** The whole candidate list: what was read already and the rest, up to the same number as when all are read at once. */
async function readOn(env: FeaturedEnv, language: 'en' | 'ar', ranked: Ranked): Promise<Ranked> {
	if (!ranked.unread.length) return ranked;
	const rest = await railEntries(env, ranked.unread, true);
	const whole = { at: ranked.at, entries: [...ranked.entries, ...rest].slice(0, AUTO_CANDIDATES), unread: [] };
	if (autoCache.get(language) === ranked) autoCache.set(language, whole);
	return whole;
}

/** How many of the newest videos the last resort looks at: on the 'new' rail, or in the search index when it has none */
const NEWEST_CANDIDATES = 24;

export const isLandscape = (v: VideoObject): boolean => {
	const s = v as VideoObject & { width?: number | null; height?: number | null };
	return !isShortOrFlag(v as never) && !(s.width && s.height && s.height >= s.width);
};

/** How many of the newest are read before the others: nearly always one of these is the answer */
const FIRST_NEWEST = 4;

/** The last resort: the newest public landscape video, else the newest public one. */
async function newestFallback(env: FeaturedEnv, viewer: FeaturedViewer, never: ReadonlySet<string>): Promise<VideoObject | null> {
	const page = await railPage(env as never, { rail: 'new', scope: `lang:${viewer.language}`, limit: NEWEST_CANDIDATES, names: false, first: FIRST_NEWEST }).catch(() => null);
	const allowed = (entries: RailEntry[]) => entries.map((e) => e.video).filter((v) => !never.has(v.id) && (!viewer.actingChannelId || v.channelId !== viewer.actingChannelId));
	const first = page?.entries ?? [];
	const early = allowed(first).find(isLandscape);
	if (early) return early;
	const rest = page?.unread?.length ? await railEntries(env, page.unread) : [];
	const videos = allowed([...first, ...rest].slice(0, NEWEST_CANDIDATES));
	const picked = videos.find(isLandscape) ?? videos[0];
	if (picked) return picked;
	// No 'new' rail yet (a new environment before its first ranking run) or nothing on it: today's rule,
	// read from the search index, so the top of the page is never empty while any public video exists.
	return newestIndexed(env, viewer, never);
}

/** The newest public landscape video in the search index, the viewer's language first. */
async function newestIndexed(env: FeaturedEnv, viewer: FeaturedViewer, never: ReadonlySet<string>): Promise<VideoObject | null> {
	const db = env.SEARCH_DB as Db | undefined;
	if (!db) return null;
	let ids: string[];
	try {
		const { results = [] } = await db
			.prepare('SELECT id FROM search_videos WHERE visible = 1 AND is_short = 0 AND is_live = 0 AND (?1 IS NULL OR channel_id IS NOT ?1) ORDER BY (language = ?) DESC, created_at DESC LIMIT ?')
			.bind(viewer.actingChannelId ?? null, viewer.language, NEWEST_CANDIDATES)
			.all<{ id: string }>();
		ids = results.map((r) => r.id).filter((id) => !never.has(id));
	} catch (error) {
		logger.warn('[Featured] Newest indexed read failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
	for (const part of [ids.slice(0, FIRST_NEWEST), ids.slice(FIRST_NEWEST)]) {
		const videos = await mapVideoReads(part, (id) => readPublicVideo(env, id));
		const picked = videos.find((v) => v && isLandscape(v) && (!viewer.actingChannelId || v.channelId !== viewer.actingChannelId));
		if (picked) return picked;
	}
	return null;
}

export async function readPublicVideo(env: FeaturedEnv, id: string): Promise<VideoObject | null> {
	try {
		const object = await env.videos.get(id);
		if (!object) return null;
		const video = await object.json<VideoObject>();
		return isVideoPubliclyVisible(video as never) ? video : null;
	} catch {
		return null;
	}
}

interface ViewerState {
	historyOn: boolean;
	subscribed: (candidates: string[]) => Promise<ReadonlySet<string>>;
}

async function viewerState(env: FeaturedEnv, { userId, actingChannelId }: FeaturedViewer): Promise<ViewerState> {
	if (!userId) return NO_STATE;
	const profile = await env.profiles
		?.get(userId)
		.then((o) => (o ? o.json<{ watchHistoryPaused?: boolean; subscribedTo?: string[] }>() : null))
		.catch(() => null);
	let subs: Promise<ReadonlySet<string>> | null = null;
	return {
		historyOn: profile?.watchHistoryPaused !== true,
		subscribed: (candidates) => {
			if (actingChannelId) {
				return subscriptionsAsChannel(env.NOTIFICATIONS_DB as D1Database | undefined, actingChannelId, candidates, async id => {
					const channel = await env.channels?.get(id);
					return channel ? channel.json<ChannelWithLegacySubscriptions>() : null;
				}).catch(() => new Set<string>());
			}
			return (subs ??= subscribedChannelIds(env.NOTIFICATIONS_DB as never, userId, profile?.subscribedTo)
				.then((ids) => new Set(ids))
				.catch(() => new Set<string>()));
		},
	};
}

/** The automatic pick for a viewer (§3.4); null when nothing qualifies even in 30 days. */
export async function automaticPick(
	env: FeaturedEnv,
	config: FeaturedConfig,
	surface: FeaturedSurface,
	viewer: FeaturedViewer,
	state: ViewerState,
	now: number,
	fresh = false,
	afterAnswer?: AfterAnswer,
): Promise<VideoObject | null> {
	// Only a guest's pick depends on the first few alone, and only when the rest can be read after the answer:
	// a signed-in viewer who comes next needs them all and must not wait for them
	const few = viewer.userId === null && !fresh && !!afterAnswer;
	const candidates = await rankedCandidates(env, viewer.language, now, fresh, few ? FIRST_CANDIDATES : undefined);
	const { fromCache } = candidates;
	let { ranked } = candidates;
	const personal = viewer.userId !== null && state.historyOn;
	const watched = async (id: string) => (personal ? (await watchStateOf(env, viewer.userId!, id, now)).watched : false);
	// A warm automatic ranking can outlive a withdrawal. Re-read just the video about to win.
	const checked = new Map<string, VideoObject | null>();
	const current = async (v: VideoObject, maxAge: number) => {
		if (!fromCache) return v;
		if (!checked.has(v.id)) checked.set(v.id, await readPublicVideo(env, v.id));
		const video = checked.get(v.id);
		return video?.id === v.id && video.channelId === v.channelId && hdThumbnail(video) !== false && autoEligible(video, config.never, now, maxAge) ? video : null;
	};

	const eligibleWithin = (maxAge: number) =>
		ranked.entries.filter((entry) =>
			(!viewer.actingChannelId || entry.video.channelId !== viewer.actingChannelId) &&
			(entry.channelQuality === undefined || entry.channelQuality >= 0.5) &&
			entry.hdThumbnail !== false && autoEligible(entry.video, config.never, now, maxAge));
	const pickFrom = async (eligible: RailEntry[], maxAge: number): Promise<VideoObject | null> => {
		if (!eligible.length) return null;

		// F10: a fresh upload from a subscription, when it scores at least 80 % of the best
		if (personal) {
			const best = eligible[0].score;
			const fresh48 = eligible.filter(e => e.video.channelId && now - arrivedAt(e.video) <= FEATURED_SUBSCRIPTION_HOURS * HOUR_MS && e.score >= best * FEATURED_SUBSCRIPTION_SHARE);
			if (fresh48.length) {
				const subscribed = await state.subscribed(fresh48.map(e => e.video.channelId!));
				for (const e of fresh48) {
					if (!subscribed.has(e.video.channelId!) || await watched(e.video.id)) continue;
					const video = await current(e.video, maxAge);
					if (video && now - arrivedAt(video) <= FEATURED_SUBSCRIPTION_HOURS * HOUR_MS) return video;
				}
			}
		}

		const rotated = rotationOrder(eligible.map((e) => e.video), `${surface}:${viewer.language}:${rotationBucket(now)}`);
		const order = [...rotated, ...eligible.slice(FEATURED_ROTATION_POOL).map((e) => e.video)];
		for (const v of order) {
			if (await watched(v.id)) continue;
			const video = await current(v, maxAge);
			if (video) return video;
		}
		// All watched: keep the usual first public pick in the rotation.
		for (const v of order) {
			const video = await current(v, maxAge);
			if (video) return video;
		}
		return null;
	};

	if (ranked.unread.length) {
		const best = few ? eligibleWithin(FEATURED_MAX_AGE_DAYS) : [];
		const video = best.length >= FEATURED_ROTATION_POOL ? await pickFrom(best, FEATURED_MAX_AGE_DAYS) : null;
		if (video) {
			const begun = ranked;
			afterAnswer!(() => readOn(env, viewer.language, begun));
			return video;
		}
		// Too few qualify, or they were withdrawn since: decided over all candidates, as for everyone else
		ranked = await readOn(env, viewer.language, ranked);
	}
	for (const maxAge of [FEATURED_MAX_AGE_DAYS, FEATURED_FALLBACK_AGE_DAYS]) {
		const video = await pickFrom(eligibleWithin(maxAge), maxAge);
		if (video) return video;
	}
	return null;
}

/** What shows when no pin does: the automatic pick, else the newest. */
export async function pickUnpinned(
	env: FeaturedEnv,
	config: FeaturedConfig,
	surface: FeaturedSurface,
	viewer: FeaturedViewer,
	state: ViewerState,
	now: number,
	fresh?: boolean,
	afterAnswer?: AfterAnswer,
): Promise<{ source: 'automatic' | 'newest'; video: VideoObject | null }> {
	const auto = await automaticPick(env, config, surface, viewer, state, now, fresh, afterAnswer);
	if (auto) return { source: 'automatic', video: auto };
	return { source: 'newest', video: await newestFallback(env, viewer, config.never) };
}

/** When the ranked list this isolate holds for a language was read. */
export const rankedAt = (language: 'en' | 'ar'): number | undefined => autoCache.get(language)?.at;

/** A viewer with no history and no subscriptions: every guest. */
export const NO_STATE: ViewerState = { historyOn: false, subscribed: async () => new Set() };

/**
 * The featured video for one viewer on one surface (§3.2). `viewerOverride` lets the admin preview
 * resolve as a signed-in viewer with no subscriptions and no history.
 */
export async function resolveFeatured(
	env: FeaturedEnv,
	surface: FeaturedSurface,
	viewer: FeaturedViewer,
	options: { now?: number; fresh?: boolean; anonymousSignedIn?: boolean; afterAnswer?: AfterAnswer } = {},
): Promise<FeaturedResult> {
	const now = options.now ?? Date.now();
	const loaded = await loadFeaturedConfig(env, now, options.fresh);
	const hidden = viewer.hidden?.size ? viewer.hidden : null;
	const config = hidden ? { ...loaded, never: new Set([...loaded.never, ...hidden]) } : loaded;
	const mode = config.modes[surface];
	const signedIn = viewer.userId !== null || options.anonymousSignedIn === true;
	const state = options.anonymousSignedIn ? NO_STATE : await viewerState(env, viewer);

	// Every live pin counts, whatever the mode, watched or not (owner, 2026-12-10)
	const picked = await pickFeaturedPin(
		config.pins,
		surface,
		{ signedIn, language: viewer.language, isSubscribed: async (channelId) => (await state.subscribed([channelId])).has(channelId) },
		async (id) => (hidden?.has(id) ? null : readPublicVideo(env, id)),
		now,
	);
	if (picked) return { surface, mode, source: 'pin', fallback: false, pinId: picked.pin.id, video: picked.video };

	// Live pins, none for this viewer: the automatic pick stands in
	const fallback = livePins(config.pins, surface, now).length > 0;
	const unpinned = await pickUnpinned(env, config, surface, viewer, state, now, options.fresh, options.afterAnswer);
	return { surface, mode, fallback, pinId: null, ...unpinned };
}

/** The 10-minute check: a live pin whose video stopped being public is flagged to admins; old rows purged. */
export async function checkFeaturedPins(env: FeaturedEnv & ErrorReporterEnv, now = Date.now()): Promise<{ checked: number; unavailable: number; purged: number }> {
	const db = env.SEARCH_DB as Db | undefined;
	if (!db) return { checked: 0, unavailable: 0, purged: 0 };
	const endedCutoff = now - FEATURED_KEEP_DAYS * DAY_MS;
	let purged = 0;
	try {
		// Deleted pins stay restorable for the Retention window; ended pins are kept FEATURED_KEEP_DAYS
		// Each pin past the window it was deleted under (deleted_at is epoch ms here)
		const ranges = softDeleteDueRanges(now).map((r) => ({ from: r.from === null ? null : Date.parse(r.from), before: Date.parse(r.before) }));
		const deleted = ranges.map((r) => (r.from === null ? 'deleted_at < ?' : '(deleted_at >= ? AND deleted_at < ?)'));
		const result = await db
			.prepare(`DELETE FROM featured_pins WHERE ${[...deleted, 'ends_at < ?'].join(' OR ')}`)
			.bind(...ranges.flatMap((r) => (r.from === null ? [r.before] : [r.from, r.before])), endedCutoff)
			.run();
		purged = result?.meta?.changes ?? 0;
	} catch {
		return { checked: 0, unavailable: 0, purged: 0 }; // before migration 0145
	}
	try {
		const railPins = await db
			.prepare('DELETE FROM discovery_pins WHERE ends_at IS NOT NULL AND ends_at < ?')
			.bind(endedCutoff)
			.run();
		purged += railPins?.meta?.changes ?? 0;
	} catch (error) {
		logger.warn('[Featured] Could not purge expired rail pins', { error: error instanceof Error ? error.message : String(error) });
	}
	const config = await loadFeaturedConfig(env, now, true);
	let unavailable = 0;
	const live = config.pins.filter((p) => pinActive(p, now));
	for (const pin of live) {
		const key = `featured-pin-unavailable:${pin.id}`;
		if (await readPublicVideo(env, pin.video_id)) {
			resolveNeedsAction(env, undefined, key);
			continue;
		}
		unavailable++;
		reportNeedsAction('api-videos', env, undefined, {
			key,
			source: 'admin-job',
			title: 'A featured pin is skipped: its video is not public',
			message: `The ${pin.surface} featured pin for video ${pin.video_id} is skipped because the video is no longer public (private, in review, removed or still processing). It comes back on its own if the video is published again, until the pin's end time.`,
			itemType: 'video',
			itemId: pin.video_id,
			itemUrl: '/discovery/featured',
			extra: { pinId: pin.id, surface: pin.surface },
		});
	}
	return { checked: live.length, unavailable, purged };
}
