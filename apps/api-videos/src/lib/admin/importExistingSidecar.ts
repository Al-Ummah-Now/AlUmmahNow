import type { SubtitleMetadata, SubtitleTrack, VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { patchVideo } from '../videoWrites';
import { SubtitleFileError, SubtitleService } from '../subtitles';
import { storeCustomThumbnail } from '../thumbnail/store';
import { checkThumbnailShape, imageSize, resolveVideoSize } from '../thumbnail/shape';
import { fetchBunnyVideo } from '../processing/loop';
import { bunnyRef } from '../media/providers';
import { MAX_THUMBNAIL_BYTES, type AttachEnv, type ImportSidecars } from './importAttach';

export type ExistingSidecar = { caption: NonNullable<ImportSidecars['captions']>[number] }
	| { thumbnail: NonNullable<ImportSidecars['thumbnail']> };

export type ExistingSidecarOutcome = 'added' | 'unchanged' | 'differs' | 'kept'
	| 'video_gone' | 'processing'
	| { outcome: 'invalid_caption' | 'thumbnail_unreadable' | 'thumbnail_shape'; detail: string };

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
	const metadata = new R2Repository<SubtitleMetadata>(env.subtitles);
	const metadataKey = `${video.id}/metadata.json`;
	const key = `${video.id}/${language}.vtt`;
	const matches = (code: string) => code.toLowerCase() === language;
	const existing = (await metadata.getObject(metadataKey))?.tracks.find(t => matches(t.language))?.language
		?? video.subtitles?.find(t => matches(t.language))?.language
		?? video.subtitleLanguages?.find(matches);
	const before = await env.subtitles.get(existing ? `${video.id}/${existing}.vtt` : key);
	const sameOperation = (file: R2Object | null) => file?.customMetadata?.importOperation === operationId;
	const compare = async (file: R2ObjectBody | null) => file && normalize(await file.text()) === normalize(processed.webvttContent)
		? 'unchanged' as const : 'differs' as const;
	if ((existing || before) && !sameOperation(before)) return compare(before);
	if (!before) {
		// Claim only the empty track. A Studio publish or upload that gets here first always wins.
		const written = await env.subtitles.put(key, processed.webvttContent, {
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'text/vtt' },
			customMetadata: { importOperation: operationId },
		});
		if (!written) {
			const current = await env.subtitles.get(key);
			if (!sameOperation(current)) return compare(current);
		}
	}
	await env.subtitles.put(`${video.id}/original/${language}.${processed.originalFormat}`, caption.content, {
		httpMetadata: { contentType: 'text/plain' }, onlyIf: { etagDoesNotMatch: '*' },
	});
	const track: SubtitleTrack = {
		...processed.track,
		url: `${String(env.Audience ?? '').replace(/\/$/, '')}/api/videos/${video.id}/subtitles/${language}`,
		isDefault: false,
	};
	const registered = await metadata.updateObject(metadataKey, current => {
		if (current.tracks.some(t => matches(t.language))) return false;
		Object.assign(current, service.addTrack(current, track));
		return true;
	}, { initial: () => service.createMetadata(video.id, []) });
	const savedTrack = registered?.tracks.find(t => matches(t.language)) ?? track;
	const patched = await patchVideo(new R2Repository<VideoObject>(env.videos), video.id, fresh => {
		if (fresh.subtitles?.some(t => matches(t.language))) return false;
		return {
			subtitles: [...(fresh.subtitles ?? []), savedTrack],
			hasSubtitles: true,
			subtitleLanguages: [...new Set([...(fresh.subtitleLanguages ?? []), savedTrack.language])],
			dateModified: new Date().toISOString(),
		};
	}, { ownerId: video.userId, gone: v => v.isDeleted === true || v.channelId !== video.channelId });
	if (patched.status !== 'ok') return 'video_gone';
	const final = await env.subtitles.get(key);
	return sameOperation(final) ? 'added' : compare(final);
}
