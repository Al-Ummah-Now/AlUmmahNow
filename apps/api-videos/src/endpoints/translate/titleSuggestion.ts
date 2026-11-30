import { AdminError, updateVideo } from '../../lib/admin/service';
import { apiError } from '../../lib/api-error';
import { AUTH_DESCRIPTIONS } from '../../lib/openapi-auth';
import { z } from 'zod';
import { hasOnlyPlaceholderTitles, parseTitleSuggestion, TITLE_SUGGESTION_MAX } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { editableVideo } from '../captions/captionDrafts';
import { channelOwnerTier } from '../../lib/creatorTiers';
import { readCaptionSettings } from '../../lib/captions/jobs';
import { inlineTranslateConfigured } from '../../lib/features';
import { ownerOfRecord } from '../../lib/channelAccess';
import { db, TranslateHttpError, type InlineTranslateEnv } from '../../lib/translate/inline';
import { hasTitleCaptions, suggestCaptionTitle, titleCaptionSource } from '../../lib/translate/title-suggestion';

const params = z.object({ videoId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const pair = z.object({ ar: z.string().max(TITLE_SUGGESTION_MAX), en: z.string().max(TITLE_SUGGESTION_MAX) });
const data = (schema: z.ZodType) => ({ 'application/json': { schema: z.object({ success: z.literal(true), data: schema }) } });

export class CaptionTitleStatus extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Check for captions for a placeholder title',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params },
		responses: { 200: { description: 'Caption readiness', content: data(z.object({ ready: z.boolean() })) } },
	};

	async handle(c: AppContext) {
		const validated = await this.getValidatedData<typeof this.schema>();
		return handleCaptionTitle(c, validated.params.videoId, this.getUserId(c), false);
	}
}

export class CaptionTitleSuggest extends AuthenticatedRoute {
	schema = {
		tags: ['Captions'],
		summary: 'Suggest Arabic and English titles from the video’s captions',
		description: AUTH_DESCRIPTIONS.REQUIRED,
		request: { params },
		responses: { 200: { description: 'Suggested titles for review', content: data(pair) } },
	};

	async handle(c: AppContext) {
		const validated = await this.getValidatedData<typeof this.schema>();
		return handleCaptionTitle(c, validated.params.videoId, this.getUserId(c), true);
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

async function handleCaptionTitle(c: AppContext, videoId: string, userId: string, generate: boolean) {
	const access = await editableVideo(c, videoId, userId);
	if ('response' in access) return access.response;
	const video = access.video;
	if (video.isDeleted) return apiError(c, 404, 'video_not_found');
	if (!hasOnlyPlaceholderTitles(video.title, video.titleLocalized)) return apiError(c, 409, 'title_changed');
	const env = c.env as unknown as InlineTranslateEnv;
	try {
		const ownerId = await ownerOfRecord(c.env as never, video);
		if (!ownerId) return apiError(c, 403, 'forbidden');
		const tier = await channelOwnerTier(db(env), ownerId);
		if (!tier?.unlimited && !(tier && tier.captionMinutesMonth > 0)) return apiError(c, 402, 'upgrade_required');
		const subtitles = c.env.subtitles;
		if (!subtitles || !inlineTranslateConfigured(c.env as never, await readCaptionSettings(env))) {
			return apiError(c, 404, 'feature_off', { feature: 'inlineTranslate' });
		}
		if (!generate) return c.json({ success: true, data: { ready: await hasTitleCaptions(subtitles, videoId) } });
		const source = await titleCaptionSource(subtitles, videoId);
		return c.json({ success: true, data: await suggestCaptionTitle(env, ownerId, source) });
	} catch (error) {
		if (error instanceof TranslateHttpError) return apiError(c, error.status as 400, error.code);
		throw error;
	}
}
