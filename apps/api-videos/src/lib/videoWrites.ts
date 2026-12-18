/**
 * Writing fields of the video JSON (`videos/<id>`) safely.
 *
 * The video JSON has many writers at once: viewers' comments and likes, the
 * view counter's flushes, the owner's edits, upload and processing status.
 * A blind get → put drops whatever another writer stored in between
 * (docs/architecture/SCALABILITY-AUDIT.md, AV-2/AV-3), so every writer
 * applies its change to the fresh object with a conditional write
 * (`R2Repository.updateObject`).
 */
import R2Repository from './r2Repo';
import type { StudioMediaState, VideoObject } from '@al-ummah/shared-types';

type VideoWithStudioMedia = VideoObject & { studioMedia?: StudioMediaState };

function reviewedCaptionTiming(media: StudioMediaState | undefined): StudioMediaState | undefined {
	if (!media || (!media.captionTimingReview && !media.pending?.captionTimingReview)) return undefined;
	return {
		...media,
		captionTimingReview: undefined,
		...(media.pending ? { pending: { ...media.pending, captionTimingReview: undefined } } : {}),
	};
}

export type VideoPatchResult<V> =
	| { status: 'ok'; video: V; previous: V; changed: boolean }
	| { status: 'missing' }
	| { status: 'forbidden' };

/**
 * Applies `patch` (fields, or a function of the fresh video returning the
 * fields, or false for "nothing to change") to the stored video.
 *
 * With `ownerId`, the write only happens when the stored video still belongs
 * to that user. A missing video is never re-created (a delete wins); `gone` says which
 * stored videos count as missing, whoever they belong to by now.
 */
export async function patchVideo<V extends { userId?: string }>(
	repository: R2Repository<V>,
	videoId: string,
	patch: Partial<V> | ((fresh: V) => Partial<V> | false),
	opts: { ownerId?: string; gone?: (fresh: V) => boolean } = {},
): Promise<VideoPatchResult<V>> {
	let previous = undefined as V | undefined;
	let changed = false;
	const { data, rejected } = await repository.updateObjectOrReject<'forbidden' | 'missing'>(videoId, (fresh) => {
		changed = false;
		if (opts.gone?.(fresh)) return { reject: 'missing' };
		if (opts.ownerId !== undefined && fresh.userId !== opts.ownerId) return { reject: 'forbidden' };
		previous = { ...fresh };
		const fields = typeof patch === 'function' ? patch(fresh) : patch;
		if (fields === false) return false;
		Object.assign(fresh, fields);
		if (Object.hasOwn(fields, 'subtitles')) {
			const video = fresh as V & { studioMedia?: StudioMediaState };
			const reviewed = reviewedCaptionTiming(video.studioMedia);
			if (reviewed) video.studioMedia = reviewed;
		}
		changed = true;
		return true;
	});
	if (!data) return { status: 'missing' };
	if (rejected) return { status: rejected };
	return { status: 'ok', video: data, previous: previous ?? data, changed };
}

/**
 * The same owner-checked conditional patch for any JSON record with a
 * `userId` (channels, playlists, livestreams…).
 */
export const patchOwnedRecord = patchVideo;

export function clearStudioCaptionTimingReview(videos: R2Bucket, videoId: string, ownerId?: string) {
	return patchVideo(new R2Repository<VideoWithStudioMedia>(videos), videoId, (video) => {
		const reviewed = reviewedCaptionTiming(video.studioMedia);
		return reviewed ? { studioMedia: reviewed } : false;
	}, { ownerId, gone: (video) => video.isDeleted === true });
}
