/**
 * Bunny no longer has an upload (404 or 410), before or after all of it arrived. Nobody sends the file from the start
 * again: every part is in our own storage too.
 *
 *   HEAD / PATCH / hourly sweep ─► goOnInOwnStorage: the same upload goes on in our own target, from where our copy ends
 *   the last byte is here       ─► startBunnySend: the job 'media.send-to-bunny' (bunny-send.ts) gives Bunny the whole file
 *   lost after it was complete  ─► sendAgainFromOriginal: the same job, once for each file
 *
 * While `bunnyCopy` is on the record Bunny holds no copy that counts (source-changed.ts usableBunnyRef), so nothing Bunny
 * says late about the lost upload reaches the video, and the creator sees the normal uploading and processing.
 */
import { originalManifestKey, type AdminJob, type OriginalManifest } from '@al-ummah/shared-types';
import { createJob, getJob, type JobEnv } from '../admin/jobs';
import { logger } from '../logger';
import { isUploadClosed, usableBunnyRef, waitsForBunny, type BunnyCopyWait } from '../media/source-changed';
import R2Repository from '../r2Repo';
import { isStoppedUpload, type UploadVideo } from './lifecycle';

export const BUNNY_SEND_JOB = 'media.send-to-bunny' as const;

export type BunnyLostEnv = JobEnv & { videos: R2Bucket; MEDIA_ORIGINALS?: R2Bucket };
type LostVideo = UploadVideo & { bunnyCopy?: BunnyCopyWait };

/** One job for each upload, however often it is asked for. */
export const bunnySendJobId = (uploadKey: string): string => `bunny-copy-${uploadKey}`;

/** Our own copy and the queued send are both there. */
const canSendLater = (env: BunnyLostEnv): boolean => !!env.MEDIA_ORIGINALS && !!env.SEARCH_DB && !!env.ADMIN_JOBS_QUEUE;

/** Marks the record: Bunny gets the file later. False when Bunny is no provider of it, or its copy is refused. */
function markWaiting(video: LostVideo, uploadKey: string, fileSize: number): boolean {
	const bunny = video.media?.providers.bunny;
	if (!bunny || !usableBunnyRef(video)) return false;
	video.bunnyCopy = { uploadKey, fileSize, lostAt: new Date().toISOString() };
	bunny.status = 'pending';
	delete bunny.error;
	return true;
}

/**
 * The upload goes on in our own target under the same upload id. True when it does (also when it did already). False: it
 * may not go on, or there is no copy of our own. Throws when the record cannot be written: the caller answers "retry".
 */
export async function goOnInOwnStorage(env: BunnyLostEnv, videoId: string, uploadKey: string): Promise<boolean> {
	if (!canSendLater(env)) return false;
	let own = false;
	let switched = false;
	await new R2Repository<LostVideo>(env.videos).updateObject(videoId, (video) => {
		own = switched = false;
		const upload = video.tusUpload;
		if (upload?.sessionId !== uploadKey || isStoppedUpload(video) || isUploadClosed(video)) return false;
		if (video.uploadStatus === 'ready' || video.uploadStatus === 'processing') return false;
		if (upload.target === 'r2') {
			own = true;
			return false;
		}
		if (!markWaiting(video, uploadKey, upload.fileSize)) return false;
		video.tusUpload = { ...upload, bunnyUploadUrl: '', target: 'r2' };
		own = switched = true;
		return true;
	});
	if (switched) logger.warn('[Uploads] Bunny lost an unfinished upload; it goes on in our own storage', { videoId, uploadKey });
	return own;
}

/** Queues the send of a waiting video (once for each upload). Throws when it cannot be queued. */
export async function startBunnySend(env: BunnyLostEnv, videoId: string, wait: BunnyCopyWait): Promise<AdminJob> {
	return createJob(env, {
		id: bunnySendJobId(wait.uploadKey),
		kind: BUNNY_SEND_JOB,
		targetKind: 'video',
		targetId: videoId,
		params: { uploadKey: wait.uploadKey, fileSize: wait.fileSize },
		actorId: 'system',
		delaySeconds: 5,
	});
}

/**
 * Bunny lost a file it had completely, and the video is not ready yet: sent again from the kept original instead of
 * asking the creator for the file. False when there is no original, or it was sent from here before.
 */
export async function sendAgainFromOriginal(env: BunnyLostEnv, videoId: string, lostRef: string): Promise<boolean> {
	if (!canSendLater(env)) return false;
	const manifest = await (await env.MEDIA_ORIGINALS!.get(originalManifestKey(videoId)))?.json<OriginalManifest>();
	if (!manifest || !(manifest.size > 0) || (await getJob(env, bunnySendJobId(manifest.uploadId)))) return false;
	let wait: BunnyCopyWait | undefined;
	await new R2Repository<LostVideo>(env.videos).updateObject(videoId, (video) => {
		wait = undefined;
		if (video.uploadStatus !== 'processing' || isStoppedUpload(video) || isUploadClosed(video) || waitsForBunny(video)) return false;
		if (usableBunnyRef(video) !== lostRef || !markWaiting(video, manifest.uploadId, manifest.size)) return false;
		wait = video.bunnyCopy;
		return true;
	});
	if (!wait) return false;
	logger.warn('[Uploads] Bunny lost a complete file; it is sent again from our original', { videoId });
	// The mark is written: when this fails, the processing sweep queues it
	await startBunnySend(env, videoId, wait).catch((error) => logger.warn('[Uploads] Send to Bunny not queued yet', { videoId, error: error instanceof Error ? error.message : String(error) }));
	return true;
}
