/**
 * A video title as every route takes it: the shared safety cap (VIDEO_TITLE_MAX, per language), the
 * one error code, and the review item of an import that came with a longer title.
 */
import 'chanfana'; // adds .openapi() to zod (see chanfana-params.ts)
import { z } from 'zod';
import {
	hasOverlongVideoTitle,
	longerThan,
	PLAYLIST_TITLE_MAX,
	POST_TITLE_MAX,
	reportNeedsAction,
	resolveNeedsAction,
	TITLE_TOO_LONG,
	VIDEO_TITLE_MAX,
	VIDEO_TITLE_TOO_LONG,
	type ErrorReporterEnv,
	type ExecutionContextLike,
} from '@al-ummah/shared-types';

/** A text with a cap: over it the request is refused with `code` (base/ValidatedRoute.ts), never cut. */
export const cappedText = (max: number, code: string, description?: string) => {
	const text = z.string().refine((value) => !longerThan(value, max), { error: code }).openapi({ maxLength: max });
	return description ? text.describe(description) : text;
};

/** One title text. */
export const videoTitleText = (description?: string) => cappedText(VIDEO_TITLE_MAX, VIDEO_TITLE_TOO_LONG, description);

/** A community post's title (an article's, cards' or a shared link's). */
export const postTitleText = () => cappedText(POST_TITLE_MAX, TITLE_TOO_LONG);

/** A per-language title map ({ en, ar, … }): the cap is each language's own. */
export const videoTitleMap = () => z.record(z.string(), videoTitleText());

type Titled = { title?: string | null; titleLocalized?: Record<string, string | null | undefined> | null };

export const titleReviewKey = (videoId: string) => `video-title-too-long:${videoId}`;

/** An import keeps its whole title; one over the cap is listed for an admin to shorten. True when it was. */
export function flagOverlongImportTitle(env: unknown, ctx: ExecutionContextLike | undefined, videoId: string, video: Titled): boolean {
	if (!hasOverlongVideoTitle(video)) return false;
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: titleReviewKey(videoId),
		source: 'upload',
		title: 'Imported video title is too long',
		message: `The imported title is over ${VIDEO_TITLE_MAX} characters. It was kept whole: shorten it on the video's page.`,
		itemType: 'video',
		itemId: videoId,
		itemUrl: `/videos/${encodeURIComponent(videoId)}`,
	});
	return true;
}

/** After an edit: the review item closes once no language is over the cap any more. */
export function settleTitleReview(env: unknown, ctx: ExecutionContextLike | undefined, videoId: string, before: Titled | null | undefined, after: Titled): void {
	if (before && hasOverlongVideoTitle(before) && !hasOverlongVideoTitle(after)) {
		resolveNeedsAction(env as ErrorReporterEnv, ctx, titleReviewKey(videoId));
	}
}

export const playlistTitleReviewKey = (playlistId: string) => `playlist-title-too-long:${playlistId}`;

/** An imported playlist keeps its whole title too; one over the cap is listed for an admin to shorten. */
export function flagOverlongPlaylistTitle(env: unknown, ctx: ExecutionContextLike | undefined, playlist: { id: string; title: string; channelId?: string | null }): void {
	if (!longerThan(playlist.title, PLAYLIST_TITLE_MAX)) return;
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: playlistTitleReviewKey(playlist.id),
		source: 'queue',
		title: 'Imported playlist title is too long',
		message: `The imported title is over ${PLAYLIST_TITLE_MAX} characters. It was kept whole: shorten it in the playlist's editor.`,
		itemType: 'playlist',
		itemId: playlist.id,
		itemUrl: `/playlists${playlist.channelId ? `?channelId=${encodeURIComponent(playlist.channelId)}` : ''}`,
	});
}

/** After an edit: the playlist's review item closes once its title is within the cap. */
export function settlePlaylistTitleReview(env: unknown, ctx: ExecutionContextLike | undefined, playlistId: string, before: string | undefined, after: string | undefined): void {
	if (longerThan(before, PLAYLIST_TITLE_MAX) && !longerThan(after, PLAYLIST_TITLE_MAX)) {
		resolveNeedsAction(env as ErrorReporterEnv, ctx, playlistTitleReviewKey(playlistId));
	}
}
