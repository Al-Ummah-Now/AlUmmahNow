/**
 * A caption file someone brings to a video (uploaded, or imported) becomes a caption version
 * (lib/captions/versions.ts) and is published. Used by the subtitle upload endpoint, an accepted
 * import (pending.ts), the importer's sidecars and the YouTube import.
 */
import { publishedSubtitleTrack, subtitleTrackSource, type SubtitleTrack, type VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { ensureVersions } from '../captions/versionAdopt';
import { addFileVersion, publishVersion, type CaptionVersionsEnv } from '../captions/versions';
import { SubtitleService } from './index';
import { readTracks } from './tracks';

export interface StoreSubtitleInput {
	/** The subtitle file as text (.srt, .vtt, .sbv) */
	file: string;
	language: string;
	label?: string;
	isDefault?: boolean;
	/** The file replaces the creator's track of the language: its name stays */
	keepName?: boolean;
	/** Who added it (recorded on the version and the track) */
	userId: string;
	/**
	 * An import nobody presses Publish for: it never takes the place of what viewers see (it is then a
	 * version beside it), and the same file brought again is the same version
	 */
	automatic?: boolean;
}

export type StoreSubtitleResult =
	| { status: 'ok'; track: SubtitleTrack; video: VideoObject; versionId: string }
	| { status: 'missing' };

export async function storeSubtitleTrack(env: CaptionVersionsEnv, video: Pick<VideoObject, 'id'>, input: StoreSubtitleInput): Promise<StoreSubtitleResult> {
	const result = await new SubtitleService().processSubtitle(input.file, input.language, input.userId);
	const videos = new R2Repository<VideoObject>(env.videos);
	if (!(await videos.getObject(video.id))) return { status: 'missing' };
	await ensureVersions(env, video.id);

	const before = input.keepName ? publishedSubtitleTrack(await readTracks(env.subtitles, video.id), input.language) : undefined;
	const kept = before && subtitleTrackSource(before) === 'creator' ? before.label : undefined;
	const version = await addFileVersion(env, {
		videoId: video.id,
		language: input.language,
		kind: input.automatic || input.keepName ? 'import' : 'upload',
		vtt: result.webvttContent,
		original: input.file,
		format: result.originalFormat,
		label: kept ?? input.label,
		userId: input.userId,
		once: input.automatic,
	});
	const { tracks } = await publishVersion(env, { videoId: video.id, id: version.id, userId: input.userId, makeDefault: input.isDefault, onlyIfNone: input.automatic });

	const saved = await videos.getObject(video.id);
	const track = publishedSubtitleTrack(tracks, input.language);
	if (!saved || !track) return { status: 'missing' };
	const { longCuesSplit } = result.track;
	return { status: 'ok', versionId: version.id, video: saved, track: { ...track, ...(longCuesSplit && track.versionId === version.id ? { longCuesSplit } : {}) } };
}
