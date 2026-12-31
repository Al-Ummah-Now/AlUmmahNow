/**
 * Each pin's live status for the admin (videos admin › Discovery › Pins; wiki AUN-FEED-RANKING §4):
 * who sees it now, who sees another pin instead and why, or why nobody does. No silent states.
 *
 * Featured status uses the public resolver's priority, schedule, visibility and audience predicates.
 * Slot status compares the ranker's accepted placements with visibility-checked Home rows or
 * Explore's weekly trending list (unfiltered and with each content-language filter).
 *
 * Caches: the site keeps the featured settings 60 s per worker and a guest's page 60 s, and the home
 * rows 60 s in memory and 60 s at the edge, so a change is "updating" for at most that long after it
 * is in place (`updatingUntil`).
 */
import { FEATURED_SURFACES, type SearchDb, type PinLiveStatus, type PinNotShowingReason, type PinSegment, type PinStatusReport, type PinStatusViewer, type PinWinReason, type VideoObject } from '@al-ummah/shared-types';
import { FEATURED_CACHE_MS, livePins, loadFeaturedConfig, orderPins, pinMatches, readPublicVideo, type FeaturedEnv, type FeaturedPinRow } from './featured';
import { HOME_MEMORY_TTL_MS, HOME_RAIL_ID, HOME_SNAPSHOT_KEY, HOME_TTL, revalidateSnapshotForRequest, snapshotForViewers, type HomeApiResponse, type HomeRailKey, type HomeSnapshot } from './homeCache';
import { discoveryJobs, readLastRun, type DiscoveryEnv, type RailId } from './job';
import { railPage } from './serve';
import { logger } from '../logger';
import { viewerCategoriesOn } from '../viewer-categories';

const LANGUAGES = ['en', 'ar'] as const;
type Language = (typeof LANGUAGES)[number];

/** The site's guest cache for the featured video (endpoints/discovery/featured.ts: public, max-age=60) */
const FEATURED_PUBLIC_CACHE_MS = 60 * 1000;
/** A featured change is live everywhere this long after it is saved */
export const FEATURED_PROPAGATION_MS = FEATURED_CACHE_MS + FEATURED_PUBLIC_CACHE_MS;
/** A new home snapshot is served everywhere this long after it is written */
export const HOME_PROPAGATION_MS = HOME_MEMORY_TTL_MS + HOME_TTL * 1000;
/** How many videos a home row shows (apps/web lib/discovery/home-rails.ts HOME_RAIL_LIMIT) */
export const SITE_HOME_LIMIT = 12;
/** Videos in the public Explore weekly trending request */
const LIST_DEPTH = 12;

export interface SlotPinRow {
	id: string;
	rail: string;
	kind: 'video' | 'channel';
	target_id: string;
	position: number;
	starts_at: number | null;
	ends_at: number | null;
	created_at: number;
	updated_at: number;
}

type Env = DiscoveryEnv & FeaturedEnv;

const iso = (ms: number) => new Date(ms).toISOString();

/** Pure: who a featured pin targets, as segments (a subscriber segment needs the video's channel). */
export function featuredTargets(pin: Pick<FeaturedPinRow, 'audience' | 'language'>, hasChannel: boolean): PinSegment[] {
	const out: PinSegment[] = [];
	for (const language of LANGUAGES) {
		for (const viewer of ['guests', 'signed_in', 'subscribers'] as const) {
			if (viewer === 'subscribers' && !hasChannel) continue;
			if (pinMatches(pin, { signedIn: viewer !== 'guests', language, subscribed: viewer === 'subscribers' })) out.push({ viewer, language });
		}
	}
	return out;
}

/** Pure: why the winner beats a pin (F11 order: the one made to win, else the newest). */
export function winReason(winner: Pick<FeaturedPinRow, 'priority'>, loser: Pick<FeaturedPinRow, 'priority'>): PinWinReason {
	return winner.priority > loser.priority ? 'chosen' : 'newest';
}

/** Featured pins (live and scheduled) for both surfaces. */
export async function featuredPinStatuses(env: Env, now: number): Promise<PinLiveStatus[]> {
	const config = await loadFeaturedConfig(env, now, true);
	const videos = new Map<string, Promise<VideoObject | null>>();
	const readVideo = (id: string) => {
		let hit = videos.get(id);
		if (!hit) videos.set(id, (hit = readPublicVideo(env, id)));
		return hit;
	};
	const database = env.SEARCH_DB as SearchDb;
	const earliest = Math.min(now, ...config.pins.map(p => p.updated_at ?? p.created_at));
	const history = config.pins.length ? (await database.prepare(`
		SELECT *, MIN(COALESCE(ends_at, deleted_at), COALESCE(deleted_at, ends_at)) AS stopped
		FROM featured_pins WHERE (deleted_at IS NOT NULL OR ends_at <= ?)
		AND MIN(COALESCE(ends_at, deleted_at), COALESCE(deleted_at, ends_at)) BETWEEN ? AND ?
	`).bind(now, earliest, now).all<FeaturedPinRow & { stopped: number }>()).results ?? [] : [];
	const exposures = config.pins.length ? (await database.prepare(`
		SELECT value AS pinId, updated_at AS at FROM search_meta WHERE key GLOB 'featured:exposed:*' AND updated_at >= ?
	`).bind(earliest).all<{ pinId: string; at: number }>()).results ?? [] : [];
	const exposedAt = new Map(exposures.map(exposure => [exposure.pinId, exposure.at]));
	const out: PinLiveStatus[] = [];
	for (const surface of FEATURED_SURFACES) {
		const pins = config.pins.filter((p) => p.surface === surface);
		const ordered = livePins(pins, surface, now);
		const live = new Set(ordered.map(p => p.id));
		for (const pin of pins) {
			let changedAt = Math.max(pin.updated_at ?? pin.created_at, pin.starts_at ?? 0, exposedAt.get(pin.id) ?? 0);
			const base = { pinId: pin.id, source: 'featured' as const, showingTo: [] as PinSegment[], beatenBy: [] as PinLiveStatus['beatenBy'], reason: null as PinNotShowingReason | null, updatingUntil: null as string | null, liveSince: null as string | null };
			if (!live.has(pin.id)) {
				out.push({ ...base, kind: 'scheduled' });
				continue;
			}
			const video = await readVideo(pin.video_id);
			if (!video) {
				out.push({ ...base, kind: 'not_showing', reason: 'video_not_public' });
				continue;
			}
			const targets = featuredTargets(pin, !!video.channelId);
			if (targets.length === 0) {
				out.push({ ...base, kind: 'not_showing', reason: 'no_viewer' });
				continue;
			}
			for (const segment of targets) {
				// Each audience predicate constrains at most one channel. To reach a later
				// candidate, retain the subscription value that makes every earlier one miss.
				const signedIn = segment.viewer !== 'guests';
				const fixed = new Map<string, boolean>();
				if (video.channelId) fixed.set(video.channelId, segment.viewer === 'subscribers');
				const matches = (candidate: FeaturedPinRow, subscribed: boolean) =>
					pinMatches(candidate, { signedIn, subscribed, language: segment.language });
				for (const candidate of ordered) {
					const target = await readVideo(candidate.video_id);
					if (!target) continue;
					const channel = target.channelId;
					const known = !signedIn || !channel ? false : fixed.get(channel);
					const possibilities = known === undefined ? [false, true] : [known];
					const wins = possibilities.filter(value => matches(candidate, value));
					if (!wins.length) continue;
					if (candidate.id === pin.id) {
						base.showingTo.push(segment);
						for (const previous of history) {
							if (previous.surface !== surface || previous.stopped <= changedAt || previous.stopped <= (previous.starts_at ?? previous.created_at)) continue;
							if (orderPins([pin, previous])[0].id !== previous.id) continue;
							const priorVideo = await readVideo(previous.video_id);
							if (!priorVideo) continue;
							const value = !signedIn || !priorVideo.channelId ? false : fixed.get(priorVideo.channelId);
							if (value === undefined ? matches(previous, true) || matches(previous, false) : matches(previous, value)) changedAt = previous.stopped;
						}
					} else base.beatenBy.push({ ...segment, pinId: candidate.id, why: winReason(candidate, pin) });
					if (wins.length === possibilities.length) break;
					if (channel) fixed.set(channel, !wins[0]);
				}
			}
			const updating = now < changedAt + FEATURED_PROPAGATION_MS;
			const kind: PinLiveStatus['kind'] = base.showingTo.length === 0 ? 'not_showing' : updating ? 'updating' : base.beatenBy.length > 0 ? 'partial' : 'showing';
			out.push({
				...base,
				kind,
				reason: base.showingTo.length === 0 ? 'outranked' : null,
				updatingUntil: updating && base.showingTo.length > 0 ? iso(changedAt + FEATURED_PROPAGATION_MS) : null,
				liveSince: base.showingTo.length > 0 && !updating ? iso(changedAt + FEATURED_PROPAGATION_MS) : null,
			});
		}
	}
	return out;
}

/** Pure: the home row a slot pin place feeds, or null (Explore's list, a category). */
export function homeRowOf(place: string): Exclude<HomeRailKey, 'categories'> | null {
	for (const [key, rail] of Object.entries(HOME_RAIL_ID) as Array<[Exclude<HomeRailKey, 'categories'>, RailId]>) {
		if (place === key || (place === 'trending' && rail.startsWith('trending'))) return key;
	}
	return null;
}

interface SlotFind {
	slot: number | null;
	reason: PinNotShowingReason | null;
}

/** Pure: the video a slot pin put in a stored row (a channel pin: the channel's video the ranking pinned). */
export function pinnedVideoIn(entries: ReadonlyArray<{ video: Record<string, unknown>; reason: string }>, pin: Pick<SlotPinRow, 'kind' | 'target_id'>): string | null {
	const hit = entries.find((e) => e.reason === 'pinned' && (pin.kind === 'video' ? e.video.id === pin.target_id : e.video.channelId === pin.target_id));
	return hit && typeof hit.video.id === 'string' ? hit.video.id : null;
}

/** Pure: where a slot pin shows in one language's home rows (the site's own shaping of the snapshot). */
export function findOnHome(snapshot: HomeSnapshot, pin: Pick<SlotPinRow, 'rail' | 'kind' | 'target_id' | 'position'>, language: Language, body: HomeApiResponse, placedVideo?: string): SlotFind {
	const category = pin.rail.startsWith('category:') ? pin.rail.slice('category:'.length) : null;
	const key: HomeRailKey | null = category ? 'categories' : homeRowOf(pin.rail);
	if (!key || !snapshot.order.includes(key)) return { slot: null, reason: 'rail_off_home' };
	// The stored row (the viewer's language first, as the site picks it) says which video the pin placed
	const stored = snapshot.rails.filter((r) => r.key === key && (!category || r.category === category));
	const row = stored.find((r) => r.scope === `lang:${language}`) ?? stored.find((r) => r.scope === '') ?? stored[0];
	if (!row) return { slot: null, reason: category ? 'rail_off_home' : 'rail_hidden' };
	const videoId = placedVideo ?? pinnedVideoIn(row.entries, pin);
	if (!videoId) return { slot: null, reason: pin.position > SITE_HOME_LIMIT ? 'past_rail_end' : 'not_ranked' };
	const shown = body.data.rails.find((r) => r.key === key && (!category || r.category === category));
	// Only the first few visible categories have a Home row.
	if (!shown) return { slot: null, reason: category ? 'rail_off_home' : 'rail_hidden' };
	const index = shown.data.findIndex((item) => item.id === videoId);
	if (index >= 0) return { slot: index + 1, reason: null };
	const ranked = row.entries.find(entry => entry.video.id === videoId);
	return { slot: null, reason: (ranked?.position ?? pin.position) > SITE_HOME_LIMIT ? 'past_rail_end' : 'rail_hidden' };
}

async function readSnapshot(env: Env): Promise<HomeSnapshot | null> {
	try {
		const object = await env.global_settings?.get(HOME_SNAPSHOT_KEY);
		if (!object) return null;
		const parsed = JSON.parse(await object.text()) as HomeSnapshot;
		return parsed?.v === 1 && Array.isArray(parsed.rails) ? parsed : null;
	} catch (error) {
		logger.warn('[Discovery] Pin status: home snapshot unreadable', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Slot pins (live and scheduled): where each shows now, per language. */
export async function slotPinStatuses(env: Env, now: number, ranking: { active: boolean; finished: number[] }): Promise<PinLiveStatus[]> {
	const database = env.SEARCH_DB as SearchDb | undefined;
	if (!database) return [];
	const { results: rows = [] } = await database
		.prepare('SELECT id, rail, kind, target_id, position, starts_at, ends_at, created_at, updated_at FROM discovery_pins WHERE ends_at IS NULL OR ends_at > ? ORDER BY rail, position, updated_at DESC')
		.bind(now)
		.all<SlotPinRow>();
	if (rows.length === 0) return [];
	const [lastRun, stored, categories] = await Promise.all([readLastRun(env).catch(() => null), readSnapshot(env), viewerCategoriesOn(env)]);
	const snapshot = stored && snapshotForViewers(stored, categories);
	const lastRunAt = lastRun ? Date.parse(lastRun.at) : 0;
	const skips = new Map<string, PinNotShowingReason>();
	for (const skip of lastRun?.pinSkips ?? []) {
		for (const list of skip.rails) skips.set(`${skip.pinId}@${list}`, skip.reason);
	}
	const lists = new Map<string, Promise<Array<{ video: Record<string, unknown>; position: number; reason: string }>>>();
	const listOf = (rail: RailId, scope: string) => {
		const key = `${rail}@${scope}`;
		let hit = lists.get(key);
		if (!hit) {
			hit = railPage(env as never, { rail, scope, limit: LIST_DEPTH })
				.then((page) => (page?.entries ?? []).map((e) => ({ video: e.video as unknown as Record<string, unknown>, position: e.position, reason: e.reason })))
				.catch(() => []);
			lists.set(key, hit);
		}
		return hit;
	};
	const home = new Map<Language, HomeApiResponse>();
	if (snapshot && rows.some(row => row.rail !== 'explore')) {
		await Promise.all(LANGUAGES.map(async language => {
			const { body } = await revalidateSnapshotForRequest(env, snapshot, language, SITE_HOME_LIMIT, null, null);
			home.set(language, body);
		}));
	}

	const out: PinLiveStatus[] = [];
	for (const row of rows) {
		const changedAt = Math.max(Number(row.updated_at), row.starts_at === null ? 0 : Number(row.starts_at));
		const base = { pinId: row.id, source: 'slot' as const, showingTo: [] as PinSegment[], beatenBy: [] as PinLiveStatus['beatenBy'], reason: null as PinNotShowingReason | null, updatingUntil: null as string | null, liveSince: null as string | null };
		if (row.starts_at !== null && Number(row.starts_at) > now) {
			out.push({ ...base, kind: 'scheduled' });
			continue;
		}
		// Not ranked since the change: a run is on its way (rankSoon), or none was queued
		const pending = lastRunAt < changedAt;
		if (pending && ranking.active) {
			out.push({ ...base, kind: 'updating' });
			continue;
		}
		const slots: { en: number | null; ar: number | null } = { en: null, ar: null };
		let reason: PinNotShowingReason | null = null;
		let skipReason: PinNotShowingReason | null = null;
		const explore = row.rail === 'explore';
		const exploreSlots: { all: number | null; en: number | null; ar: number | null } = { all: null, en: null, ar: null };
		for (const language of (explore || row.rail === 'trending' ? ['all', ...LANGUAGES] as const : LANGUAGES)) {
			const category = row.rail.startsWith('category:') ? row.rail.slice(9) : null;
			const rail = explore ? 'trending:week' : category ? 'top' : HOME_RAIL_ID[homeRowOf(row.rail)!];
			const scope = language === 'all' ? '' : explore ? `only:${language}` : category ? `cat:${category}` : `lang:${language}`;
			const placements = lastRun?.placements?.[`${rail}@${scope}`];
			const placed = placements?.find(p => p.pinId === row.id);
			const skip = skips.get(`${row.id}@${scope ? rail + '@' + scope : rail}`);
			// The default list precedes its optional language filters.
			const competitionOnly = !explore && language === 'all';
			if (!competitionOnly) skipReason ??= skip ?? null;
			const winner = skip === 'duplicate'
				? placements?.find(p => p.videoId === row.target_id)
				: placed && placements?.find(p => p.position === placed.position);
			if (competitionOnly && (!winner || !rows.some(pin => pin.id === winner.pinId && pin.rail === 'explore'))) continue;
			let winnerVisible = false;
			let found: SlotFind = { slot: null, reason: 'not_ranked' };
			if (explore || competitionOnly) {
				const list = await listOf(rail, scope);
				const id = lastRun?.placements ? placed?.videoId : pinnedVideoIn(list, row);
				winnerVisible = list.some(e => e.reason === 'pinned' && e.video.id === winner?.videoId);
				const index = list.findIndex(entry => entry.video.id === id && entry.reason === 'pinned');
				found = { slot: index < 0 ? null : index + 1, reason: placed && index < 0 ? 'past_rail_end' : null };
				if (explore) exploreSlots[language] = found.slot;
			} else if (language !== 'all' && snapshot && home.has(language)) {
				found = findOnHome(snapshot, row, language, home.get(language)!, placed?.videoId);
				if (lastRun?.placements && !placed && found.slot !== null) found = { slot: null, reason: 'not_ranked' };
				const winnerRow = winner && rows.find(r => r.id === winner.pinId);
				if (winnerRow && winnerRow.id !== row.id && winner) {
					winnerVisible = findOnHome(snapshot, winnerRow, language, home.get(language)!, winner.videoId).slot !== null;
				}
				slots[language] = found.slot;
			}
			const languages = explore || language === 'all' ? LANGUAGES : [language];
			for (const lang of languages) {
				for (const viewer of ['guests', 'signed_in', 'subscribers'] as PinStatusViewer[]) {
					if (!competitionOnly && found.slot !== null && !base.showingTo.some(s => s.viewer === viewer && s.language === lang)) base.showingTo.push({ viewer, language: lang });
					if (winnerVisible && winner && winner.pinId !== row.id && !base.beatenBy.some(b => b.pinId === winner.pinId && b.viewer === viewer && b.language === lang)) {
						base.beatenBy.push({ viewer, language: lang, pinId: winner.pinId, why: 'newest' });
					}
				}
			}
			if (!competitionOnly && found.slot === null) reason ??= found.reason ?? 'not_ranked';
		}
		// The ranking run's own reason beats one read from the rows
		if (skipReason && base.showingTo.length < 6) reason = skipReason;
		const showing = base.showingTo.length > 0;
		if (!showing && row.kind === 'video' && !pending && !skipReason && !(await readPublicVideo(env, row.target_id))) reason = 'video_not_public';
		const placedBy = ranking.finished.filter((t) => t >= changedAt).sort((a, b) => a - b)[0];
		const liveAt = placedBy === undefined ? null : placedBy + HOME_PROPAGATION_MS;
		const updating = showing && liveAt !== null && now < liveAt;
		out.push({
			...base,
			...(explore ? { exploreSlots } : { slots }),
			kind: !showing ? 'not_showing' : updating ? 'updating' : base.showingTo.length < 6 || (explore && Object.values(exploreSlots).includes(null)) ? 'partial' : 'showing',
			reason: showing && base.showingTo.length === 6 ? null : !showing && pending ? 'not_ranked' : reason,
			updatingUntil: updating ? iso(liveAt!) : null,
			liveSince: showing && !updating ? iso(liveAt ?? changedAt) : null,
		});
	}
	return out;
}

/** Every pin's status now (GET /internal/discovery/pins/status). */
export async function pinStatusReport(env: Env, now = Date.now()): Promise<PinStatusReport> {
	const jobs = await discoveryJobs(env, 10).catch(() => []);
	const active = jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'retrying');
	const finished = jobs.filter((j) => j.status === 'succeeded' && j.finishedAt).map((j) => Date.parse(j.finishedAt!));
	const [featured, slots] = await Promise.all([featuredPinStatuses(env, now), slotPinStatuses(env, now, { active, finished })]);
	return { at: iso(now), pins: [...featured, ...slots], ranking: active };
}
