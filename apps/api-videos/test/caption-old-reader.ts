/**
 * How the release before caption versions reads a video's captions, as it was (its lib/subtitles/tracks.ts
 * readTrackFile, endpoints/video/subtitlesGet.ts and subtitlesDownload.ts, and the metadata and video
 * record players and embeds list tracks from). It still runs during a rollout and after a rollback, over
 * the files this release writes.
 */
import { findSubtitleTrack, subtitleTrackKey, subtitleTrackKeysByPreference, type SubtitleMetadata, type SubtitleTrackSource } from '@al-ummah/shared-types';
import type { MemoryBucket } from './helpers';

const metadataOf = async (bucket: MemoryBucket, videoId: string) => ((await (await bucket.get(`${videoId}/metadata.json`))?.json()) as SubtitleMetadata | undefined)?.tracks ?? [];

async function readTrackFile(bucket: MemoryBucket, videoId: string, language: string, source?: SubtitleTrackSource) {
	if (source) {
		const track = findSubtitleTrack(await metadataOf(bucket, videoId), language, source);
		return track ? bucket.get(subtitleTrackKey(videoId, track)) : null;
	}
	for (const key of subtitleTrackKeysByPreference(videoId, language)) {
		const file = await bucket.get(key);
		if (file) return file;
	}
	return null;
}

/** Everything a viewer of the old release can get in a language: by format and `?track=`, the download, and the listed tracks. */
export async function oldRelease(e: { subtitles: MemoryBucket; videos: MemoryBucket }, videoId: string, language: string): Promise<Record<string, string>> {
	const served: Record<string, string> = {};
	for (const track of [undefined, 'creator', 'machine'] as const) {
		for (const format of ['vtt', 'srt', 'sbv'] as const) {
			const object =
				format === 'vtt' ? await readTrackFile(e.subtitles, videoId, language, track) : track === 'machine' ? null : await e.subtitles.get(`${videoId}/original/${language}.${format}`);
			served[`${format}${track ? `?track=${track}` : ''}`] = object ? await object.text() : '';
		}
	}
	const own = (tracks: Array<{ language: string }> | undefined) => (tracks ?? []).filter((t) => t.language === language);
	served.metadata = JSON.stringify(own(await metadataOf(e.subtitles, videoId)));
	served.record = JSON.stringify(own((e.videos.read(videoId) as { subtitles?: Array<{ language: string }> }).subtitles));
	return served;
}
