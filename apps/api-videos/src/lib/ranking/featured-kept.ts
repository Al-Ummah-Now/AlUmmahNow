/**
 * Which video is featured to guests, kept 60 s per surface, language and brand (docs/operations/page-speed.md).
 *
 * Only the choice is kept (an id), never the video or the answer. Every request reads the pins, the never list and the
 * chosen video's record as they are now, side by side: a pin that was added, changed, removed or ran out, or a video
 * that may no longer show, counts at once. A choice that fails its check is made again for that request.
 *
 * Signed-in viewers, and guests with a "Not interested" list, neither read nor fill it.
 */
import { FEATURED_FALLBACK_AGE_DAYS, perTenant, tenantMap, type FeaturedSurface, type VideoObject } from '@al-ummah/shared-types';
import { edgeCacheUrl, putEdgeCache, readEdgeCache } from '../edge-cache';
import { logger } from '../logger';
import {
	autoEligible,
	FEATURED_CACHE_MS,
	isLandscape,
	livePins,
	NO_STATE,
	pickFeaturedPin,
	pickUnpinned,
	rankedAt,
	readFeaturedConfig,
	readPublicVideo,
	resolveFeatured,
	rotationBucket,
	type AfterAnswer,
	type FeaturedConfig,
	type FeaturedEnv,
	type FeaturedResult,
} from './featured';
import { hdThumbnail } from './serve';

/** The last part of a choice's time: one request makes the next one after its answer, so a busy page never waits for it */
const RENEW_MS = 15_000;
/** A build that takes longer than this no longer holds the others up */
const BUILD_LEASE_MS = 15_000;
const WAIT_MS = 1_000;
const WAIT_STEP_MS = 20;

interface Kept {
	id: string;
	/** `pin`: only says which record to read ahead. The pins themselves decide */
	source: FeaturedResult['source'];
	channelId?: string;
	landscape: boolean;
	until: number;
}

const memory = tenantMap<string, Kept>();
const building = tenantMap<string, number>();
const renewing = perTenant(() => new Set<string>());

export function resetKeptFeaturedForTests(): void {
	memory.clear();
	building.clear();
	renewing.value.clear();
}

type Language = 'en' | 'ar';
interface Request {
	env: FeaturedEnv;
	surface: FeaturedSurface;
	language: Language;
	now: number;
	key: string;
	afterAnswer?: AfterAnswer;
}

const usable = (kept: Kept | null | undefined, now: number): kept is Kept =>
	!!kept && typeof kept.id === 'string' && kept.until > now && kept.until <= now + FEATURED_CACHE_MS;

async function readKept(key: string, now: number): Promise<Kept | null> {
	const own = memory.get(key);
	if (usable(own, now)) return own;
	const shared = await readEdgeCache<Kept>(key);
	if (!usable(shared, now)) return null;
	memory.set(key, shared);
	return shared;
}

function keep({ key, now, afterAnswer }: Request, source: Kept['source'], video: VideoObject, at: number): void {
	const kept: Kept = { id: video.id, source, channelId: video.channelId, landscape: isLandscape(video), until: at + FEATURED_CACHE_MS };
	if (kept.until <= now) return;
	// One entry for each surface and language: the rotation's earlier ones go
	if (memory.size > 32) memory.clear();
	memory.set(key, kept);
	afterAnswer?.(() => putEdgeCache(key, kept, Math.ceil((kept.until - now) / 1000)));
}

/** Whether the kept choice would still be made, by the video's record as it is now. */
function stands(kept: Kept, video: VideoObject | null, config: FeaturedConfig, now: number): video is VideoObject {
	if (!video || video.id !== kept.id || video.channelId !== kept.channelId || config.never.has(video.id)) return false;
	if (kept.source === 'automatic') return hdThumbnail(video) !== false && autoEligible(video, config.never, now, FEATURED_FALLBACK_AGE_DAYS);
	return kept.source === 'newest' && isLandscape(video) === kept.landscape;
}

async function build(request: Request, config: FeaturedConfig, fresh = false) {
	const { env, surface, language, now, afterAnswer } = request;
	const picked = await pickUnpinned(env, config, surface, { userId: null, language }, NO_STATE, now, fresh, afterAnswer);
	// As old as the ranked list it came from
	if (picked.video) keep(request, picked.source, picked.video, fresh ? now : Math.min(now, rankedAt(language) ?? now));
	return picked;
}

/** Another request of this isolate is choosing: its choice, or null when it made none in time. */
async function choiceOfAnother(key: string, failed: Kept | null): Promise<Kept | null> {
	const deadline = Date.now() + WAIT_MS;
	while (building.has(key) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
	const kept = memory.get(key);
	// The value is taken, never the other request's promise: Workers refuses that
	return kept && kept !== failed ? kept : null;
}

function renewLater(request: Request, kept: Kept): void {
	const { key, now, afterAnswer } = request;
	const running = renewing.value;
	if (!afterAnswer || kept.until - now > RENEW_MS || running.has(key)) return;
	running.add(key);
	afterAnswer(async () => {
		const at = Date.now();
		const puts: (() => Promise<unknown>)[] = [];
		try {
			const shared = await readEdgeCache<Kept>(key);
			if (usable(shared, at) && shared.until > kept.until) memory.set(key, shared);
			else await build({ ...request, now: at, afterAnswer: (work) => void puts.push(work) }, await readFeaturedConfig(request.env, at), true);
			await Promise.all(puts.map((put) => put()));
		} finally {
			running.delete(key);
		}
	});
}

/** The featured video for a guest: resolveFeatured's answer, with the choice kept. */
export async function guestFeatured(
	env: FeaturedEnv,
	surface: FeaturedSurface,
	language: Language,
	requestUrl: string,
	options: { now?: number; afterAnswer?: AfterAnswer } = {},
): Promise<FeaturedResult> {
	const now = options.now ?? Date.now();
	const plain = () => resolveFeatured(env, surface, { userId: null, language }, { now, afterAnswer: options.afterAnswer });
	if (!env.SEARCH_DB) return plain();
	const key = edgeCacheUrl(requestUrl, `discovery-featured/v1/${surface}/${language}/${rotationBucket(now)}`);
	const request: Request = { env, surface, language, now, key, afterAnswer: options.afterAnswer };
	const kept = await readKept(key, now);

	const reads = new Map<string, Promise<VideoObject | null>>();
	const read = (id: string) => {
		if (!reads.has(id)) reads.set(id, readPublicVideo(env, id));
		return reads.get(id)!;
	};
	const [config] = await Promise.all([
		readFeaturedConfig(env, now).catch((error) => {
			logger.warn('[Featured] Pins unavailable; nothing kept is used', { error: error instanceof Error ? error.message : String(error) });
			return null;
		}),
		kept ? read(kept.id) : null,
	]);
	if (!config) return plain();

	const mode = config.modes[surface];
	const pinned = await pickFeaturedPin(config.pins, surface, { signedIn: false, language, isSubscribed: () => false }, read, now);
	if (pinned) {
		if (kept?.id !== pinned.video.id || kept.source !== 'pin') keep(request, 'pin', pinned.video, now);
		return { surface, mode, source: 'pin', fallback: false, pinId: pinned.pin.id, video: pinned.video };
	}
	const fallback = livePins(config.pins, surface, now).length > 0;
	const answer = (source: FeaturedResult['source'], video: VideoObject | null): FeaturedResult => ({ surface, mode, source, fallback, pinId: null, video });

	if (kept) {
		const video = await read(kept.id);
		if (stands(kept, video, config, now)) {
			renewLater(request, kept);
			return answer(kept.source, video);
		}
	}
	if ((building.get(key) ?? 0) > now) {
		const other = await choiceOfAnother(key, kept);
		const video = other && (await read(other.id));
		if (other && stands(other, video, config, now)) return answer(other.source, video);
		const own = await pickUnpinned(env, config, surface, { userId: null, language }, NO_STATE, now, false, options.afterAnswer);
		return answer(own.source, own.video);
	}
	const lease = now + BUILD_LEASE_MS;
	building.set(key, lease);
	try {
		const picked = await build(request, config);
		return answer(picked.source, picked.video);
	} finally {
		if (building.get(key) === lease) building.delete(key);
	}
}
