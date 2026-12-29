import {
	captionCuesFromVtt, subtitleTrackSource, type VideoObject,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { patchVideo } from '../videoWrites';
import { SubtitleFileError, SubtitleService } from '../subtitles';
import { keepPending } from '../subtitles/pending';
import { readPublishedTrack } from '../subtitles/tracks';
import { ensureVersions } from '../captions/versionAdopt';
import { addFileVersion, captionTextHash, publishVersion, type CaptionVersionsEnv } from '../captions/versions';
import { storeCustomThumbnail } from '../thumbnail/store';
import { checkThumbnailShape, imageSize, resolveVideoSize } from '../thumbnail/shape';
import { fetchBunnyVideo } from '../processing/loop';
import { bunnyRef } from '../media/providers';
import { premieredVideos } from '../live/premieres';
import { applyOriginalDate, isPublishedState, originalPublishDate } from '../published';
import { bumpVideoListGenerationNow } from '../videoListCache';
import { MAX_THUMBNAIL_BYTES, type AttachEnv, type ImportSidecars } from './importAttach';

export type ExistingSidecar = { caption: NonNullable<ImportSidecars['captions']>[number] }
	| { thumbnail: NonNullable<ImportSidecars['thumbnail']> };

/**
 * Captions: `added` (the language had none), `added_beside` (viewers see machine captions, which stay: it is a version the creator can publish),
 * `unchanged` (a track has this text), `pending` (the creator's own track differs: Studio asks them),
 * `differs` (they already kept theirs over this text). `kept` is a thumbnail's.
 */
export type ExistingSidecarOutcome = 'added' | 'added_beside' | 'unchanged' | 'pending' | 'differs' | 'kept'
	| 'video_gone' | 'processing'
	| { outcome: 'invalid_caption' | 'thumbnail_unreadable' | 'thumbnail_shape'; detail: string };

/**
 * The outcome as Tools reads it. Released Tools builds fail the step on an outcome they don't know, so
 * the two newer ones go as the older outcome they refine, with a field newer builds read.
 */
export function existingSidecarReply(outcome: Exclude<ExistingSidecarOutcome, object>): { outcome: string; machineTrackKept?: true; pending?: true } {
	if (outcome === 'added_beside') return { outcome: 'added', machineTrackKept: true };
	if (outcome === 'pending') return { outcome: 'differs', pending: true };
	return { outcome };
}

/**
 * The original publish date of a video that is already uploaded: `added` when it had none, `unchanged`
 * when it has this one, `kept` when it has another or a person chose its date here.
 */
export async function attachExistingDate(env: AttachEnv, video: VideoObject, date: string): Promise<'added' | 'unchanged' | 'kept' | 'video_gone'> {
	let outcome: 'added' | 'unchanged' | 'kept' = 'kept';
	const premiered = (await premieredVideos(env, [video.id])).has(video.id);
	const saved = await patchVideo(new R2Repository<VideoObject>(env.videos), video.id, (fresh) => {
		const known = originalPublishDate(fresh);
		outcome = !known ? 'added' : Date.parse(known) === Date.parse(date) ? 'unchanged' : 'kept';
		if (outcome !== 'added') return false;
		applyOriginalDate(fresh, date, premiered);
		// A schedule or premiere set here: the date is kept for "Use original dates", its own date stays
		if (premiered || fresh.publishedViaSchedule) outcome = 'kept';
		return {};
	}, { ownerId: video.userId, gone: (v) => v.isDeleted === true || v.channelId !== video.channelId });
	if (saved.status !== 'ok') return 'video_gone';
	if (saved.changed && isPublishedState(saved.video)) await bumpVideoListGenerationNow(env);
	return outcome;
}

export async function attachExistingSidecar(
	env: AttachEnv, video: VideoObject, input: ExistingSidecar, operationId: string, actorId: string,
): Promise<ExistingSidecarOutcome> {
	if ('caption' in input) return addCaption(env, video, input.caption, operationId, actorId);
	const canReplace = (v: VideoObject) => {
		if (v.thumbnailType === 'custom' || v.thumbnailSource === 'selected') return false;
		// A legacy image or frame without recorded provenance may have been chosen by hand.
		const legacyUrl = (v as VideoObject & { thumbnail?: string }).thumbnail;
		return !legacyUrl && (v.thumbnailSource === 'generated' || (!v.thumbnailUrl && !Object.values(v.thumbnailSizes ?? {}).some(Boolean)));
	};
	const alreadyAdded = (v: VideoObject) => v.importThumbnail?.operationId === operationId && v.importThumbnail.url === v.thumbnailUrl;
	if (alreadyAdded(video)) return 'added';
	if (!canReplace(video)) return 'kept';
	if (video.uploadStatus !== 'ready') return 'processing';
	let binary: string;
	try {
		binary = atob(input.thumbnail.data);
	} catch {
		return { outcome: 'thumbnail_unreadable', detail: 'The thumbnail data is not valid base64.' };
	}
	if (binary.length > MAX_THUMBNAIL_BYTES) {
		return {
			outcome: 'thumbnail_unreadable',
			detail: `The decoded thumbnail is ${binary.length} bytes. The limit is ${MAX_THUMBNAIL_BYTES} bytes (6 MiB).`,
		};
	}
	const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
	const dims = imageSize(bytes);
	if (!dims) return { outcome: 'thumbnail_unreadable', detail: 'Could not read JPEG, PNG, or WebP dimensions from the thumbnail.' };
	const bunnyId = bunnyRef(video as never);
	const size = await resolveVideoSize(video, async () => bunnyId ? fetchBunnyVideo(env as never, bunnyId, video as never) : null);
	const shape = checkThumbnailShape(dims, size);
	if (!shape.ok) return { outcome: 'thumbnail_shape', detail: shape.error! };
	const mime = input.thumbnail.mimeType;
	const stored = await storeCustomThumbnail(env as never, video.id, bytes.buffer, {
		type: mime,
		extension: mime.endsWith('png') ? 'png' : mime.endsWith('webp') ? 'webp' : 'jpg',
	});
	const result = await patchVideo(new R2Repository<VideoObject>(env.videos), video.id, (fresh): Partial<VideoObject> | false => {
		if (!canReplace(fresh)) return false;
		return {
			thumbnailUrl: stored.thumbnailUrl, thumbnailSizes: stored.thumbnailSizes,
			thumbnailType: 'custom', thumbnailSource: 'selected',
			importThumbnail: { operationId, url: stored.thumbnailUrl }, dateModified: new Date().toISOString(),
		};
	}, { ownerId: video.userId, gone: v => v.isDeleted === true || v.channelId !== video.channelId });
	if (result.status !== 'ok') return 'video_gone';
	return alreadyAdded(result.video) ? 'added' : 'kept';
}

async function addCaption(
	env: AttachEnv, video: VideoObject, caption: NonNullable<ImportSidecars['captions']>[number], operationId: string, actorId: string,
): Promise<ExistingSidecarOutcome> {
	const service = new SubtitleService();
	const language = caption.language.toLowerCase();
	let processed: Awaited<ReturnType<SubtitleService['processSubtitle']>>;
	try {
		processed = await service.processSubtitle(caption.content, language, actorId);
	} catch (error) {
		// SubtitleFileError contains validation diagnostics. Other exceptions can contain file text or internal details.
		const detail = error instanceof SubtitleFileError ? error.message.slice(0, 300).replace(/[\p{Cc}\s]+/gu, ' ').trim() : '';
		return { outcome: 'invalid_caption', detail: detail || 'The caption file could not be read as SRT, VTT, or SBV' };
	}
	const fresh = await new R2Repository<VideoObject>(env.videos).getObject(video.id);
	if (!fresh || fresh.isDeleted === true || fresh.channelId !== video.channelId) return 'video_gone';

	const versions = env as unknown as CaptionVersionsEnv;
	const requestKey = `import|${operationId}|${language}`;
	const rows = (await ensureVersions(versions, video.id)).filter((r) => r.language.toLowerCase() === language);
	const mine = rows.find((r) => r.request_key === requestKey);
	const live = rows.find((r) => Number(r.published) === 1);
	const hash = await captionTextHash(processed.webvttContent);
	if (live && live.id !== mine?.id) {
		const file = await readPublishedTrack(env.subtitles, video.id, language);
		if (file && (await captionTextHash(await file.file.text())) === hash) return 'unchanged';
		// The creator's own captions: they decide
		if (file?.track && subtitleTrackSource(file.track) === 'creator') return keepPending(env.subtitles, video.id, {
			id: operationId, language, format: processed.track.format, fileSize: processed.track.fileSize,
			cues: captionCuesFromVtt(processed.webvttContent).length,
			hash, addedAt: new Date().toISOString(), addedBy: actorId,
		}, caption.content);
	}
	const version = mine ?? await addFileVersion(versions, {
		videoId: video.id, language, kind: 'import', vtt: processed.webvttContent, original: caption.content,
		format: processed.originalFormat, userId: actorId, once: true, requestKey,
	});
	// Never in place of what viewers see, also when somebody publishes in this very moment
	const { row } = await publishVersion(versions, { videoId: video.id, id: version.id, userId: actorId, onlyIfNone: true });
	return Number(row.published) === 1 ? 'added' : 'added_beside';
}
