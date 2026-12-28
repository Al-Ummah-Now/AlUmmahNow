import {
	captionDraftKey, hasCaptionQuranMarkers, originalPartKey, sliceCaptionCueList, sliceCaptionCues,
	studioExportFileKey, studioExportPrefix, studioExportSpecKey, studioExportSpecSchema, studioOriginalKey, studioTranscodeState,
	publishedSubtitleTracks, subtitleTrackKey, subtitleTrackSource, subtitleVideoFields,
	type CaptionDraft, type ShortExtractVisibility, type StudioSourceChoice, type SubtitleMetadata, type SubtitleTrack,
	type VideoExtractedFrom, type VideoObject,
} from '@al-ummah/shared-types';
import type { AppContext } from '../../base';
import { listDrafts } from '../captions/drafts';
import { readTracks } from '../subtitles/tracks';
import { containsQuranText } from '../captions/sources';
import { completeOriginal } from '../media/originals';
import { enqueueTranscode, type MediaEnv, type MediaVideo } from '../media/r2-delivery';
import { initialMedia } from '../media/refs';
import R2Repository from '../r2Repo';
import { channelContentCounts } from '../search/ownership';
import { checkDraftAllowed } from '../studioLimits';
import { SubtitleService } from '../subtitles';
import { createUploadRecord } from '../upload/uploadRecord';
import { markUploadComplete } from '../uploads/lifecycle';
import { uploadVisibility } from '../visibility';
import { keepStudioDraftSession, uploadSessionLimitMiddleware } from '../../middleware/upload-limits';
import { logger } from '../logger';
import { StudioProjectError } from './projects';

export type StudioPublishMode = 'draft' | 'replace' | 'revert';
type PublicationVideo = MediaVideo & VideoObject & { studioCopiedFrom?: string; extractedFrom?: VideoExtractedFrom };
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
	admit: uploadSessionLimitMiddleware({ anyMethod: true }),
	checkDraftAllowed,
	completeOriginal,
	markUploadComplete,
};
export type DraftPublishSteps = typeof draftPublication;

export interface PublishRenderedDraftOptions {
	format?: 'short' | 'video';
	title?: string;
	description?: string;
	visibility?: ShortExtractVisibility;
	extractedFrom?: VideoExtractedFrom;
	copyCaptions?: boolean;
}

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

/**
 * Slices what a source video's viewers see in each language (WebVTT), and the channel's current
 * captions where they are not published or have later corrections (parsed cues), to
 * `[startSec, endSec]` for the new Short. Published stays published (preserving Quran markers), the
 * rest stays unpublished. They become the Short's own caption versions the first time its captions are
 * worked on (lib/captions/versionAdopt.ts).
 */
async function copyShortCaptions(
	c: AppContext,
	source: VideoObject,
	newVideoId: string,
	userId: string,
	startSec: number,
	endSec: number,
): Promise<void> {
	const subtitles = c.env.subtitles;
	if (!subtitles) return;
	const [allTracks, drafts] = await Promise.all([
		readTracks(subtitles, source.id),
		listDrafts(subtitles, source.id),
	]);
	const tracks = publishedSubtitleTracks(allTracks);
	const now = new Date().toISOString();
	const service = new SubtitleService();
	const apiBaseUrl = (() => {
		try {
			return new URL(c.req.url).origin;
		} catch {
			return '';
		}
	})();

	const copiedTracks: SubtitleTrack[] = [];
	for (const track of tracks) {
		if (track.status && track.status !== 'ready') continue;
		const raw = await subtitles.get(subtitleTrackKey(source.id, track));
		if (!raw) continue;
		const vtt = await raw.text();
		const sliced = sliceCaptionCues(vtt, startSec, endSec);
		if (!sliced || !sliced.includes(' --> ')) continue;
		const hasMarkers = hasCaptionQuranMarkers(sliced);
		const isQtr = track.machineTranslation === true || raw.customMetadata?.qtr === '1';
		await subtitles.put(subtitleTrackKey(newVideoId, { language: track.language }), sliced, {
			httpMetadata: { contentType: 'text/vtt' },
			customMetadata: { track: subtitleTrackSource(track), ...(hasMarkers ? { quran: '1', ...(isQtr ? { qtr: '1' } : {}) } : {}) },
		});
		copiedTracks.push({
			id: crypto.randomUUID(),
			language: track.language,
			label: track.label || service.getLanguageLabel(track.language),
			kind: track.kind ?? 'subtitles',
			isDefault: track.isDefault ?? false,
			isAutoGenerated: track.isAutoGenerated,
			...(track.origin ? { origin: track.origin } : {}),
			...(track.machineTranslation ? { machineTranslation: true, ...(track.sourceLanguage ? { sourceLanguage: track.sourceLanguage } : {}) } : {}),
			...(track.version !== undefined || track.versionId ? { version: 1 } : {}),
			...(track.draftOrigin ? { draftOrigin: track.draftOrigin } : {}),
			hasQuranText: containsQuranText(sliced),
			uploadedBy: userId,
			uploadedAt: now,
			fileSize: new TextEncoder().encode(sliced).length,
			format: 'vtt',
			url: `${apiBaseUrl}/api/videos/${newVideoId}/subtitles/${track.language}`,
			status: 'ready',
		});
	}

	if (copiedTracks.length > 0) {
		const metadata = await new R2Repository<SubtitleMetadata>(subtitles).updateObject(
			`${newVideoId}/metadata.json`,
			(current) => {
				let next = current;
				for (const track of copiedTracks) next = service.addTrack(next, track);
				Object.assign(current, next);
			},
			{ initial: () => service.createMetadata(newVideoId, []) },
		);
		const tracksToSave = metadata?.tracks ?? copiedTracks;
		await new R2Repository<PublicationVideo>(c.env.videos).updateObject(newVideoId, (video) => {
			Object.assign(video, subtitleVideoFields(tracksToSave));
			video.dateModified = now;
			return true;
		});
	}

	const startMs = Math.round(startSec * 1000);
	const endMs = Math.round(endSec * 1000);
	for (const draft of drafts) {
		// The very text viewers see is copied above
		const live = tracks.find((t) => t.language.toLowerCase() === draft.language.toLowerCase());
		if (live && draft.version === (live.versionEdit ?? live.version)) continue;
		const slicedCues = sliceCaptionCueList(draft.cues, startMs, endMs);
		if (!slicedCues.length) continue;
		const copiedDraft: CaptionDraft = {
			v: 1,
			videoId: newVideoId,
			language: draft.language,
			version: 1,
			kind: draft.kind,
			...(draft.sourceLanguage ? { sourceLanguage: draft.sourceLanguage } : {}),
			...(draft.sourceTrack ? { sourceTrack: draft.sourceTrack } : {}),
			origin: draft.origin,
			edited: draft.edited,
			cues: slicedCues,
			createdAt: now,
			updatedAt: now,
			updatedBy: userId,
		};
		await subtitles.put(captionDraftKey(newVideoId, draft.language), JSON.stringify(copiedDraft), {
			httpMetadata: { contentType: 'application/json' },
		});
	}
}

export async function publishRenderedDraft(
	c: AppContext,
	bucket: R2Bucket,
	source: VideoObject,
	ownerId: string,
	userId: string,
	exportId: string,
	options: PublishRenderedDraftOptions = {},
	steps: DraftPublishSteps = draftPublication,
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

	const visibility = options.visibility ?? 'draft';
	const isDraft = visibility === 'draft';
	const visFlags = uploadVisibility(isDraft, isDraft ? undefined : visibility, false);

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
	let result: Response | undefined;
	const setResult = (res: Response) => {
		result = res;
		if (c.req.method === 'POST') c.res = res;
	};
	const create = async () => {
		const existing = await drafts.getObject(exportId);
		if (existing && (existing.isDeleted || existing.channelId !== channelId || existing.studioCopiedFrom !== source.id)) {
			throw new StudioProjectError(409, 'video_exists');
		}
		if (handoffDone && !existing) throw new StudioProjectError(404, 'video_not_found');
		const submitted = handoffDone || existing?.uploadStatus === 'ready' || !!(existing && studioTranscodeState(existing));
		if (!chargedBefore) {
			if (isDraft) {
				const counts = await channelContentCounts({ SEARCH_DB: c.env.SEARCH_DB }, channelId);
				const alreadyInDrafts = existing?.uploadStatus === 'ready' && existing.isDraft;
				const limit = await steps.checkDraftAllowed(c.env, {
					userId: ownerId, channelId, drafts: Math.max(0, (counts?.value.drafts ?? 0) - (alreadyInDrafts ? 1 : 0)),
				});
				if (limit) {
					setResult(c.json(limit, 402));
					return;
				}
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
					isPublic: visFlags.isPublic,
					...(visFlags.isUnlisted ? { isUnlisted: true } : {}),
					title: options.title !== undefined ? options.title : (source.title ?? ''),
					titleLocalized: options.title !== undefined ? undefined : source.titleLocalized,
					description: options.description !== undefined ? options.description : (source.description ?? undefined),
					descriptionLocalized: options.description !== undefined ? undefined : source.descriptionLocalized,
					...(options.format ? { format: options.format } : {}),
					...(options.format === 'short' && source.category ? { category: source.category as never } : {}),
					...(options.format === 'short' && source.tags?.length ? { tags: source.tags.join(',') } : {}),
					fileSize: render.size, mimeType: 'video/mp4', bunnyHostname: '', media: initialMedia(['r2'], { videoId: exportId }),
				});
				const created = await c.env.videos.put(
					exportId,
					JSON.stringify({
						...draft,
						...(isDraft ? { isDraft: true } : {}),
						studioCopiedFrom: source.id,
						...(options.extractedFrom ? { extractedFrom: options.extractedFrom } : {}),
					}),
					{ onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' } },
				);
				if (!created) throw new StudioProjectError(409, 'video_exists');
			} else if (existing.uploadStatus === 'processing') {
				// A failed completion may have written processing before it delivered either queue message.
				await drafts.updateObject(exportId, (current) => {
					if (current.uploadStatus !== 'processing' || studioTranscodeState(current)) return false;
					current.uploadStatus = 'uploading';
					return true;
				});
			}
			if (options.copyCaptions && options.extractedFrom) {
				await copyShortCaptions(c, source, exportId, userId, options.extractedFrom.startSec, options.extractedFrom.endSec).catch((error) => {
					logger.warn('[Studio publish] Could not copy sliced captions to Short', {
						sourceVideoId: source.id, newVideoId: exportId, error: error instanceof Error ? error.message : String(error),
					});
				});
			}
			if (!await steps.markUploadComplete(c.env, { videoId: exportId, userId: ownerId, fileSize: render.size, uploadKey: exportId })) {
				throw new StudioProjectError(503, 'publication_retry');
			}
		}
		handoffDone = true;
		await writeClaim({ completed: true, sessionCharged: true });
		completed = true;
		setResult(c.json({ success: true, data: {
			videoId: exportId, status: existing?.uploadStatus === 'ready' ? 'ready' as const : 'processing' as const,
		} }));
	};
	try {
		// The claim precedes the gate. A recovery of a previously admitted session skips charging again.
		if (chargedBefore) {
			await create();
			return result ?? c.res;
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
		return refused instanceof Response ? refused : (result ?? c.res);
	} finally {
		if (!completed && !releaseAttempted) await releaseClaim();
	}
}

export async function publishStudioDraft(
	c: AppContext, bucket: R2Bucket, source: VideoObject, ownerId: string, userId: string, exportId: string,
	steps: DraftPublishSteps = draftPublication,
) {
	return publishRenderedDraft(c, bucket, source, ownerId, userId, exportId, {}, steps);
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

export async function replaceStudioMedia(c: AppContext, bucket: R2Bucket, video: VideoObject, exportId: string, mode: 'replace' | 'revert', userId: string) {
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
	const result = await enqueueTranscode(c.env as unknown as MediaEnv, video.id, 'upload', { force: true, studioPublish: choice, replacedBy: userId, captionTimingReview });
	if (!result.queued) {
		const latest = await publicationStatus(c, video, exportId, mode);
		if (latest && latest.status !== 'failed') return { ...latest, reused: true };
		if (result.why === 'already processing Studio media' || result.why === 'replacement is being moved') throw new StudioProjectError(409, 'publication_in_progress');
		throw new StudioProjectError(503, 'queue_unavailable');
	}
	return { videoId: video.id, status: 'processing' as const };
}
