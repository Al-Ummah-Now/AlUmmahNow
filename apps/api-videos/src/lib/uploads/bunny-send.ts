/**
 * The job 'media.send-to-bunny': gives Bunny the whole file from our own parts after it lost an upload (bunny-lost.ts).
 *
 *   waits until the upload is complete ─► asks Bunny what it has ─► (the Bunny video is gone: a new one takes its place)
 *   ─► a new TUS upload ─► pieces of at most 32 MB, streamed from storage ─► Bunny confirms the file ─► normal processing
 *
 * Every step asks Bunny for its offset first, so a step that is repeated, or was cut off, goes on where Bunny is and never
 * sends a file Bunny already has. A step sends for about 45 seconds and then queues the next. Trouble at Bunny waits
 * longer each time; after about a day the job fails, which puts it on the Errors page with Retry.
 *
 * The video keeps its id; only the id of Bunny's copy can change. The parts stay until the file is confirmed
 * (`bunnyCopy` on the record: media/originals.ts leaves them).
 */
import { originalPrefix, partsCover, partsFromKeys, planOriginalRange, type AdminJob, type OriginalPart } from '@al-ummah/shared-types';
import type { JobOutcome } from '../admin/jobs';
import { primaryBunnyClient, type BunnyLibrariesEnv, type LibraryHints } from '../bunny/libraries';
import { bunnyTusRequestHeaders, bunnyUploadMetadata } from '../bunny/tus';
import { BUNNY_TUS_ENDPOINT, bunnyLostUpload, bunnyUploadLocation, fetchBunnyUpload, isGoneStatus } from '../bunny/tus-upload';
import { uploadCollection } from '../channelCollection';
import { logger } from '../logger';
import { recordProviderRef } from '../media/refs';
import { waitsForBunny, type BunnyCopyWait } from '../media/source-changed';
import { fetchBunnyVideo, startProcessingLoop, type ProcessingEnv } from '../processing/loop';
import R2Repository from '../r2Repo';
import { flagNeedsReupload, type UploadVideo } from './lifecycle';
import { deleteBunnyVideo, markUploadCreated } from './reaper';

export type BunnySendEnv = ProcessingEnv & { MEDIA_ORIGINALS?: R2Bucket; global_settings: R2Bucket };
type SendVideo = UploadVideo & { bunnyCopy?: BunnyCopyWait; bunnyLibraryId?: number; csamTakedown?: unknown; abandoned?: unknown };

export const SEND_LIMITS = {
	/** One PATCH to Bunny */
	pieceBytes: 32 * 1024 * 1024,
	/** A step starts no new piece after this long */
	stepMs: 45_000,
	/** Parts one step reads: a slow upload can have thousands */
	stepParts: 500,
};
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
/** With waits of at most 30 minutes: about a day. */
const MAX_TRIES = 48;
/** Uploads Bunny may lose again before an admin looks. */
const MAX_LOST = 10;
/** Checks for Bunny's confirmation, 30 seconds to 5 minutes apart, before the file is sent again. */
const MAX_CONFIRM_CHECKS = 24;

interface SendParams {
	uploadKey: string;
	fileSize: number;
	/** The TUS upload at Bunny this job made */
	url?: string;
	/** Bytes Bunny holds, as last seen */
	sent?: number;
	/** Steps in a row that came no further */
	tries?: number;
	lost?: number;
	checks?: number;
	waits?: number;
	confirmed?: true;
	[key: string]: unknown;
}

class BunnyTrouble extends Error {}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const skipped = (why: string): JobOutcome => ({ done: true, result: { skipped: why } });

export async function runBunnySendStep(env: BunnySendEnv, job: Pick<AdminJob, 'targetId' | 'params'>, limits = SEND_LIMITS): Promise<JobOutcome> {
	const videoId = job.targetId;
	const p = { ...job.params } as SendParams;
	const progress = () => ({ sentBytes: p.sent ?? 0, fileSize: p.fileSize });
	const next = (delaySeconds = 0, note: string | null = null): JobOutcome => ({ done: false, params: p, result: progress(), delaySeconds, note });
	/** Nothing of this came further: wait, longer each time */
	const trouble = (why: string): JobOutcome => {
		p.tries = (p.tries ?? 0) + 1;
		if (p.tries >= MAX_TRIES) throw new Error(why);
		return next(Math.min(1800, 15 * 2 ** Math.min(p.tries, 7)), why);
	};

	const stored = await env.videos.get(videoId);
	const video = stored ? ((await stored.json()) as SendVideo) : null;
	if (!video || video.abandoned) return skipped('The video is gone');
	if (p.confirmed) return finish(env, videoId, p);
	if (video.bunnyCopy?.uploadKey !== p.uploadKey) return skipped('Another upload took its place');
	if (!waitsForBunny(video)) {
		await stopWaiting(env, videoId, p.uploadKey);
		return skipped('The file was refused');
	}
	// Deleted videos can come back within 30 days; one under a takedown goes nowhere
	if (video.isDeleted || video.csamTakedown) return next(12 * 3600, 'The video is not available now');
	if (video.tusUpload) {
		p.waits = (p.waits ?? 0) + 1;
		return next(Math.min(1800, 30 * 2 ** Math.min(p.waits, 6)), 'The upload is not complete yet');
	}
	if (video.processingIssue?.kind === 'needs_reupload') return skipped('The file has to be uploaded again');

	const parts = await listParts(env, videoId, p.uploadKey);
	const cover = partsCover(parts, p.fileSize);
	if (!cover.complete) {
		logger.warn('[BunnySend] Our copy has a gap', { videoId, firstGapAt: cover.firstGapAt });
		// Ready from another provider: only Bunny's copy is missing. Otherwise the creator is asked for the file
		if (video.uploadStatus === 'ready') await stopWaiting(env, videoId, p.uploadKey, 'The stored file is not complete');
		else await flagNeedsReupload(env as never, videoId, { reason: 'The uploaded file did not arrive complete', source: 'sweep', processing: true });
		return { done: true, result: { ...progress(), gapAt: cover.firstGapAt } };
	}

	try {
		const ref = video.media?.providers.bunny?.ref;
		let at = video;
		const bunny = ref ? await fetchBunnyVideo(env, ref, video as LibraryHints) : null;
		if (bunny && bunny.status !== 0 && bunny.status !== 6) {
			// Every byte is there: only now may the parts go (after their normal time)
			p.confirmed = true;
			p.sent = p.fileSize;
			return next();
		}
		if (!bunny || bunny.status === 6) {
			if (p.url && (p.lost = (p.lost ?? 0) + 1) > MAX_LOST) throw new Error('Bunny lost the file again and again');
			const replaced = await replaceBunnyVideo(env, videoId, video, ref ?? null, p.uploadKey);
			if (!replaced) return next(5);
			at = replaced;
			forgetUpload(p);
		}
		const headers = () => bunnyTusRequestHeaders(env as never, videoId, at as never);

		if ((p.sent ?? 0) >= p.fileSize) {
			// Bunny has taken it all and says so only when it has put it together
			p.checks = (p.checks ?? 0) + 1;
			if (p.checks <= MAX_CONFIRM_CHECKS) return next(Math.min(300, 30 * p.checks), 'Bunny has not confirmed the file yet');
			forgetUpload(p);
			return trouble('Bunny never confirmed the file; it is sent again');
		}

		let offset = p.url ? await offsetAtBunny(p.url, headers) : null;
		if (offset === null) {
			if (p.url && (p.lost = (p.lost ?? 0) + 1) > MAX_LOST) throw new Error('Bunny lost the file again and again');
			p.url = await createUpload(videoId, p.fileSize, headers);
			offset = 0;
		}
		const from = offset;
		p.sent = offset;
		const until = Date.now() + limits.stepMs;
		let read = 0;
		while (offset < p.fileSize && read < limits.stepParts && Date.now() < until) {
			const ranges = planOriginalRange(parts, offset, Math.min(offset + limits.pieceBytes, p.fileSize) - 1).slice(0, limits.stepParts - read);
			read += ranges.length;
			offset = await sendPiece(env, p.url!, offset, ranges, headers);
			p.sent = offset;
			p.tries = 0;
		}
		logger.debug('[BunnySend] Step done', { videoId, from, sent: offset, fileSize: p.fileSize });
		return next(offset >= p.fileSize ? 15 : 0);
	} catch (error) {
		if (!(error instanceof BunnyTrouble) && !isNetworkTrouble(error)) throw error;
		return trouble(message(error));
	}
}

/** Bunny's API client and fetch say it in words only. */
const isNetworkTrouble = (error: unknown): boolean =>
	error instanceof TypeError || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || /HTTP (error! status: )?\d{3}/.test(error.message)));

function forgetUpload(p: SendParams): void {
	delete p.url;
	p.sent = 0;
	p.checks = 0;
}

async function listParts(env: BunnySendEnv, videoId: string, uploadKey: string): Promise<OriginalPart[]> {
	if (!env.MEDIA_ORIGINALS) throw new Error('MEDIA_ORIGINALS is not bound');
	const objects: { key: string; size: number }[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.MEDIA_ORIGINALS.list({ prefix: `${originalPrefix(videoId)}${uploadKey}/`, cursor, limit: 1000 });
		objects.push(...page.objects.map(({ key, size }) => ({ key, size })));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return partsFromKeys(objects, videoId, uploadKey);
}

/** Bunny's offset of the upload; null when Bunny does not have it. */
async function offsetAtBunny(url: string, headers: () => Promise<Record<string, string>>): Promise<number | null> {
	const response = await fetchBunnyUpload(url, { method: 'HEAD', headers: { ...(await headers()), 'Tus-Resumable': '1.0.0' }, signal: AbortSignal.timeout(30_000) });
	if (isGoneStatus(response.status)) return null;
	const offset = response.headers.get('Upload-Offset');
	if (!response.ok || offset === null || !/^\d+$/.test(offset)) throw new BunnyTrouble(`Bunny did not say how much it has (HTTP ${response.status})`);
	return Number(offset);
}

async function createUpload(videoId: string, fileSize: number, headers: () => Promise<Record<string, string>>): Promise<string> {
	const response = await fetchBunnyUpload(BUNNY_TUS_ENDPOINT, {
		method: 'POST',
		headers: { ...(await headers()), 'Tus-Resumable': '1.0.0', 'Upload-Length': String(fileSize), 'Upload-Metadata': bunnyUploadMetadata({ filename: 'upload' }) },
		signal: AbortSignal.timeout(30_000),
	});
	await response.body?.cancel().catch(() => undefined);
	const url = response.ok ? bunnyUploadLocation(response.headers.get('Location')) : undefined;
	if (!url) throw new BunnyTrouble(`Bunny did not open an upload (HTTP ${response.status})`);
	// Bunny can answer 201 for an upload it then does not have
	if (await bunnyLostUpload(url, videoId, headers)) throw new BunnyTrouble('Bunny does not have the upload it just opened');
	return url;
}

/** Streams the ranges from storage to Bunny in one PATCH; answers the new offset. */
async function sendPiece(env: BunnySendEnv, url: string, offset: number, ranges: { key: string; from: number; to: number }[], headers: () => Promise<Record<string, string>>): Promise<number> {
	const length = ranges.reduce((sum, r) => sum + r.to - r.from + 1, 0);
	const body = new FixedLengthStream(length);
	const stop = new AbortController();
	const fill = (async () => {
		for (const { key, from, to } of ranges) {
			const part = await env.MEDIA_ORIGINALS!.get(key, { range: { offset: from, length: to - from + 1 } });
			if (!part) throw new Error('A stored part is missing');
			await part.body.pipeTo(body.writable, { preventClose: true, signal: stop.signal });
		}
		await body.writable.close();
	})();
	// Storage broke: the request ends short, and Bunny's offset says what counts
	fill.catch((error) => body.writable.abort(error).catch(() => undefined));
	try {
		const response = await fetchBunnyUpload(url, {
			method: 'PATCH',
			headers: { ...(await headers()), 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) },
			body: body.readable,
			duplex: 'half',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		} as RequestInit);
		await response.body?.cancel().catch(() => undefined);
		if (!response.ok) throw new BunnyTrouble(`Bunny did not take a piece (HTTP ${response.status})`);
		await fill;
		const now = Number(response.headers.get('Upload-Offset') ?? NaN);
		if (now !== offset + length) throw new BunnyTrouble('Bunny did not confirm a piece');
		return now;
	} finally {
		stop.abort();
		await fill.catch(() => undefined);
	}
}

/**
 * Bunny's own video is gone or broken: a new one takes its place on the record. Null when the record changed meanwhile:
 * the new one is deleted again, so there are never two. One whose id could not be written down at all carries the
 * mark of our uploads, and the reaper removes it as an orphan.
 */
async function replaceBunnyVideo(env: BunnySendEnv, videoId: string, video: SendVideo, oldRef: string | null, uploadKey: string): Promise<SendVideo | null> {
	const { client, libraryId } = await primaryBunnyClient(env as unknown as BunnyLibrariesEnv);
	const channelId = video.channelId || video.userId;
	const collectionId = await uploadCollection(env as never, client, libraryId, channelId, video.userId);
	const { guid } = await client.createVideo(libraryId, { title: video.title, collectionId, thumbnailTime: 0 });
	let swapped = false;
	let saved: SendVideo | null = null;
	try {
		await markUploadCreated(env.global_settings, guid, { userId: video.userId, channelId });
		await recordProviderRef(env, 'bunny', guid, videoId);
		saved = (await new R2Repository<SendVideo>(env.videos).updateObject(videoId, (fresh) => {
			swapped = false;
			const bunny = fresh.media?.providers.bunny;
			if (!bunny || fresh.isDeleted || fresh.abandoned || (bunny.ref ?? null) !== oldRef || waitsForBunny(fresh)?.uploadKey !== uploadKey) return false;
			Object.assign(bunny, { ref: guid, libraryId, status: 'pending' });
			delete bunny.error;
			if (fresh.bunnyLibraryId !== undefined) fresh.bunnyLibraryId = libraryId;
			// Bunny's addresses carry its id
			for (const field of ['playUrl', 'thumbnailUrl'] as const) {
				if (oldRef && fresh[field]?.includes(`/${oldRef}/`)) fresh[field] = fresh[field]!.replace(`/${oldRef}/`, `/${guid}/`);
			}
			swapped = true;
			return true;
		})) as SendVideo | null;
	} finally {
		if (!swapped) await deleteBunnyVideo(env as never, guid, { bunnyLibraryId: libraryId }).catch((error) => logger.warn('[BunnySend] Unused Bunny video not deleted; the reaper removes it', { videoId, error: message(error) }));
	}
	if (!swapped || !saved) return null;
	logger.info('[BunnySend] A new Bunny video takes the place of the lost one', { videoId, guid });
	if (oldRef) await deleteBunnyVideo(env as never, oldRef, video as LibraryHints).catch((error) => logger.warn('[BunnySend] Old Bunny video not deleted', { videoId, error: message(error) }));
	return saved;
}

/** The record waits no more. With `failed`, Bunny holds no copy and will not get one. */
async function stopWaiting(env: BunnySendEnv, videoId: string, uploadKey: string, failed?: string): Promise<void> {
	await new R2Repository<SendVideo>(env.videos).updateObject(videoId, (fresh) => {
		if (fresh.bunnyCopy?.uploadKey !== uploadKey) return false;
		delete fresh.bunnyCopy;
		const bunny = fresh.media?.providers.bunny;
		if (bunny && failed) Object.assign(bunny, { status: 'failed', error: failed });
		return true;
	});
}

/** Bunny has the file: from here on it is an upload like any other. Repeated when it is cut off. */
async function finish(env: BunnySendEnv, videoId: string, p: SendParams): Promise<JobOutcome> {
	await new R2Repository<SendVideo>(env.videos).updateObject(videoId, (fresh) => {
		if (fresh.bunnyCopy?.uploadKey !== p.uploadKey) return false;
		delete fresh.bunnyCopy;
		const bunny = fresh.media?.providers.bunny;
		if (bunny) bunny.status = 'processing';
		return true;
	});
	await startProcessingLoop(env, videoId, { reason: 'sent-to-bunny', force: true, initialDelaySeconds: 0 });
	logger.info('[BunnySend] Bunny has the whole file', { videoId, fileSize: p.fileSize });
	return { done: true, result: { sentBytes: p.fileSize, fileSize: p.fileSize } };
}
