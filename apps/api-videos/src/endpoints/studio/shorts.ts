/**
 * Studio Shorts Extraction endpoints (wiki AUN-SHORTS-EXTRACT SE-5):
 *
 *   POST   /api/studio/projects/:videoId/shorts                create & queue a Short extraction
 *   GET    /api/studio/projects/:videoId/shorts                list extractions for this source video
 *   GET    /api/studio/projects/:videoId/shorts/:extractId     extraction status (idempotently publishes when MP4 is ready)
 *   POST   /api/studio/projects/:videoId/shorts/:extractId/retry  retry a failed extraction
 *   DELETE /api/studio/projects/:videoId/shorts/:extractId     cancel an active extraction or dismiss a failed one
 */
import { z } from 'zod';
import {
	can,
	channelRoleOf,
	featureGate,
	shortExtractRequestSchema,
	shortExtractionViewSchema,
	type SwitchesEnv,
	type VideoObject,
} from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { loadChannelRecord } from '../../lib/channelAccess';
import { featureOff } from '../../lib/features/off';
import { logger } from '../../lib/logger';
import { addAuthToSchema } from '../../lib/openapi-auth';
import R2Repository from '../../lib/r2Repo';
import { StudioProjectError } from '../../lib/studio/projects';
import { enforceCreatorTerms } from '../../middleware/upload-limits';
import {
	ShortExtractError,
	cancelShortExtraction,
	createShortExtraction,
	getShortExtraction,
	listShortExtractions,
	retryShortExtraction,
} from '../../lib/studio/shorts';
import { RecordId } from '../../validation/identifiers';

const VIDEO_PARAMS = z.object({ videoId: RecordId });
const EXTRACT_PARAMS = VIDEO_PARAMS.extend({ extractId: z.uuid() });
const bodyJson = <S extends z.ZodType>(schema: S) => ({ content: { 'application/json': { schema } } });
const errorResponse = { description: 'Request failed', ...bodyJson(z.object({ success: z.literal(false), error: z.string() })) };
const response = <S extends z.ZodType>(schema: S) => ({
	description: 'Success',
	...bodyJson(z.object({ success: z.literal(true), data: schema })),
});

async function withShortsProject(
	c: AppContext,
	videoId: string,
	userId: string,
	task: (bucket: R2Bucket, video: VideoObject, ownerId: string) => Promise<Response>,
): Promise<Response> {
	try {
		const gate = await featureGate(c.env as unknown as SwitchesEnv, 'shortsExtract');
		if (!gate.on) return featureOff(c, 'shortsExtract');

		const bucket = c.env.MEDIA_PRIVATE;
		if (!bucket) return apiError(c, 503, 'storage_unavailable');

		const video = await new R2Repository<VideoObject>(c.env.videos).getObject(videoId);
		if (!video || video.isDeleted || !video.channelId || (c.get('channelId') && c.get('channelId') !== video.channelId)) {
			return apiError(c, 404, 'video_not_found');
		}

		const channel = await loadChannelRecord({ channels: c.env.channels }, video.channelId);
		const role = channelRoleOf(channel, userId);
		if (!channel?.userId || channel.isDeleted || channel.isSuspended || !can(role, 'video.edit') || !can(role, 'video.upload')) {
			return apiError(c, 403, 'forbidden');
		}

		return await task(bucket, video, channel.userId);
	} catch (error) {
		if (error instanceof ShortExtractError) {
			return apiError(c, error.status, error.code, error.extra);
		}
		if (error instanceof StudioProjectError) {
			return apiError(c, error.status, error.code);
		}
		logger.error('[Studio shorts] Request failed', { videoId, error });
		return apiError(c, 500, 'internal_error');
	}
}

export class StudioShortCreate extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Studio'],
			summary: 'Create and queue a Short extraction from a channel video',
			request: {
				params: VIDEO_PARAMS,
				body: bodyJson(shortExtractRequestSchema),
			},
			responses: {
				'201': response(shortExtractionViewSchema),
				'400': errorResponse,
				'402': errorResponse,
				'403': errorResponse,
				'404': errorResponse,
				'422': errorResponse,
				'429': errorResponse,
				'503': errorResponse,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withShortsProject(c, params.videoId, userId, async (bucket, video, ownerId) => {
			const termsRefused = await enforceCreatorTerms(c, userId);
			if (termsRefused) return termsRefused;
			const data = await createShortExtraction(c, bucket, video, ownerId, userId, body);
			return c.json({ success: true, data }, 201);
		});
	}
}

export class StudioShortsList extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Studio'],
			summary: 'List Short extractions for a source video',
			request: {
				params: VIDEO_PARAMS,
			},
			responses: {
				'200': response(z.object({ items: z.array(shortExtractionViewSchema) })),
				'403': errorResponse,
				'404': errorResponse,
				'503': errorResponse,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withShortsProject(c, params.videoId, userId, async (_bucket, video) => {
			const items = await listShortExtractions(c.env.SEARCH_DB, video.id, video.channelId!);
			return c.json({ success: true, data: { items } });
		});
	}
}

export class StudioShortGet extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Studio'],
			summary: 'Read the status of a Short extraction (publishes once the render is ready)',
			request: {
				params: EXTRACT_PARAMS,
			},
			responses: {
				'200': response(shortExtractionViewSchema),
				'403': errorResponse,
				'404': errorResponse,
				'503': errorResponse,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withShortsProject(c, params.videoId, userId, async (bucket, video) => {
			const data = await getShortExtraction(c, bucket, video, params.extractId);
			return c.json({ success: true, data });
		});
	}
}

export class StudioShortRetry extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Studio'],
			summary: 'Retry a failed Short extraction',
			request: {
				params: EXTRACT_PARAMS,
			},
			responses: {
				'200': response(shortExtractionViewSchema),
				'402': errorResponse,
				'403': errorResponse,
				'404': errorResponse,
				'409': errorResponse,
				'422': errorResponse,
				'429': errorResponse,
				'503': errorResponse,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withShortsProject(c, params.videoId, userId, async (bucket, video, ownerId) => {
			const termsRefused = await enforceCreatorTerms(c, userId);
			if (termsRefused) return termsRefused;
			const data = await retryShortExtraction(c, bucket, video, ownerId, userId, params.extractId);
			return c.json({ success: true, data });
		});
	}
}

export class StudioShortDelete extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Studio'],
			summary: 'Cancel an active Short extraction or dismiss a failed one',
			request: {
				params: EXTRACT_PARAMS,
			},
			responses: {
				'200': response(shortExtractionViewSchema),
				'403': errorResponse,
				'404': errorResponse,
				'409': errorResponse,
				'503': errorResponse,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withShortsProject(c, params.videoId, userId, async (bucket, video) => {
			const data = await cancelShortExtraction(c, bucket, video, userId, params.extractId);
			return c.json({ success: true, data });
		});
	}
}
