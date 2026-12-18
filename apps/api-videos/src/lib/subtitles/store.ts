/**
 * Storing a creator's subtitle track on a video (a machine track of the language stays): the WebVTT file, the original as a
 * backup, the track in the subtitle metadata and on the video record. Used by
 * the subtitle upload endpoint and by the YouTube import (captions brought
 * from YouTube, lib/youtube-import/jobs.ts).
 */
import { findSubtitleTrack, subtitleVideoFields, type SubtitleMetadata, type SubtitleTrack, type VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { patchVideo } from '../videoWrites';
import { SubtitleService } from './index';
import { writeTrackFile } from './tracks';

export interface StoreSubtitleInput {
	/** The subtitle file as text (.srt, .vtt, .sbv) */
	file: string;
	language: string;
	label?: string;
	isDefault?: boolean;
	/** The file replaces the creator's track of the language: its name and default stay */
	keepNameAndDefault?: boolean;
	/** Who added it (recorded on the track) */
	userId: string;
	/** Origin the track URL is served from (the API's own) */
	apiBaseUrl: string;
}

export type StoreSubtitleResult =
	| { status: 'ok'; track: SubtitleTrack; video: VideoObject }
	| { status: 'missing' | 'forbidden' };

export async function storeSubtitleTrack(
	env: { videos: R2Bucket; subtitles: R2Bucket },
	video: Pick<VideoObject, 'id' | 'userId'>,
	input: StoreSubtitleInput,
): Promise<StoreSubtitleResult> {
	const subtitleService = new SubtitleService();
	const videoId = video.id;
	const result = await subtitleService.processSubtitle(input.file, input.language, input.userId);

	const place = await writeTrackFile(env.subtitles, videoId, input.language, 'creator', result.webvttContent);
	// The original file, as a backup
	await env.subtitles.put(`${videoId}/original/${input.language}.${result.originalFormat}`, input.file, { httpMetadata: { contentType: 'text/plain' } });

	// Subtitles are served by the API itself (no separate CDN)
	const track: SubtitleTrack = {
		...result.track,
		...place,
		origin: 'upload',
		url: `${input.apiBaseUrl}/api/videos/${videoId}/subtitles/${input.language}`,
		label: input.label || result.track.label,
		isDefault: input.isDefault || false,
	};

	// Conditional writes (SCALABILITY-AUDIT AV-3): two languages stored at once both
	// stay, and concurrent changes to the video are not overwritten.
	const metadata = await new R2Repository<SubtitleMetadata>(env.subtitles).updateObject(
		`${videoId}/metadata.json`,
		(current) => {
			const replaced = input.keepNameAndDefault ? findSubtitleTrack(current.tracks, input.language, 'creator') : undefined;
			Object.assign(current, subtitleService.addTrack(current, replaced ? { ...track, label: replaced.label, isDefault: !!replaced.isDefault } : track));
		},
		{ initial: () => subtitleService.createMetadata(videoId, []) },
	);

	const saved = await patchVideo(
		new R2Repository<VideoObject>(env.videos),
		videoId,
		{
			...subtitleVideoFields(metadata.tracks),
			dateModified: new Date().toISOString(),
		},
		{ ownerId: video.userId },
	);
	if (saved.status !== 'ok') return { status: saved.status === 'forbidden' ? 'forbidden' : 'missing' };
	return { status: 'ok', track: findSubtitleTrack(metadata.tracks, input.language, 'creator') ?? track, video: saved.video as VideoObject };
}
