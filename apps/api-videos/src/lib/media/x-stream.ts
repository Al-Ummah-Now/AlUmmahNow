/**
 * The progressive MP4 behind X's `twitter:player:stream` (docs/embeds/README.md, "Social previews").
 *
 *   GET {web}/media/v/<id>.mp4 ─► GET /api/v1/videos/:id/x-stream ─► 302 to the file
 *
 * X's apps play the stream natively, but it must be one stable URL: X keeps a card for days, while
 * every Bunny URL is signed and expires. So the card names our own stable URL, and each request is
 * sent on to the file that plays now, best first:
 *
 *   1. the public R2 MP4 (`pub/<id>/<rev>/video.mp4`, unsigned, immutable for its rev; the media
 *      host serves ranges)
 *   2. Bunny's MP4 fallback of the video's own library (`play_720p.mp4`, else 480p, 360p, 240p),
 *      freshly signed, cached a few minutes only
 *   3. nothing yet (404): an R2 rendition without its MP4 (transcoded before the transcoder made one) is
 *      sent to the transcode queue for the remux-only job (apps/media Transcoder.remuxMp4), at most
 *      once every few hours per video, and the answer is 404 until it lands. The same job is
 *      queued when Bunny answers (2) for a video that also has such an R2 rendition, so it moves to the
 *      stable R2 file
 *
 * Only public, published videos of visible channels (public-play.ts loadPlayable): never private,
 * unlisted, hidden or deleted ones.
 */
import { bunnyLibraryForVideo } from '../bunny/libraries';
import { bunnyDirectoryToken, signedBunnyUrl, tokenExpiry } from '../bunny-signing';
import { logger } from '../logger';
import { mp4JobFor } from './mp4-backfill';
import { bunnyRef } from './providers';
import { loadPlayable, PlayLookups, type PlayVideo, type PublicPlayEnv } from './public-play';
import { publicMp4Url } from './r2-delivery';

/** Bunny writes MP4 fallbacks up to 720p: X's player gets the sharpest, then smaller ones. */
export const X_STREAM_MP4_ORDER = ['720p', '480p', '360p', '240p'] as const;
/** When the record lists no resolutions: Bunny writes 360p for any source of 360p or more. */
export const X_STREAM_MP4_UNKNOWN = '360p';
/** One remux request per video in this window (the job itself retries in the media queue). */
export const X_STREAM_REMUX_EVERY_MS = 6 * 60 * 60 * 1000;
const REMUX_MARK_PREFIX = 'ops/x-stream-remux/';

/** Seconds each answer may be reused. A signed Bunny URL lives 6 to 7 hours: a few minutes is safe. */
export const X_STREAM_MAX_AGE = { r2: 3600, bunny: 300, none: 60 } as const;

export type XStreamTarget =
	| { kind: 'r2'; url: string }
	| { kind: 'bunny'; url: string; expires: number; remux: boolean }
	| { kind: 'none'; remux: boolean };

/** Bunny's MP4 fallback file for X (pure). */
export function pickXStreamMp4(availableResolutions: readonly string[] | string | null | undefined): string {
	const list = Array.isArray(availableResolutions) ? availableResolutions : String(availableResolutions ?? '').split(',');
	const listed = new Set(list.map((r) => String(r).trim().toLowerCase()).filter(Boolean));
	return X_STREAM_MP4_ORDER.find((r) => listed.has(r)) ?? X_STREAM_MP4_UNKNOWN;
}

/** Where a publicly playable video's stream is now (no I/O but the Bunny library lookup). */
export async function resolveXStream(env: PublicPlayEnv, video: PlayVideo, nowSeconds = Math.floor(Date.now() / 1000)): Promise<XStreamTarget> {
	const r2 = publicMp4Url(env, video);
	if (r2) return { kind: 'r2', url: r2 };
	// A ready R2 rendition without its MP4: the remux-only job makes it (also while Bunny answers meanwhile)
	const remux = !!mp4JobFor(video as never, 'x-stream', new Date(nowSeconds * 1000));
	const guid = bunnyRef(video as never);
	if (guid) {
		const library = await bunnyLibraryForVideo(env, video);
		if (library.host) {
			const file = `play_${pickXStreamMp4(video.availableResolutions)}.mp4`;
			const expires = tokenExpiry(nowSeconds);
			const url = library.tokenKey
				? signedBunnyUrl(library.host, guid, file, await bunnyDirectoryToken(library.tokenKey, guid, expires), expires)
				: `https://${library.host}/${guid}/${file}`;
			return { kind: 'bunny', url, expires, remux };
		}
	}
	return { kind: 'none', remux };
}

/** Cache-Control for an answer: never past a signed URL's expiry. */
export function xStreamCacheControl(target: XStreamTarget, nowSeconds = Math.floor(Date.now() / 1000)): string {
	if (target.kind === 'bunny') return `public, max-age=${Math.max(0, Math.min(X_STREAM_MAX_AGE.bunny, target.expires - nowSeconds))}`;
	return `public, max-age=${X_STREAM_MAX_AGE[target.kind]}`;
}

/**
 * Queues the remux-only job for a video's R2 rendition, unless one was asked for within
 * X_STREAM_REMUX_EVERY_MS (a mark in global_settings). True when a job was sent.
 */
export async function queueXStreamRemux(env: PublicPlayEnv, video: PlayVideo, now = new Date()): Promise<boolean> {
	if (!env.TRANSCODE_QUEUE || !env.global_settings) return false;
	const job = mp4JobFor(video as never, 'x-stream', now);
	if (!job) return false;
	const key = `${REMUX_MARK_PREFIX}${video.id}.json`;
	const mark = await env.global_settings.get(key).then((o) => (o ? o.json<{ at?: string }>() : null)).catch(() => null);
	if (mark?.at && now.getTime() - Date.parse(mark.at) < X_STREAM_REMUX_EVERY_MS) return false;
	// The mark first: a second request meanwhile does not queue a second job
	await env.global_settings.put(key, JSON.stringify({ at: now.toISOString(), jobId: job.jobId, rev: job.rev }), { httpMetadata: { contentType: 'application/json' } });
	await env.TRANSCODE_QUEUE.send(job);
	logger.info('[XStream] Remux queued for a video without its MP4', { videoId: video.id, jobId: job.jobId, rev: job.rev });
	return true;
}

/** The answer for one id: null when it is not a public, published video (404). */
export async function loadXStream(env: PublicPlayEnv, id: string, now = new Date()): Promise<{ target: XStreamTarget; video: PlayVideo } | null> {
	const found = await loadPlayable(env, new PlayLookups(env), id);
	if (!found) return null;
	return { target: await resolveXStream(env, found.video, Math.floor(now.getTime() / 1000)), video: found.video };
}
