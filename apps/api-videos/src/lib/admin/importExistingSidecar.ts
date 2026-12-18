import {
	captionCuesFromVtt, findSubtitleTrack, subtitleTrackKey, subtitleTrackSource, subtitleVideoFields, TransientStorageError, withSubtitleTrack,
	type SubtitleMetadata, type SubtitleTrack, type VideoObject,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { patchVideo } from '../videoWrites';
import { SubtitleFileError, SubtitleService } from '../subtitles';
import { keepPending, subtitleTextHash } from '../subtitles/pending';
import { readTracks, writeTrackFile } from '../subtitles/tracks';
import { storeCustomThumbnail } from '../thumbnail/store';
import { checkThumbnailShape, imageSize, resolveVideoSize } from '../thumbnail/shape';
import { fetchBunnyVideo } from '../processing/loop';
import { bunnyRef } from '../media/providers';
import { MAX_THUMBNAIL_BYTES, type AttachEnv, type ImportSidecars } from './importAttach';

export type ExistingSidecar = { caption: NonNullable<ImportSidecars['captions']>[number] }
	| { thumbnail: NonNullable<ImportSidecars['thumbnail']> };

/**
 * Captions: `added` (the language had none), `added_beside` (it had a machine track, which stays),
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

/** Times an import looks again when the language's captions change under it */
const IMPORT_CAPTION_ATTEMPTS = 4;

const normalize = (text: string) => text.replace(/\r\n?/g, '\n').trim();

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
	const metadataKey = `${video.id}/metadata.json`;
	const plainKey = subtitleTrackKey(video.id, { language });
	const isThisImport = (file: R2Object | null) => file?.customMetadata?.importOperation === operationId;

	// A creator's upload or a Studio publish of this language may land meanwhile: look again and decide on what is there then
	for (let attempt = 0; attempt < IMPORT_CAPTION_ATTEMPTS; attempt++) {
		const stored = await readTracks(env.subtitles, video.id);
		// Tracks from before the metadata file are only on the video record
		const tracks = [...stored, ...(video.subtitles ?? []).filter(t => !findSubtitleTrack(stored, t.language, subtitleTrackSource(t)))];
		const creatorTrack = findSubtitleTrack(tracks, language, 'creator');
		const machineTrack = findSubtitleTrack(tracks, language, 'machine');
		let creatorFile = creatorTrack ? await env.subtitles.get(subtitleTrackKey(video.id, creatorTrack)) : null;
		const machineFile = machineTrack ? await env.subtitles.get(subtitleTrackKey(video.id, machineTrack)) : null;
		if (!creatorTrack) {
			// A file in no track counts as the creator's unless a publish just wrote it: it is never written over
			creatorFile = await env.subtitles.get(subtitleTrackKey(video.id, { language, storedAs: 'creator' }));
			if (!creatorFile && (!machineTrack || machineTrack.storedAs)) {
				const unlisted = await env.subtitles.get(plainKey);
				if (unlisted?.customMetadata?.track !== 'machine') creatorFile = unlisted;
			}
		}
		const sameText = async (file: R2ObjectBody | null) => !!file && normalize(await file.text()) === normalize(processed.webvttContent);

		if (creatorFile && !isThisImport(creatorFile)) {
			const same = await sameText(creatorFile);
			if (same && creatorTrack) return 'unchanged';
			// The same text in no track: an import that stopped before listing it, finished below
			if (!same) return keepPending(env.subtitles, video.id, {
				id: operationId, language, format: processed.track.format, fileSize: processed.track.fileSize,
				cues: captionCuesFromVtt(processed.webvttContent).length,
				hash: await subtitleTextHash(processed.webvttContent),
				addedAt: new Date().toISOString(), addedBy: actorId,
			}, caption.content);
		}
		if (!creatorFile && await sameText(machineFile)) return 'unchanged';

		const place = creatorFile
			? { storedAs: creatorFile.key === plainKey ? undefined : 'creator' as const }
			: await writeTrackFile(env.subtitles, video.id, language, 'creator', processed.webvttContent, { createOnly: true, customMetadata: { importOperation: operationId } });
		if (!place) continue;
		const key = subtitleTrackKey(video.id, { language, ...place });
		await env.subtitles.put(`${video.id}/original/${language}.${processed.originalFormat}`, caption.content, {
			httpMetadata: { contentType: 'text/plain' }, onlyIf: { etagDoesNotMatch: '*' },
		});
		const track: SubtitleTrack = {
			...processed.track,
			...(place.storedAs ? { storedAs: place.storedAs } : {}),
			origin: 'upload',
			url: `${String(env.Audience ?? '').replace(/\/$/, '')}/api/videos/${video.id}/subtitles/${language}`,
			isDefault: false,
		};
		const registered = await new R2Repository<SubtitleMetadata>(env.subtitles).updateObject(metadataKey, current => {
			if (findSubtitleTrack(current.tracks, language, 'creator')) return false;
			Object.assign(current, service.addTrack(current, track));
			return true;
		}, { initial: () => service.createMetadata(video.id, []) });
		const savedTrack = (registered && findSubtitleTrack(registered.tracks, language, 'creator')) ?? track;
		const patched = await patchVideo(new R2Repository<VideoObject>(env.videos), video.id, fresh => {
			if (findSubtitleTrack(fresh.subtitles ?? [], language, 'creator')) return false;
			const fields = subtitleVideoFields(withSubtitleTrack(fresh.subtitles ?? [], savedTrack));
			return {
				...fields,
				subtitleLanguages: [...new Set([...(fresh.subtitleLanguages ?? []), ...fields.subtitleLanguages])],
				dateModified: new Date().toISOString(),
			};
		}, { ownerId: video.userId, gone: v => v.isDeleted === true || v.channelId !== video.channelId });
		if (patched.status !== 'ok') return 'video_gone';
		const written = await env.subtitles.get(key);
		if (isThisImport(written) || await sameText(written)) return machineTrack ? 'added_beside' : 'added';
	}
	throw new TransientStorageError('put', new Error('The captions of this language kept changing during the import'), IMPORT_CAPTION_ATTEMPTS);
}
