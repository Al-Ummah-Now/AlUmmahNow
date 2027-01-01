import { z } from 'zod';
import { answerMayNameClear, clearOf } from '../../middleware/blur-guard';
import { can, channelRoleOf, studioEdlSchema, studioExportFileKey, studioOriginalKey, type VideoObject } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { loadChannelRecord } from '../../lib/channelAccess';
import R2Repository from '../../lib/r2Repo';
import { RecordId } from '../../validation/identifiers';
import { readStudioProject, saveStudioProject, standingExport, queueStudioExport, studioExportStatus, resolveTimelineSource, StudioProjectError } from '../../lib/studio/projects';
import type { ProviderVideo } from '../../lib/media/providers';
import { choosePlayback, type PlaybackEnv } from '../../lib/media/playback';
import { apiError } from '../../lib/api-error';
import { publicationStatus, publishStudioDraft, replaceStudioMedia } from '../../lib/studio/publish';
import { logger } from '../../lib/logger';
import { clearStudioCaptionTimingReview } from '../../lib/videoWrites';

const ID = z.object({ videoId: RecordId });
const EXPORT = ID.extend({ exportId: z.uuid() });
const state = z.object({
	project: studioEdlSchema, revision: z.uuid().nullable(), captionTimingReview: z.boolean().optional(), activeExportId: z.uuid().optional(),
});
const out = z.object({ exportId: z.uuid(), status: z.enum(['queued', 'ready', 'failed']) });
const bodyJson = <S extends z.ZodType>(schema: S) => ({ content: { 'application/json': { schema } } });
const errorResponse = { description: 'Request failed', ...bodyJson(z.object({ success: z.literal(false), error: z.string() })) };
const response = <S extends z.ZodType>(schema: S) => ({
	description: 'Success',
	...bodyJson(z.object({ success: z.literal(true), data: schema })),
});

async function withProject(
	c: AppContext, videoId: string, userId: string,
	task: (bucket: R2Bucket, video: VideoObject, ownerId: string) => Promise<Response>,
	publishing = false,
) {
	try {
		const bucket = c.env.MEDIA_PRIVATE;
		if (!bucket) throw new StudioProjectError(503, 'storage_unavailable');
		const video = await new R2Repository<VideoObject>(c.env.videos).getObject(videoId);
		if (!video || video.isDeleted || !video.channelId || (c.get('channelId') && c.get('channelId') !== video.channelId)) {
			throw new StudioProjectError(404, 'video_not_found');
		}
		const channel = await loadChannelRecord({ channels: c.env.channels }, video.channelId);
		const role = channelRoleOf(channel, userId);
		if (!channel?.userId || channel.isDeleted || channel.isSuspended || !can(role, 'video.edit') ||
			(publishing && (!c.get('channelId') || !can(role, 'video.upload')))) return apiError(c, 403, 'forbidden');
		return await task(bucket, video, channel.userId);
	} catch (error) {
		if (error instanceof StudioProjectError) return apiError(c, error.status, error.code);
		logger.error('[Studio project] Request failed', { videoId, error });
		return apiError(c, 500, 'internal_error');
	}
}

export class StudioProjectGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Load a video editing project',
		request: { params: ID }, responses: { '200': response(state), '403': errorResponse, '404': errorResponse, '422': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket, video) =>
			c.json({ success: true, data: await readStudioProject(bucket, video) }));
	}
}

export class StudioProjectPut extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Save a Core EDL v1 project against its last revision',
		request: { params: ID, body: bodyJson(state) },
		responses: { '200': response(state), '403': errorResponse, '404': errorResponse, '409': errorResponse, '422': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket, video) =>
			c.json({ success: true, data: await saveStudioProject(bucket, c.env.videos, video, body.revision, body.project) }));
	}
}

export class StudioExportCreate extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Queue an MP4 render of a saved project revision',
		request: { params: ID, body: bodyJson(z.object({ revision: z.uuid() })) },
		responses: { '200': response(out), '403': errorResponse, '404': errorResponse, '409': errorResponse, '422': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket, video, ownerId) => {
			if (!c.env.TRANSCODE_QUEUE) throw new StudioProjectError(503, 'queue_unavailable');
			return c.json({ success: true, data: await queueStudioExport(bucket, c.env.videos, c.env.TRANSCODE_QUEUE, video, ownerId, body.revision) });
		});
	}
}

export class StudioExportGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Read the status of a server render',
		request: { params: EXPORT }, responses: { '200': response(out), '403': errorResponse, '404': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket) =>
			c.json({ success: true, data: await studioExportStatus(bucket, params.videoId, await standingExport(bucket, params.videoId, params.exportId)) }));
	}
}

export class StudioExportDownload extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Download a completed MP4 render',
		request: { params: EXPORT },
		responses: { '200': { description: 'The MP4 bytes' }, '403': errorResponse, '404': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket) => {
			const object = await bucket.get(studioExportFileKey(params.videoId, await standingExport(bucket, params.videoId, params.exportId)));
			if (!object) throw new StudioProjectError(404, 'export_not_found');
			return new Response(object.body, { headers: {
				'Content-Type': 'video/mp4',
				'Content-Length': String(object.size),
				'Content-Disposition': `attachment; filename="studio-${params.videoId}.mp4"`,
				'Cache-Control': 'private, no-store',
			} });
		});
	}
}

const mode = z.enum(['draft', 'replace', 'revert']);
const publication = z.object({ videoId: RecordId, status: z.enum(['processing', 'ready', 'failed']), captionTimingReview: z.boolean().optional() });

export class StudioPublicationGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Read the processing state of a published edit',
		request: { params: EXPORT, query: z.object({ mode }) },
		responses: { '200': response(publication), '403': errorResponse, '404': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket, video) => {
			const state = await publicationStatus(c, video, await standingExport(bucket, video.id, params.exportId), query.mode);
			if (!state) throw new StudioProjectError(404, 'publication_not_found');
			return c.json({ success: true, data: state });
		});
	}
}

export class StudioPublicationCreate extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Process an edited video as a replacement, a new draft or a restore',
		request: { params: EXPORT, body: bodyJson(z.object({ mode })) },
		responses: {
			'200': response(publication), '402': errorResponse, '403': errorResponse, '404': errorResponse,
			'409': errorResponse, '422': errorResponse, '503': errorResponse,
		},
	}, 'required');

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return withProject(c, params.videoId, userId, async (bucket, video, ownerId) => {
			const exportId = await standingExport(bucket, video.id, params.exportId);
			if (body.mode === 'draft') return publishStudioDraft(c, bucket, video, ownerId, userId, exportId);
			const data = await replaceStudioMedia(c, bucket, video, exportId, body.mode, userId);
			return c.json({ success: true, data });
		}, true);
	}
}

export class StudioSourceGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Resolve an authorized video source from this channel',
		request: { params: ID.extend({ sourceId: RecordId }) },
		responses: {
			'200': response(z.object({ source: z.unknown(), title: z.string(), playUrl: z.string() })),
			'403': errorResponse, '404': errorResponse, '422': errorResponse,
		},
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (_bucket, video) => {
			const data = await resolveTimelineSource(c.env.videos, video, params.sourceId);
			// Who edits the video works on its own clear picture (docs/features/blur-women.md)
			const playback = await choosePlayback(c.env as unknown as PlaybackEnv, data.video as ProviderVideo, { context: 'studio-timeline', clear: true });
			answerMayNameClear(c, clearOf(data.video as never));
			return c.json({ success: true, data: { source: data.source, title: data.title, playUrl: playback.sources[0]?.playUrl ?? data.playUrl } });
		});
	}
}

export class StudioCaptionReviewDismiss extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Dismiss the caption timing review notice',
		request: { params: ID },
		responses: { '200': response(z.literal(true)), '403': errorResponse, '404': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (_bucket, video) => {
			const result = await clearStudioCaptionTimingReview(c.env.videos, video.id, video.userId);
			if (result.status === 'missing') throw new StudioProjectError(404, 'video_not_found');
			if (result.status === 'forbidden') return apiError(c, 403, 'forbidden');
			return c.json({ success: true, data: true });
		});
	}
}

export class StudioOriginalPreview extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'], summary: 'Stream the original timeline source after a replacement',
		request: { params: ID },
		responses: {
			'200': { description: 'Complete source' }, '206': { description: 'Byte range of the source' },
			'403': errorResponse, '404': errorResponse, '416': { description: 'Unsatisfiable byte range' },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		return withProject(c, params.videoId, this.getUserId(c), async (bucket) => {
			const key = studioOriginalKey(params.videoId);
			const range = c.req.header('Range');
			const headers = new Headers({
				'Content-Type': 'video/mp4', 'Cache-Control': 'private, no-store',
				'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
			});
			if (range) {
				const object = await bucket.head(key);
				if (!object) throw new StudioProjectError(404, 'video_not_found');
				const bytes = /^bytes=(\d+)-(\d*)$/.exec(range);
				const suffix = /^bytes=-(\d+)$/.exec(range);
				const start = bytes ? Number(bytes[1]) : suffix ? Math.max(0, object.size - Number(suffix[1])) : object.size;
				const end = bytes?.[2] ? Math.min(Number(bytes[2]), object.size - 1) : object.size - 1;
				if (start > end) {
					headers.set('Content-Range', `bytes */${object.size}`);
					return new Response(null, { status: 416, headers });
				}
				const length = end - start + 1;
				const part = await bucket.get(key, { range: { offset: start, length } });
				if (!part) throw new StudioProjectError(404, 'video_not_found');
				headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
				headers.set('Content-Length', String(length));
				return new Response(part.body, { status: 206, headers });
			}
			const object = await bucket.get(key);
			if (!object) throw new StudioProjectError(404, 'video_not_found');
			headers.set('Content-Length', String(object.size));
			return new Response(object.body, { headers });
		});
	}
}
