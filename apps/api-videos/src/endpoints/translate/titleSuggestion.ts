import { hasClosedCaptionTitleReview, markCaptionTitleDismissed, type BulkCaptionTitleEnv, type CaptionTitleReviewState } from '../../lib/translate/bulk-caption-titles';
import { AdminError, updateVideo } from '../../lib/admin/service';
import { apiError } from '../../lib/api-error';
import { AUTH_DESCRIPTIONS } from '../../lib/openapi-auth';
import { z } from 'zod';
import { hasOnlyPlaceholderTitles, parseCaptionTitleReviewPair, parseTitleSuggestion, TITLE_SUGGESTION_MAX } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { editableVideo } from '../captions/captionDrafts';
import { channelOwnerTier } from '../../lib/creatorTiers';
import { readCaptionSettings } from '../../lib/captions/jobs';
import { inlineTranslateConfigured } from '../../lib/features';
import { ownerOfRecord } from '../../lib/channelAccess';
import { db, TranslateHttpError, type InlineTranslateEnv } from '../../lib/translate/inline';
import { dismissVideoTitleSuggestion, hasTitleCaptions, readVideoTitleSuggestion, saveVideoTitleSuggestion, suggestCaptionTitle, titleCaptionSource } from '../../lib/translate/title-suggestion';

const params = z.object({ videoId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const pair = z.object({ ar: z.string().max(TITLE_SUGGESTION_MAX), en: z.string().max(TITLE_SUGGESTION_MAX) });
const reviewPair = pair.partial();
const data = (schema: z.ZodType) => ({ 'application/json': { schema: z.object({ success: z.literal(true), data: schema }) } });

export class CaptionTitleStatus extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Read the saved title suggestion or check for captions',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params },
		responses: { 200: { description: 'Title review and caption readiness', content: data(z.object({ ready: z.boolean(), suggestion: reviewPair.optional(), dismissed: z.literal(true).optional() })) } },
	};

	async handle(c: AppContext) {
		const validated = await this.getValidatedData<typeof this.schema>();
		return handleCaptionTitle(c, validated.params.videoId, this.getUserId(c), 'read');
	}
}

export class CaptionTitleSuggest extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Suggest Arabic and English titles from the video’s captions',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params },
		responses: { 200: { description: 'Suggested titles for review', content: data(reviewPair) } },
	};

	async handle(c: AppContext) {
		const validated = await this.getValidatedData<typeof this.schema>();
		return handleCaptionTitle(c, validated.params.videoId, this.getUserId(c), 'generate');
	}
}

export class CaptionTitleDismiss extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Dismiss a saved title suggestion',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params },
		responses: { 200: { description: 'Suggestion dismissed', content: data(z.object({ dismissed: z.literal(true) })) } },
	};

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return handleCaptionTitle(c, params.videoId, this.getUserId(c), 'dismiss');
	}
}

export class CaptionTitleApply extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Apply an accepted caption title to a video with a placeholder title',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params, body: { content: { 'application/json': { schema: pair.extend({ expected: z.string().min(1).max(500) }) } } } },
		responses: { 200: { description: 'Title saved', content: data(pair) } },
	};

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		const titles = parseTitleSuggestion({ en: body.en, ar: body.ar });
		if (!titles) return apiError(c, 400, 'invalid_title');
		const video = access.video;
		try {
			await updateVideo(c.env as never, video.id, { title: titles.en, titleLocalized: { ...titles } },
				{ expected: body.expected, channelId: video.channelId ?? null });
			return c.json({ success: true, data: titles });
		} catch (error) {
			if (error instanceof AdminError) return apiError(c, error.status, error.code);
			throw error;
		}
	}
}

async function handleCaptionTitle(c: AppContext, videoId: string, userId: string, action: 'read' | 'generate' | 'dismiss') {
	const access = await editableVideo(c, videoId, userId);
	if ('response' in access) return access.response;
	const video = access.video;
	if (video.isDeleted) return apiError(c, 404, 'video_not_found');
	if (!hasOnlyPlaceholderTitles(video.title, video.titleLocalized)) return apiError(c, 409, 'title_changed');
	const env = c.env as unknown as InlineTranslateEnv;
	try {
		const subtitles = c.env.subtitles;
		if (!subtitles) return apiError(c, 404, 'feature_off', { feature: 'inlineTranslate' });
		if (hasClosedCaptionTitleReview(video as CaptionTitleReviewState)) {
			if (action === 'generate') return apiError(c, 409, 'title_suggestion_dismissed');
			return c.json({ success: true, data: action === 'dismiss' ? { dismissed: true } : { ready: false, dismissed: true } });
		}
		const owner = () => ownerOfRecord(c.env as never, video);
		const saved = await readVideoTitleSuggestion(subtitles, videoId, owner);
		if (action === 'dismiss') {
			if (!saved) return apiError(c, 409, 'captions_unavailable');
			if (!(await markCaptionTitleDismissed(c.env as unknown as BulkCaptionTitleEnv, videoId, video))) return apiError(c, 409, 'title_changed');
			await dismissVideoTitleSuggestion(subtitles, videoId);
			return c.json({ success: true, data: { dismissed: true } });
		}
		if (saved && 'dismissed' in saved) {
			if (action === 'generate') return apiError(c, 409, 'title_suggestion_dismissed');
			return c.json({ success: true, data: { ready: false, dismissed: true } });
		}
		const review = saved && 'suggestion' in saved ? parseCaptionTitleReviewPair(saved.suggestion) : null;
		if (review) return c.json({ success: true, data: action === 'read' ? { ready: true, suggestion: review } : review });

		const ownerId = await owner();
		if (!ownerId) return apiError(c, 403, 'forbidden');
		const tier = await channelOwnerTier(db(env), ownerId);
		if (!tier?.unlimited && !(tier && tier.captionMinutesMonth > 0)) return apiError(c, 402, 'upgrade_required');
		if (!inlineTranslateConfigured(c.env as never, await readCaptionSettings(env))) {
			return apiError(c, 404, 'feature_off', { feature: 'inlineTranslate' });
		}
		if (action === 'read') return c.json({ success: true, data: { ready: await hasTitleCaptions(subtitles, videoId) } });
		const { excerpt, hasCaptions } = await titleCaptionSource(subtitles, videoId);
		const suggestion = await suggestCaptionTitle(env, ownerId, excerpt, { hasCaptions });
		const savedAnswer = await saveVideoTitleSuggestion(subtitles, videoId, suggestion);
		if ('dismissed' in savedAnswer) return apiError(c, 409, 'title_suggestion_dismissed');
		return c.json({ success: true, data: savedAnswer.suggestion });
	} catch (error) {
		if (error instanceof TranslateHttpError) return apiError(c, error.status as 400, error.code);
		throw error;
	}
}
