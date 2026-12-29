/**
 * Shared pieces of the upload initiate endpoints (single and batch) around
 * the idempotent claim (initiateOnce.ts): can a bound video take the upload
 * again, what changes on the record when it does, and the TUS proxy session
 * handed back for it (at Bunny's current offset when Bunny still holds bytes).
 */

import { logger } from '../logger';
import { fetchBunnyVideo, ProcessingEnv } from '../processing/loop';
import { bunnyLibraries, pickLibrary, type BunnyLibrariesEnv, type LibraryHints } from '../bunny/libraries';
import { bunnyPhase } from '../processing/sync';
import { generateTUSConfig, createTusProxySession, TUS_PROXY_SESSION_TTL_SECONDS } from '../bunny/tus';
import { buildTusUploadId, type VideoTusUpload } from '../../endpoints/video/tus/tusProxy';
import { isSourceChanged, isTooLongRefused, usableBunnyRef } from '../media/source-changed';
import type { ReuseVerdict, UploadFingerprint } from './initiateOnce';
import { earlierFile, isOtherFile } from './same-file';
import { R2_TUS_CHUNK_BYTES } from '../media/r2-tus';
import { goOnInOwnStorage } from './bunny-lost';

export interface PlaceholderRecord {
	id: string;
	userId?: string;
	uploadedBy?: string;
	channelId?: string;
	uploadStatus?: string;
	isDeleted?: boolean;
	abandoned?: unknown;
	fileSize?: number;
	tusUpload?: VideoTusUpload;
	processingIssue?: { kind: string; reason?: string; at: string; code?: string };
	/** Raised when a finished upload is opened again: uploads of an earlier round are closed (tusProxy.ts) */
	uploadRound?: number;
	[key: string]: unknown;
}

/**
 * Can the video a fingerprint claim points at take this upload again?
 * Reuse only an unfinished, not deleted video of the same uploader and channel
 * whose Bunny video still exists and has not received its bytes (Created, or
 * UploadFailed which accepts a new upload). Throws on a transient Bunny/R2
 * failure, so the endpoint answers "retry" instead of creating a duplicate.
 */
export async function checkReusable(
	env: Pick<ProcessingEnv, 'videos' | 'bunny-stream-key' | 'bunny_stream_library_id'>,
	videoId: string,
	/** The record's owner (the channel owner for a member's upload) and, for a member, the uploader (lib/channelAccess.ts uploadIdentity) */
	who: { ownerId: string; uploadedBy?: string; channelId: string; /** An importing admin: goes on with any admin's file, and sends one again whose bytes were not it */ adminImport?: boolean },
): Promise<ReuseVerdict> {
	const object = await env.videos.get(videoId);
	if (!object) return { kind: 'replace', why: 'deleted' };
	const video = await object.json<PlaceholderRecord>();
	if (video.userId !== who.ownerId || video.channelId !== who.channelId || (!who.adminImport && (video.uploadedBy || undefined) !== (who.uploadedBy || undefined))) {
		return { kind: 'replace', why: 'different owner' };
	}
	if (video.isDeleted || video.abandoned) return { kind: 'replace', why: 'abandoned' };
	if (video.uploadStatus === 'ready' || video.uploadStatus === 'processing') return { kind: 'replace', why: 'finished' };
	if (isSourceChanged(video) && !who.adminImport) return { kind: 'replace', why: 'needs its import' };
	// Refused as too long (lib/uploads/too-long.ts): the same file again would be refused again; a new video
	if (isTooLongRefused(video)) return { kind: 'replace', why: 'refused as too long' };
	// Bunny's id of the video (new videos: the stored GUID). None: the upload goes to our own
	// target (lib/media/r2-tus.ts), which keeps its bytes until the video is removed
	const bunnyId = usableBunnyRef(video);
	if (!bunnyId) return { kind: 'reuse' };
	// New uploads go to the primary library: an unfinished video left in another
	// (legacy) library is not resumed there (lib/bunny/libraries.ts)
	const libraries = await bunnyLibraries(env as BunnyLibrariesEnv);
	if (pickLibrary(libraries, video as LibraryHints)?.libraryId !== libraries[0].libraryId) return { kind: 'replace', why: 'other library' };
	const bunny = await fetchBunnyVideo(env as ProcessingEnv, bunnyId, video as LibraryHints);
	if (!bunny) {
		// What arrived is in our own storage: the upload goes on there (bunny-lost.ts)
		const key = video.tusUpload?.sessionId;
		return key && (await goOnInOwnStorage(env as never, videoId, key)) ? { kind: 'reuse' } : { kind: 'replace', why: 'deleted at Bunny' };
	}
	const phase = bunnyPhase(bunny);
	if (phase === 'ready' || phase === 'encoding') return { kind: 'replace', why: 'finished at Bunny' };
	if (bunny.status === 5) return { kind: 'replace', why: 'encode failed at Bunny' };
	return { kind: 'reuse' };
}

/**
 * Record changes when an unfinished video is reused: the latest metadata the
 * uploader entered, back to `uploading` (a flagged "never reached Bunny"
 * video is being uploaded again), and when it happened. `false` (no write)
 * when the video finished meanwhile.
 */
export function reuseFields(
	fresh: PlaceholderRecord,
	metadata: Record<string, unknown>,
	nowIso: string,
	opts: { adminImport?: boolean } = {},
): Record<string, unknown> | false {
	if (fresh.uploadStatus === 'ready' || fresh.uploadStatus === 'processing' || fresh.isDeleted || fresh.abandoned) return false;
	// Refused as too long after the check (lib/uploads/too-long.ts): never reopened; the caller makes a new video
	if (isTooLongRefused(fresh)) return false;
	const fields: Record<string, unknown> = { ...metadata, uploadStatus: 'uploading', dateModified: nowIso, lastInitiateAt: nowIso };
	if (isSourceChanged(fresh)) {
		if (!opts.adminImport) return false;
		// The finished upload's session closes: its bytes were not the file
		Object.assign(fields, { uploadRound: (fresh.uploadRound ?? 0) + 1, tusUpload: undefined, processingAnnounced: undefined });
	}
	if (fresh.processingIssue?.kind === 'needs_reupload') fields.processingIssue = undefined;
	return fields;
}

export interface IssuedSession {
	tusSessionId: string;
	/** Proxy upload id of the upload Bunny may still hold: resume at its offset */
	tusUploadId?: string;
	/** The file that upload was created for, when known */
	earlierFile?: ReturnType<typeof earlierFile>;
	expiresAt: string;
	chunkSize: number;
	resumable: boolean;
}

/** A new TUS proxy session for `video` (and, when reused, its earlier upload). */
export async function issueTusSession(
	kv: KVNamespace,
	opts: { libraryId: number; bunnyKey: string; userId: string; channelId: string; videoId: string; video?: PlaceholderRecord | null; adminImport?: boolean; /** The file about to be sent */ fingerprint?: UploadFingerprint; /** false: the earlier upload is another uploader's, so it starts from byte 0 */ resume?: boolean; /** The bytes go to our own target, not Bunny (ingest.ts uploadsToBunny): bigger chunks, fewer R2 writes */ toR2?: boolean },
): Promise<IssuedSession> {
	const tusConfig = await generateTUSConfig(opts.libraryId, opts.bunnyKey, opts.videoId, 1);
	const tusSessionId = await createTusProxySession(kv, {
		videoId: opts.videoId,
		userId: opts.userId,
		channelId: opts.channelId,
		tusConfig,
		...(opts.adminImport ? { adminImport: true } : {}),
		...(opts.video?.uploadRound ? { uploadRound: opts.video.uploadRound } : {}),
	});
	const durable = opts.resume === false ? undefined : opts.video?.tusUpload;
	// Resumable at its offset, unless it is known to be of another file: one sent into the video since the
	// fingerprint's claim, or the file an import item was sent from before (same-file.ts)
	const tusUploadId =
		durable?.sessionId && (durable.bunnyUploadUrl || durable.target === 'r2') && (!opts.video?.fileSize || durable.fileSize === opts.video.fileSize) && !(opts.fingerprint && isOtherFile(durable, opts.fingerprint))
			? buildTusUploadId(durable.sessionId, opts.videoId)
			: undefined;
	if (opts.video && !tusUploadId) logger.info('[UploadInitiate] Reused video has no resumable upload; starting it from byte 0', { videoId: opts.videoId });
	return {
		tusSessionId,
		...(tusUploadId ? { tusUploadId, earlierFile: earlierFile(durable) } : {}),
		expiresAt: new Date(Date.now() + TUS_PROXY_SESSION_TTL_SECONDS * 1000).toISOString(),
		chunkSize: opts.toR2 ? R2_TUS_CHUNK_BYTES : tusConfig.chunkSize,
		resumable: tusConfig.resumable,
	};
}
