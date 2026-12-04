import {
	originalPartKey, studioExportFileKey, studioExportPrefix, studioExportSpecKey, studioExportSpecSchema, studioOriginalKey, studioTranscodeState,
	type StudioSourceChoice, type VideoObject,
} from '@al-ummah/shared-types';
import type { AppContext } from '../../base';
import { listDrafts, readTracks } from '../captions/drafts';
import { completeOriginal } from '../media/originals';
import { enqueueTranscode, type MediaEnv, type MediaVideo } from '../media/r2-delivery';
import { initialMedia } from '../media/refs';
import R2Repository from '../r2Repo';
import { channelContentCounts } from '../search/ownership';
import { checkDraftAllowed } from '../studioLimits';
import { createUploadRecord } from '../upload/uploadRecord';
import { markUploadComplete } from '../uploads/lifecycle';
import { keepStudioDraftSession, uploadSessionLimitMiddleware } from '../../middleware/upload-limits';
import { logger } from '../logger';
import { StudioProjectError } from './projects';

export type StudioPublishMode = 'draft' | 'replace' | 'revert';
type PublicationVideo = MediaVideo & VideoObject & { studioCopiedFrom?: string };
type DraftClaim = { completed: true; sessionCharged: true } | {
	completed: false;
	sessionCharged: boolean;
	expiresAt: number;
	handoffDone?: true;
};
const DRAFT_CLAIM_MS = 30 * 60 * 1000;
const draftClaimKey = (videoId: string, exportId: string) => `${studioExportPrefix(videoId, exportId)}publish-draft.json`;
const privateJson = { contentType: 'application/json', cacheControl: 'private, no-store' };
const draftPublication = {
	admit: uploadSessionLimitMiddleware(),
	checkDraftAllowed,
	completeOriginal,
	markUploadComplete,
};

async function readDraftClaim(bucket: R2Bucket, key: string) {
	const object = await bucket.get(key);
	return object && { etag: object.etag, state: await object.json<DraftClaim>() };
}

export async function publicationStatus(c: AppContext, source: VideoObject, exportId: string, mode: StudioPublishMode) {
	const draft = mode === 'draft';
	const id = draft ? exportId : source.id;
	if (draft && c.env.MEDIA_PRIVATE) {
		const claim = await readDraftClaim(c.env.MEDIA_PRIVATE, draftClaimKey(source.id, exportId));
		if (claim?.state.completed === false && !claim.state.handoffDone) {
			return { videoId: id, status: claim.state.expiresAt > Date.now() ? 'processing' as const : 'failed' as const };
		}
	}
	const video = await new R2Repository<PublicationVideo>(c.env.videos).getObject(id);
	if (!video || video.isDeleted || video.channelId !== source.channelId || (draft && video.studioCopiedFrom !== source.id)) return null;
	if (draft) {
		return { videoId: id, status: video.uploadStatus === 'ready' ? 'ready' as const : video.uploadStatus === 'failed' ? 'failed' as const : 'processing' as const };
	}
	const choice = mode === 'revert' ? 'original' : exportId;
	if (video.studioMedia?.pending?.choice === choice && video.studioMedia.pending.jobId === video.r2?.jobId) {
		return { videoId: id, status: video.r2.status === 'failed' || video.r2.status === 'cancelled' ? 'failed' as const : 'processing' as const };
	}
	return video.studioMedia?.active === choice ? { videoId: id, status: 'ready' as const, captionTimingReview: video.studioMedia.captionTimingReview } : null;
}

export async function publishStudioDraft(
	c: AppContext, bucket: R2Bucket, source: VideoObject, ownerId: string, userId: string, exportId: string,
	steps: typeof draftPublication = draftPublication,
) {
	const originals = c.env.MEDIA_ORIGINALS;
	if (!originals || !c.env.TRANSCODE_QUEUE || !source.channelId) throw new StudioProjectError(503, 'storage_unavailable');
	const channelId = source.channelId;
	const claimKey = draftClaimKey(source.id, exportId);
	const claimResponse = async (claim: Awaited<ReturnType<typeof readDraftClaim>>) => {
		if (claim?.state.completed) {
			const state = await publicationStatus(c, source, exportId, 'draft');
			if (!state) throw new StudioProjectError(404, 'video_not_found');
			return c.json({ success: true, data: { ...state, reused: true } });
		}
		if (claim?.state.completed === false && claim.state.expiresAt > Date.now()) {
			return c.json({ success: true, data: { videoId: exportId, status: 'processing' as const } });
		}
		return undefined;
	};
	const previous = await readDraftClaim(bucket, claimKey);
	const response = await claimResponse(previous);
	if (response) return response;
	const key = studioExportFileKey(source.id, exportId);
	const render = await bucket.head(key);
	if (!render) throw new StudioProjectError(404, 'export_not_found');

	const chargedBefore = previous?.state.sessionCharged ?? false;
	let handoffDone = previous?.state.completed === false && previous.state.handoffDone === true;
	const claimed: DraftClaim = {
		completed: false, sessionCharged: chargedBefore, expiresAt: Date.now() + DRAFT_CLAIM_MS,
		...(handoffDone ? { handoffDone: true } : {}),
	};
	const claim = await bucket.put(claimKey, JSON.stringify(claimed), {
		onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: '*' }, httpMetadata: privateJson,
	});
	if (!claim) {
		const concurrent = await claimResponse(await readDraftClaim(bucket, claimKey));
		if (concurrent) return concurrent;
		throw new StudioProjectError(503, 'publication_retry');
	}

	const drafts = new R2Repository<PublicationVideo>(c.env.videos);
	let claimEtag = claim.etag;
	let completed = false;
	let paidClaim = chargedBefore;
	let releaseAttempted = false;
	const writeClaim = async (state: DraftClaim) => {
		const object = await bucket.put(claimKey, JSON.stringify(state), {
			onlyIf: { etagMatches: claimEtag }, httpMetadata: privateJson,
		});
		if (!object) throw new StudioProjectError(503, 'publication_retry');
		claimEtag = object.etag;
	};
	const releaseClaim = async () => {
		releaseAttempted = true;
		if (handoffDone && !chargedBefore) keepStudioDraftSession(c);
		try {
			await writeClaim({
				completed: false, sessionCharged: chargedBefore || handoffDone, expiresAt: 0,
				...(handoffDone ? { handoffDone: true } : {}),
			});
		} catch (error) {
			if (paidClaim && !chargedBefore) keepStudioDraftSession(c);
			logger.warn('[Studio publish] Could not release draft claim', { videoId: source.id, exportId, error });
		}
	};
	const create = async () => {
		const existing = await drafts.getObject(exportId);
		if (existing && (existing.isDeleted || existing.channelId !== channelId || existing.studioCopiedFrom !== source.id)) {
			throw new StudioProjectError(409, 'video_exists');
		}
		if (handoffDone && !existing) throw new StudioProjectError(404, 'video_not_found');
		const submitted = handoffDone || existing?.uploadStatus === 'ready' || !!(existing && studioTranscodeState(existing));
		if (!chargedBefore) {
			const counts = await channelContentCounts({ SEARCH_DB: c.env.SEARCH_DB }, channelId);
			const alreadyInDrafts = existing?.uploadStatus === 'ready' && existing.isDraft;
			const limit = await steps.checkDraftAllowed(c.env, {
				userId: ownerId, channelId, drafts: Math.max(0, (counts?.value.drafts ?? 0) - (alreadyInDrafts ? 1 : 0)),
			});
			if (limit) {
				c.res = c.json(limit, 402);
				return;
			}
			// Persist admission before media writes so an interrupted request can resume this session.
			await writeClaim({ ...claimed, sessionCharged: true });
			paidClaim = true;
		}
		if (!submitted) {
			await stageDraftOriginal(bucket, originals, key, exportId);
			if (!await steps.completeOriginal(c.env, exportId, render.size, exportId)) throw new StudioProjectError(503, 'storage_unavailable');
			if (!existing) {
				const draft = createUploadRecord({
					videoId: exportId, channelId, userId: ownerId, uploadedBy: userId,
					isPublic: false, title: source.title ?? '', titleLocalized: source.titleLocalized,
					description: source.description ?? undefined, descriptionLocalized: source.descriptionLocalized,
					fileSize: render.size, mimeType: 'video/mp4', bunnyHostname: '', media: initialMedia(['r2'], { videoId: exportId }),
				});
				const created = await c.env.videos.put(exportId, JSON.stringify({ ...draft, isDraft: true, studioCopiedFrom: source.id }), {
					onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' },
				});
				if (!created) throw new StudioProjectError(409, 'video_exists');
			} else if (existing.uploadStatus === 'processing') {
				// A failed completion may have written processing before it delivered either queue message.
				await drafts.updateObject(exportId, (current) => {
					if (current.uploadStatus !== 'processing' || studioTranscodeState(current)) return false;
					current.uploadStatus = 'uploading';
					return true;
				});
			}
			if (!await steps.markUploadComplete(c.env, { videoId: exportId, userId: ownerId, fileSize: render.size, uploadKey: exportId })) {
				throw new StudioProjectError(503, 'publication_retry');
			}
		}
		handoffDone = true;
		await writeClaim({ completed: true, sessionCharged: true });
		completed = true;
		c.res = c.json({ success: true, data: {
			videoId: exportId, status: existing?.uploadStatus === 'ready' ? 'ready' as const : 'processing' as const,
		} });
	};
	try {
		// The claim precedes the gate. A recovery of a previously admitted session skips charging again.
		if (chargedBefore) {
			await create();
			return c.res;
		}
		const refused = await steps.admit(c, async () => {
			try {
				await create();
			} catch (error) {
				// Release the paid claim before the upload gate can refund its session.
				await releaseClaim();
				throw error;
			}
		});
		return refused instanceof Response ? refused : c.res;
	} finally {
		if (!completed && !releaseAttempted) await releaseClaim();
	}
}

/** The draft's copy survives erasure of the edited video's exports. */
async function stageDraftOriginal(bucket: R2Bucket, originals: R2Bucket, key: string, exportId: string) {
	const partKey = originalPartKey(exportId, exportId, 0);
	if (!await originals.head(partKey)) {
		const file = await bucket.get(key);
		if (!file) throw new StudioProjectError(404, 'export_not_found');
		const { readable, writable } = new FixedLengthStream(file.size);
		const stop = new AbortController();
		const piping = file.body.pipeTo(writable, { signal: stop.signal });
		const storing = originals.put(partKey, readable);
		try {
			await Promise.all([piping, storing]);
		} catch (error) {
			stop.abort(error);
			if (!readable.locked) void readable.cancel(error).catch(() => undefined);
			await Promise.allSettled([piping, storing]);
			throw error;
		}
	}
}

export async function replaceStudioMedia(c: AppContext, bucket: R2Bucket, video: VideoObject, exportId: string, mode: 'replace' | 'revert') {
	const source = video as PublicationVideo;
	const current = await publicationStatus(c, video, exportId, mode);
	if (current && current.status !== 'failed') return { ...current, reused: true };
	if (mode === 'revert' && !source.studioMedia?.active) throw new StudioProjectError(409, 'original_already_active');
	if (mode === 'replace' && !await bucket.head(studioExportFileKey(video.id, exportId))) throw new StudioProjectError(404, 'export_not_found');
	if (!await bucket.head(studioOriginalKey(video.id))) throw new StudioProjectError(422, 'source_not_ready');
	const choice: StudioSourceChoice = mode === 'revert' ? 'original' : exportId;
	const spec = mode === 'replace' ? await bucket.get(studioExportSpecKey(video.id, exportId)) : null;
	if (mode === 'replace' && !spec) throw new StudioProjectError(404, 'export_not_found');
	const parsed = spec && studioExportSpecSchema.safeParse(await spec.json());
	if (parsed && !parsed.success) throw new StudioProjectError(422, 'unsupported_project');
	const hasCaptions = async () => {
		if (video.hasSubtitles || video.subtitles?.length) return true;
		if (!c.env.subtitles) return false;
		const [tracks, drafts] = await Promise.all([readTracks(c.env.subtitles, video.id), listDrafts(c.env.subtitles, video.id)]);
		return tracks.length > 0 || drafts.length > 0;
	};
	const captionTimingReview = (parsed?.data?.captionTimingReview && await hasCaptions()) || undefined;
	const result = await enqueueTranscode(c.env as unknown as MediaEnv, video.id, 'upload', { force: true, studioPublish: choice, captionTimingReview });
	if (!result.queued) {
		const latest = await publicationStatus(c, video, exportId, mode);
		if (latest && latest.status !== 'failed') return { ...latest, reused: true };
		if (result.why === 'already processing Studio media' || result.why === 'replacement is being moved') throw new StudioProjectError(409, 'publication_in_progress');
		throw new StudioProjectError(503, 'queue_unavailable');
	}
	return { videoId: video.id, status: 'processing' as const };
}
