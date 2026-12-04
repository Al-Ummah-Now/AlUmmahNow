import {
	originalPartKey, studioExportFileKey, studioOriginalKey, type StudioSourceChoice, type VideoObject,
} from '@al-ummah/shared-types';
import type { AppContext } from '../../base';
import { completeOriginal } from '../media/originals';
import { enqueueTranscode, type MediaEnv, type MediaVideo } from '../media/r2-delivery';
import { initialMedia } from '../media/refs';
import R2Repository from '../r2Repo';
import { channelContentCounts } from '../search/ownership';
import { checkDraftAllowed } from '../studioLimits';
import { createUploadRecord } from '../upload/uploadRecord';
import { markUploadComplete } from '../uploads/lifecycle';
import { StudioProjectError } from './projects';

export type StudioPublishMode = 'draft' | 'replace' | 'revert';
type PublicationVideo = MediaVideo & VideoObject & { studioCopiedFrom?: string };

export async function publicationStatus(c: AppContext, source: VideoObject, exportId: string, mode: StudioPublishMode) {
	const draft = mode === 'draft';
	const id = draft ? exportId : source.id;
	const video = await new R2Repository<PublicationVideo>(c.env.videos).getObject(id);
	if (!video || video.isDeleted || video.channelId !== source.channelId || (draft && video.studioCopiedFrom !== source.id)) return null;
	if (draft) {
		return { videoId: id, status: video.uploadStatus === 'ready' ? 'ready' as const : video.uploadStatus === 'failed' ? 'failed' as const : 'processing' as const };
	}
	const choice = mode === 'revert' ? 'original' : exportId;
	if (video.studioMedia?.pending?.choice === choice && video.studioMedia.pending.jobId === video.r2?.jobId) {
		return { videoId: id, status: video.r2.status === 'failed' || video.r2.status === 'cancelled' ? 'failed' as const : 'processing' as const };
	}
	return video.studioMedia?.active === choice ? { videoId: id, status: 'ready' as const } : null;
}

export async function publishStudioDraft(c: AppContext, bucket: R2Bucket, source: VideoObject, ownerId: string, userId: string, exportId: string) {
	const originals = c.env.MEDIA_ORIGINALS;
	if (!originals || !c.env.TRANSCODE_QUEUE || !source.channelId) throw new StudioProjectError(503, 'storage_unavailable');
	const channelId = source.channelId;
	const existing = await publicationStatus(c, source, exportId, 'draft');
	if (existing?.status === 'ready') return c.json({ success: true, data: { ...existing, reused: true } });

	const key = studioExportFileKey(source.id, exportId);
	const render = await bucket.head(key);
	if (!render) throw new StudioProjectError(404, 'export_not_found');
	if (!existing) {
		const counts = await channelContentCounts({ SEARCH_DB: c.env.SEARCH_DB }, channelId);
		const limit = await checkDraftAllowed(c.env, { userId: ownerId, channelId, drafts: counts?.value.drafts ?? 0 });
		if (limit) return c.json(limit, 402);
		const draft = createUploadRecord({
			videoId: exportId, channelId, userId: ownerId, uploadedBy: userId,
			isPublic: false, title: source.title ?? '', titleLocalized: source.titleLocalized,
			description: source.description ?? undefined, descriptionLocalized: source.descriptionLocalized,
			fileSize: render.size, mimeType: 'video/mp4', bunnyHostname: '', media: initialMedia(['r2'], { videoId: exportId }),
		});
		const created = await c.env.videos.put(exportId, JSON.stringify({ ...draft, isDraft: true, studioCopiedFrom: source.id }), {
			onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' },
		});
		if (!created && !await publicationStatus(c, source, exportId, 'draft')) throw new StudioProjectError(409, 'video_exists');
	}

	// Stage the immutable output as an original of the *draft*. It survives erasure of the edited video's exports.
	const partKey = originalPartKey(exportId, exportId, 0);
	if (!await originals.head(partKey)) {
		const file = await bucket.get(key);
		if (!file) throw new StudioProjectError(404, 'export_not_found');
		const { readable, writable } = new FixedLengthStream(file.size);
		const stop = new AbortController();
		try {
			await Promise.all([file.body.pipeTo(writable, { signal: stop.signal }), originals.put(partKey, readable)]);
		} catch (error) {
			stop.abort(error);
			throw error;
		}
	}
	const original = await completeOriginal(c.env, exportId, render.size, exportId);
	if (!original) throw new StudioProjectError(503, 'storage_unavailable');
	await markUploadComplete(c.env, { videoId: exportId, userId: ownerId, fileSize: render.size, uploadKey: exportId });

	const state = await publicationStatus(c, source, exportId, 'draft');
	return c.json({ success: true, data: { ...state, videoId: exportId, status: state?.status ?? 'processing', reused: !!existing } });
}

export async function replaceStudioMedia(c: AppContext, bucket: R2Bucket, video: VideoObject, exportId: string, mode: 'replace' | 'revert') {
	const source = video as PublicationVideo;
	const current = await publicationStatus(c, video, exportId, mode);
	if (current && current.status !== 'failed') return { ...current, reused: true };
	if (mode === 'revert' && !source.studioMedia?.active) throw new StudioProjectError(409, 'original_already_active');
	if (mode === 'replace' && !await bucket.head(studioExportFileKey(video.id, exportId))) throw new StudioProjectError(404, 'export_not_found');
	if (!await bucket.head(studioOriginalKey(video.id))) throw new StudioProjectError(422, 'source_not_ready');
	const choice: StudioSourceChoice = mode === 'revert' ? 'original' : exportId;
	const result = await enqueueTranscode(c.env as unknown as MediaEnv, video.id, 'upload', { force: true, studioPublish: choice });
	if (!result.queued) {
		const latest = await publicationStatus(c, video, exportId, mode);
		if (latest && latest.status !== 'failed') return { ...latest, reused: true };
		if (result.why === 'already processing Studio media' || result.why === 'replacement is being moved') throw new StudioProjectError(409, 'publication_in_progress');
		throw new StudioProjectError(503, 'queue_unavailable');
	}
	return { videoId: video.id, status: 'processing' as const };
}
