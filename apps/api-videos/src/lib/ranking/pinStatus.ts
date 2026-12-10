/**
 * Each pin's live status for the admin (videos admin › Discovery › Pins; wiki AUN-FEED-RANKING §4):
 * who sees it now, who sees another pin instead and why, or why nobody does. No silent states.
 *
 * It is computed with the code the site serves from, not a copy of its rules:
 *   - featured pins (the top video of Home and Explore): pickFeaturedPin, the function
 *     resolveFeatured calls for every viewer, run for each kind of viewer (guests, signed-in
 *     viewers, subscribers of the pinned video's channel) in English and Arabic. Since the owner's
 *     decision of 2026-12-10 a pin ignores watch history, so these model real viewers exactly;
 *   - slot pins on Home: the home snapshot the site serves (R2), shaped by materializeHomeResponse
 *     with the site's row length, so a pin a row does not show (row switched off, too few videos,
 *     past the row's end) says so;
 *   - slot pins on Explore's list and on category pages: the stored rail pages (railPage);
 *   - and the last ranking run's skipped pins (pinSkips) for why a ranking left one out.
 *
 * Caches: the site keeps the featured settings 60 s per worker and a guest's page 60 s, and the home
 * rows 60 s in memory and 60 s at the edge, so a change is "updating" for at most that long after it
 * is in place (`updatingUntil`).
 */
import { FEATURED_SURFACES, type DiscoveryPinSkip, type PinLiveStatus, type PinNotShowingReason, type PinSegment, type PinStatusReport, type PinStatusViewer, type PinWinReason, type VideoObject } from '@al-ummah/shared-types';
import { FEATURED_CACHE_MS, livePins, loadFeaturedConfig, pickFeaturedPin, pinMatches, readPublicVideo, type FeaturedEnv, type FeaturedPinRow } from './featured';
import { HOME_MEMORY_TTL_MS, HOME_RAIL_ID, HOME_SNAPSHOT_KEY, HOME_TTL, materializeHomeResponse, type HomeRailKey, type HomeSnapshot } from './homeCache';
import { discoveryJobs, readLastRun, type DiscoveryEnv, type RailId } from './job';
import { railPage } from './serve';
import { logger } from '../logger';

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
/** How far down Explore's list and a category page a pin is looked for (DISCOVERY_MAX_PIN_POSITION) */
const LIST_DEPTH = 24;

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
	const out: PinLiveStatus[] = [];
	for (const surface of FEATURED_SURFACES) {
		const pins = config.pins.filter((p) => p.surface === surface);
		const live = new Set(livePins(pins, surface, now).map((p) => p.id));
		for (const pin of pins) {
			const changedAt = Math.max(pin.updated_at ?? pin.created_at, pin.starts_at ?? 0);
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
				// The site's own pick, for a viewer of this kind (a subscriber: of this pin's channel only)
				const winner = await pickFeaturedPin(
					config.pins,
					surface,
					{ signedIn: segment.viewer !== 'guests', language: segment.language, isSubscribed: (channelId) => segment.viewer === 'subscribers' && channelId === video.channelId },
					readVideo,
					now,
				);
				if (winner?.pin.id === pin.id) base.showingTo.push(segment);
				else if (winner) base.beatenBy.push({ ...segment, pinId: winner.pin.id, why: winReason(winner.pin, pin) });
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
export function findOnHome(snapshot: HomeSnapshot, pin: Pick<SlotPinRow, 'rail' | 'kind' | 'target_id' | 'position'>, language: Language): SlotFind {
	const category = pin.rail.startsWith('category:') ? pin.rail.slice('category:'.length) : null;
	const key: HomeRailKey | null = category ? 'categories' : homeRowOf(pin.rail);
	if (!key || !snapshot.order.includes(key)) return { slot: null, reason: 'rail_off_home' };
	// The stored row (the viewer's language first, as the site picks it) says which video the pin placed
	const stored = snapshot.rails.filter((r) => r.key === key && (!category || r.category === category));
	const row = stored.find((r) => r.scope === `lang:${language}`) ?? stored.find((r) => r.scope === '') ?? stored[0];
	if (!row) return { slot: null, reason: category ? 'rail_off_home' : 'rail_hidden' };
	const videoId = pinnedVideoIn(row.entries, pin);
	if (!videoId) return { slot: null, reason: pin.position > SITE_HOME_LIMIT ? 'past_rail_end' : 'not_ranked' };
	const shown = materializeHomeResponse(snapshot, language, SITE_HOME_LIMIT).data.rails.find((r) => r.key === key && (!category || r.category === category));
	// Category rows: only the first few categories show on Home (not hidden: the category page has it)
	if (!shown) return { slot: null, reason: category ? 'rail_off_home' : 'rail_hidden' };
	const index = shown.data.findIndex((item) => item.id === videoId);
	if (index >= 0) return { slot: index + 1, reason: null };
	return { slot: null, reason: pin.position > SITE_HOME_LIMIT ? 'past_rail_end' : 'rail_hidden' };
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
	const database = env.SEARCH_DB as { prepare(sql: string): { bind(...v: unknown[]): { all<T>(): Promise<{ results?: T[] }> } } } | undefined;
	if (!database) return [];
	const { results: rows = [] } = await database
		.prepare('SELECT id, rail, kind, target_id, position, starts_at, ends_at, created_at, updated_at FROM discovery_pins WHERE ends_at IS NULL OR ends_at > ? ORDER BY rail, position, updated_at DESC')
		.bind(now)
		.all<SlotPinRow>();
	if (rows.length === 0) return [];
	const [lastRun, snapshot] = await Promise.all([readLastRun(env).catch(() => null), readSnapshot(env)]);
	const lastRunAt = lastRun ? Date.parse(lastRun.at) : 0;
	const skips = new Map<string, DiscoveryPinSkip>((lastRun?.pinSkips ?? []).filter((s) => s.pinId).map((s) => [s.pinId!, s]));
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
	const inList = async (rail: RailId, scope: string, row: SlotPinRow): Promise<SlotFind> => {
		const list = await listOf(rail, scope);
		const id = pinnedVideoIn(list, row);
		const hit = id ? list.find((e) => e.video.id === id) : undefined;
		return hit ? { slot: hit.position, reason: null } : { slot: null, reason: row.position > LIST_DEPTH ? 'past_rail_end' : 'not_ranked' };
	};
	// Pins that compete for one slot of one place: the newest change wins it, the others move down (loadPins order)
	const active = rows.filter((r) => r.starts_at === null || Number(r.starts_at) <= now);
	const slotWinner = new Map<string, SlotPinRow>();
	for (const r of active) {
		const key = `${r.rail}\u0000${Number(r.position)}`;
		const held = slotWinner.get(key);
		if (!held || Number(r.updated_at) > Number(held.updated_at)) slotWinner.set(key, r);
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
		const winner = slotWinner.get(`${row.rail}\u0000${Number(row.position)}`);
		const slots: { en: number | null; ar: number | null } = { en: null, ar: null };
		let reason: PinNotShowingReason | null = null;
		for (const language of LANGUAGES) {
			let found: SlotFind;
			if (row.rail === 'explore') found = await inList('top', `lang:${language}`, row);
			else {
				found = snapshot ? findOnHome(snapshot, row, language) : { slot: null, reason: 'not_ranked' };
				// A category pin shows on its category page too, whether or not Home shows the category
				if (found.slot === null && row.rail.startsWith('category:')) found = await inList('top', `cat:${row.rail.slice('category:'.length)}`, row);
			}
			slots[language] = found.slot;
			if (found.slot !== null) {
				for (const viewer of ['guests', 'signed_in', 'subscribers'] as PinStatusViewer[]) {
					base.showingTo.push({ viewer, language });
					if (winner && winner.id !== row.id) base.beatenBy.push({ viewer, language, pinId: winner.id, why: 'newest' });
				}
			} else reason ??= found.reason;
		}
		// The ranking run's own reason beats one read from the rows
		const skip = skips.get(row.id);
		if (skip && base.showingTo.length < 6) reason = skip.reason;
		const showing = base.showingTo.length > 0;
		const placedBy = ranking.finished.filter((t) => t >= changedAt).sort((a, b) => a - b)[0];
		const liveAt = placedBy === undefined ? null : placedBy + HOME_PROPAGATION_MS;
		const updating = showing && liveAt !== null && now < liveAt;
		out.push({
			...base,
			slots,
			kind: !showing ? 'not_showing' : updating ? 'updating' : base.showingTo.length < 6 ? 'partial' : 'showing',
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
