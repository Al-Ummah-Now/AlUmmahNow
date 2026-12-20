/**
 * A video title as every route takes it: the shared safety cap (VIDEO_TITLE_MAX, per language), the
 * one error code, and the review item of an import that came with a longer title.
 */
import 'chanfana'; // adds .openapi() to zod (see chanfana-params.ts)
import { z } from 'zod';
import {
	hasOverlongVideoTitle,
	reportNeedsAction,
	resolveNeedsAction,
	VIDEO_TITLE_MAX,
	VIDEO_TITLE_TOO_LONG,
	videoTitleTooLong,
	type ErrorReporterEnv,
	type ExecutionContextLike,
} from '@al-ummah/shared-types';

/** One title text. Over the cap it is refused with `title_too_long` (base/ValidatedRoute.ts), never cut. */
export const videoTitleText = (description?: string) => {
	const text = z.string().refine((value) => !videoTitleTooLong(value), { error: VIDEO_TITLE_TOO_LONG }).openapi({ maxLength: VIDEO_TITLE_MAX });
	return description ? text.describe(description) : text;
};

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
