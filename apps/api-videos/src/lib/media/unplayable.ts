/**
 * Unplayable video manifest verification and recovery.
 *
 * When a player exhausts every ready source of a video with `manifest_4xx`
 * (GET /api/videos/:id/playback?exclude=<provider>&reason=manifest_4xx), we never
 * trust the client report blindly and never warn on every play:
 *
 * 1. Deduplicated per (videoId, provider) in isolate memory and the colo edge cache
 *    so repeated plays never hammer the CDN or spam logs.
 * 2. Builds a fresh signed manifest URL server-side and probes it (HEAD, 5 s timeout).
 *    - 2xx: the manifest is actually playable (stale client URL, blocked client, or
 *      spoofed report) -> nothing flagged.
 *    - 5xx / network error: transient vendor/network issue (handled by provider health),
 *      not missing media -> nothing flagged.
 *    - 4xx: confirmed unplayable manifest.
 *      * If Bunny answered 404 on a legacy record with no explicit `bunnyLibraryId`,
 *        we check whether another configured Bunny library serves the manifest (2xx)
 *        and repair `bunnyLibraryId` on the record when found.
 *      * Otherwise we raise one deduplicated needs-action item on the admin Errors page
 *        (`media-unplayable:<videoId>`) with Retry (`POST /internal/media/playback/check`).
 * 3. Retry (`checkAndRecoverUnplayableVideo`): re-checks current playback sources,
 *    repairs a missing Bunny library link if found, queues an R2 transcode when a kept
 *    original exists, resolves the item once playable, or keeps it open with the reason.
 */
import {
	MEDIA_PROVIDER_IDS,
	reportNeedsAction,
	resolveNeedsAction,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type MediaProviderId,
} from '@al-ummah/shared-types';
import { bunnyDirectoryToken, signedBunnyUrl, tokenExpiry } from '../bunny-signing';
import { bunnyHostOf, bunnyLibraries, bunnyLibraryForVideo, type BunnyLibrariesEnv, type BunnyLibrary } from '../bunny/libraries';
import { deleteEdgeCache, edgeCacheUrl, putEdgeCache, readEdgeCache } from '../edge-cache';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { hasKeptOriginal } from './backfill/estimate';
import { choosePlayback, type PlaybackEnv } from './playback';
import { bunnyRef, provider } from './providers';
import { storedRef, type ProviderVideo } from './providers/types';
import { enqueueTranscode, type MediaEnv } from './r2-delivery';

/** Admin-api Retry path (registered in apps/admin-api/src/lib/errors-actions.ts). */
export const UNPLAYABLE_RETRY_PATH = '/internal/media/playback/check';
export const unplayableNeedsActionKey = (videoId: string) => `media-unplayable:${videoId}`;

const PROBE_TIMEOUT_MS = 5_000;
const UNPLAYABLE_TTL_S = 60 * 60; // 1 hour
const PLAYABLE_TTL_S = 15 * 60; // 15 minutes
const TRANSIENT_TTL_S = 2 * 60; // 2 minutes
const CACHE_MAX = 2_000;

interface CachedProbe {
	outcome: 'playable' | 'unplayable' | 'transient';
	status: number | null;
	expiresAt: number;
}

const isolateCache = new Map<string, CachedProbe>();

/** For unit tests */
export function clearUnplayableCache(): void {
	isolateCache.clear();
}

export type UnplayableEnv = PlaybackEnv &
	MediaEnv &
	ErrorReporterEnv &
	BunnyLibrariesEnv & {
		VIDEOS_API_URL?: string;
	};

type StoredVideo = ProviderVideo & {
	isDeleted?: boolean;
	dateModified?: string;
};

export interface ManifestProbeResult {
	ok: boolean;
	status: number | null;
	error?: string;
}

export type UnplayableCheckOutcome =
	| { outcome: 'cached'; cached: CachedProbe['outcome'] }
	| { outcome: 'playable'; provider: MediaProviderId; status: number }
	| { outcome: 'repaired'; provider: 'bunny'; libraryId: number }
	| { outcome: 'unplayable'; provider: MediaProviderId; status: number; libraryId?: number }
	| { outcome: 'transient'; provider: MediaProviderId; status: number | null; error?: string }
	| { outcome: 'skipped'; reason: string };

export type UnplayableRetryResult =
	| { status: 'not_found' }
	| { status: 'playable'; provider: MediaProviderId }
	| { status: 'repaired'; provider: 'bunny'; libraryId: number }
	| { status: 'transcode_queued'; jobId: string }
	| { status: 'unplayable'; provider?: MediaProviderId; httpStatus?: number | null; reason: string };

function cacheKey(videoId: string, providerId: MediaProviderId): string {
	return `${videoId}:${providerId}`;
}

function coloKey(env: Pick<UnplayableEnv, 'VIDEOS_API_URL'>, videoId: string, providerId: MediaProviderId): string | null {
	return env.VIDEOS_API_URL ? edgeCacheUrl(env.VIDEOS_API_URL, `media/unplayable/${encodeURIComponent(videoId)}/${providerId}`) : null;
}

function setIsolateCache(key: string, entry: CachedProbe): void {
	if (isolateCache.size >= CACHE_MAX && !isolateCache.has(key)) {
		isolateCache.delete(isolateCache.keys().next().value!);
	}
	isolateCache.set(key, entry);
}

async function readCached(env: Pick<UnplayableEnv, 'VIDEOS_API_URL'>, videoId: string, providerId: MediaProviderId, now: number): Promise<CachedProbe | null> {
	const key = cacheKey(videoId, providerId);
	const local = isolateCache.get(key);
	if (local) {
		if (now < local.expiresAt) return local;
		isolateCache.delete(key);
	}
	const colo = coloKey(env, videoId, providerId);
	if (!colo) return null;
	const shared = await readEdgeCache<CachedProbe>(colo);
	if (shared && now < shared.expiresAt) {
		setIsolateCache(key, shared);
		return shared;
	}
	return null;
}

async function writeCached(
	env: Pick<UnplayableEnv, 'VIDEOS_API_URL'>,
	videoId: string,
	providerId: MediaProviderId,
	outcome: CachedProbe['outcome'],
	status: number | null,
	ttlSeconds: number,
	now: number,
): Promise<void> {
	const entry: CachedProbe = { outcome, status, expiresAt: now + ttlSeconds * 1000 };
	setIsolateCache(cacheKey(videoId, providerId), entry);
	const colo = coloKey(env, videoId, providerId);
	if (colo) await putEdgeCache(colo, entry, ttlSeconds);
}

function clearCachedForVideo(env: Pick<UnplayableEnv, 'VIDEOS_API_URL'>, videoId: string, ctx?: ExecutionContextLike): void {
	const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : null;
	for (const id of MEDIA_PROVIDER_IDS) {
		isolateCache.delete(cacheKey(videoId, id));
		const colo = coloKey(env, videoId, id);
		if (colo) deleteEdgeCache(colo, waitUntil);
	}
}

/** Probe a manifest URL with HEAD (falling back to a 1-byte Range GET on 405). Never throws. */
export async function probeManifest(url: string, fetchImpl: typeof fetch = fetch): Promise<ManifestProbeResult> {
	try {
		let res = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		if (res.status === 405) {
			await res.body?.cancel().catch(() => undefined);
			res = await fetchImpl(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		}
		await res.body?.cancel().catch(() => undefined);
		return { ok: res.status >= 200 && res.status < 400, status: res.status };
	} catch (error) {
		return { ok: false, status: null, error: error instanceof Error ? error.message : String(error) };
	}
}

async function bunnyManifestUrl(env: BunnyLibrariesEnv, library: BunnyLibrary, ref: string, nowSeconds?: number): Promise<string | null> {
	if (!library.host) return null;
	const sign = env.BUNNY_SIGN_URLS === 'true' && !!library.tokenKey;
	if (!sign) return `https://${library.host}/${ref}/playlist.m3u8`;
	const expires = tokenExpiry(nowSeconds);
	return signedBunnyUrl(library.host, ref, 'playlist.m3u8', await bunnyDirectoryToken(library.tokenKey, ref, expires), expires);
}

/**
 * When a legacy record has no explicit `bunnyLibraryId` and its guessed library returned 404,
 * check if another configured Bunny library serves the manifest (2xx) and repair `bunnyLibraryId`.
 */
async function tryRepairBunnyLibrary(
	env: UnplayableEnv,
	ctx: ExecutionContextLike | undefined,
	video: StoredVideo,
	failedLibraryId: number,
	fetchImpl: typeof fetch,
	nowSeconds?: number,
): Promise<number | null> {
	if (video.bunnyLibraryId != null || storedRef(video, 'bunny')?.libraryId != null || bunnyHostOf(video.playUrl) || bunnyHostOf(video.thumbnailUrl)) return null;
	const ref = bunnyRef(video);
	if (!ref) return null;
	const libraries = await bunnyLibraries(env);
	for (const candidate of libraries) {
		if (candidate.libraryId === failedLibraryId || !candidate.host) continue;
		const url = await bunnyManifestUrl(env, candidate, ref, nowSeconds);
		if (!url) continue;
		const probe = await probeManifest(url, fetchImpl);
		if (!probe.ok) continue;
		if (env.videos) {
			const repo = new R2Repository<StoredVideo>(env.videos);
			await repo.updateObject(video.id, (current) => {
				if (current.bunnyLibraryId != null || storedRef(current, 'bunny')?.libraryId != null) return false;
				current.bunnyLibraryId = candidate.libraryId;
				current.dateModified = new Date().toISOString();
				return true;
			});
		}
		clearCachedForVideo(env, video.id, ctx);
		resolveNeedsAction(env, ctx, unplayableNeedsActionKey(video.id), fetchImpl);
		logger.info('[Media] Repaired missing Bunny libraryId from verified manifest', {
			videoId: video.id,
			fromLibraryId: failedLibraryId,
			toLibraryId: candidate.libraryId,
		});
		return candidate.libraryId;
	}
	return null;
}

function unplayableMessage(providerId: MediaProviderId, httpStatus: number, libraryId?: number): string {
	if (providerId === 'bunny') {
		const lib = libraryId ? ` (library ${libraryId})` : '';
		if (httpStatus === 404 || httpStatus === 410) {
			return `Bunny${lib} returned HTTP ${httpStatus} for this video's playlist and no other provider has a ready copy. The media may have been removed or never finished encoding on Bunny.`;
		}
		return `Bunny${lib} returned HTTP ${httpStatus} for this video's playlist and no other provider has a ready copy. Check CDN token auth or direct-access settings on library ${libraryId ?? 'primary'}.`;
	}
	return `R2 returned HTTP ${httpStatus} for this video's manifest and no other provider has a ready copy. The rendition objects may be missing; press Check & recover to re-verify or transcode from a kept original.`;
}

/**
 * Verify a client's exhausted `manifest_4xx` report server-side. Deduplicated per (videoId, provider).
 * Raises a needs-action item on the admin Errors page only when the server confirms 4xx.
 */
export async function verifyUnplayablePlayback(
	env: UnplayableEnv,
	ctx: ExecutionContextLike | undefined,
	video: StoredVideo,
	failedProvider: MediaProviderId,
	opts: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<UnplayableCheckOutcome> {
	const now = opts.now ?? Date.now();
	const fetchImpl = opts.fetchImpl ?? fetch;
	const cached = await readCached(env, video.id, failedProvider, now);
	if (cached) return { outcome: 'cached', cached: cached.outcome };

	const adapter = provider(failedProvider);
	const record = adapter.record(video);
	if (!record || record.status !== 'ready') return { outcome: 'skipped', reason: 'not_ready' };

	const nowSeconds = Math.floor(now / 1000);
	const urls = await adapter.playback(env, video, record, { nowSeconds }).catch(() => null);
	if (!urls?.playUrl) return { outcome: 'skipped', reason: 'no_url' };

	const probe = await probeManifest(urls.playUrl, fetchImpl);
	if (probe.ok && probe.status !== null) {
		await writeCached(env, video.id, failedProvider, 'playable', probe.status, PLAYABLE_TTL_S, now);
		return { outcome: 'playable', provider: failedProvider, status: probe.status };
	}
	if (probe.status === null || probe.status >= 500) {
		await writeCached(env, video.id, failedProvider, 'transient', probe.status, TRANSIENT_TTL_S, now);
		return { outcome: 'transient', provider: failedProvider, status: probe.status, error: probe.error };
	}

	let libraryId: number | undefined;
	if (failedProvider === 'bunny') {
		const lib = await bunnyLibraryForVideo(env, {
			bunnyLibraryId: storedRef(video, 'bunny')?.libraryId ?? video.bunnyLibraryId,
			playUrl: video.playUrl,
			thumbnailUrl: video.thumbnailUrl,
		});
		libraryId = lib.libraryId;
		if (probe.status === 404) {
			const repaired = await tryRepairBunnyLibrary(env, ctx, video, lib.libraryId, fetchImpl, nowSeconds);
			if (repaired !== null) return { outcome: 'repaired', provider: 'bunny', libraryId: repaired };
		}
	}

	await writeCached(env, video.id, failedProvider, 'unplayable', probe.status, UNPLAYABLE_TTL_S, now);
	const title = failedProvider === 'bunny' ? 'Video manifest missing or rejected on Bunny' : 'Video manifest missing or rejected on R2';
	reportNeedsAction(
		'api-videos',
		env,
		ctx,
		{
			key: unplayableNeedsActionKey(video.id),
			source: 'processing',
			title,
			message: unplayableMessage(failedProvider, probe.status, libraryId),
			itemType: 'video',
			itemId: video.id,
			itemUrl: `/videos/${encodeURIComponent(video.id)}`,
			retry: { kind: 'service', service: 'api-videos', path: UNPLAYABLE_RETRY_PATH, body: { videoId: video.id } },
			retryLabel: 'Check & recover',
			extra: {
				videoId: video.id,
				provider: failedProvider,
				httpStatus: probe.status,
				...(libraryId ? { libraryId } : {}),
			},
		},
		fetchImpl,
	);
	logger.info('[Media] Confirmed unplayable video manifest', {
		videoId: video.id,
		provider: failedProvider,
		status: probe.status,
		...(libraryId ? { libraryId } : {}),
	});
	return { outcome: 'unplayable', provider: failedProvider, status: probe.status, ...(libraryId ? { libraryId } : {}) };
}

/**
 * Admin Errors page Retry (`POST /internal/media/playback/check`):
 * re-checks every ready source, repairs a missing Bunny library link if found, queues an R2
 * transcode when a kept original exists, or reports why the video is still unplayable.
 */
export async function checkAndRecoverUnplayableVideo(
	env: UnplayableEnv,
	ctx: ExecutionContextLike | undefined,
	videoId: string,
	opts: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<UnplayableRetryResult> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const now = opts.now ?? Date.now();
	const nowSeconds = Math.floor(now / 1000);
	const key = unplayableNeedsActionKey(videoId);
	if (!env.videos) return { status: 'unplayable', reason: 'Videos bucket is not configured' };

	const repo = new R2Repository<StoredVideo>(env.videos);
	const video = await repo.getObject(videoId);
	clearCachedForVideo(env, videoId, ctx);
	if (!video || video.isDeleted) {
		resolveNeedsAction(env, ctx, key, fetchImpl);
		return { status: 'not_found' };
	}

	const choice = await choosePlayback(env, video, { nowSeconds });
	let lastFailure: { provider: MediaProviderId; status: number | null; error?: string } | null = null;
	for (const source of choice.sources) {
		const probe = await probeManifest(source.playUrl, fetchImpl);
		if (probe.ok) {
			resolveNeedsAction(env, ctx, key, fetchImpl);
			return { status: 'playable', provider: source.provider };
		}
		lastFailure = { provider: source.provider, status: probe.status, error: probe.error };
		if (source.provider === 'bunny' && probe.status === 404) {
			const lib = await bunnyLibraryForVideo(env, {
				bunnyLibraryId: storedRef(video, 'bunny')?.libraryId ?? video.bunnyLibraryId,
				playUrl: video.playUrl,
				thumbnailUrl: video.thumbnailUrl,
			});
			const repaired = await tryRepairBunnyLibrary(env, ctx, video, lib.libraryId, fetchImpl, nowSeconds);
			if (repaired !== null) return { status: 'repaired', provider: 'bunny', libraryId: repaired };
		}
	}

	// Still unplayable: if we hold a kept original in R2 and R2 is not already ready or running, transcode it
	const r2Status = video.r2?.status;
	const r2Active = r2Status === 'queued' || r2Status === 'transcoding';
	if (!r2Active && env.SEARCH_DB && env.TRANSCODE_QUEUE) {
		const kept = await hasKeptOriginal(env as never, videoId).catch(() => false);
		if (kept) {
			const queued = await enqueueTranscode(env, videoId, 'retry', { force: true, now: new Date(now) });
			if (queued.queued && queued.jobId) {
				return { status: 'transcode_queued', jobId: queued.jobId };
			}
		}
	}

	if (!lastFailure) {
		return { status: 'unplayable', reason: 'Video has no ready playback provider and no kept original in R2' };
	}
	const detail = lastFailure.status !== null ? `HTTP ${lastFailure.status}` : lastFailure.error || 'unreachable';
	const suffix = r2Active ? ` (R2 transcode is ${r2Status})` : ' (no kept original in R2 to transcode)';
	return {
		status: 'unplayable',
		provider: lastFailure.provider,
		httpStatus: lastFailure.status,
		reason: `${lastFailure.provider} manifest returned ${detail}${suffix}`,
	};
}
