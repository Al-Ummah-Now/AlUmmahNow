/**
 * A live stream's or premiere's own thumbnail (#1891):
 *
 *   POST   /api/live-streams/:id/thumbnail   multipart/form-data, field "thumbnail", 16:9
 *   DELETE /api/live-streams/:id/thumbnail   a premiere shows its video's again; a stream shows none
 */
import { z } from 'zod';
import { AppContext, AuthenticatedRoute } from '../../base';
import { liveStreamIsFrozen } from '../../lib/admin/frozen';
import { apiError } from '../../lib/api-error';
import { Str } from '../../lib/chanfana-params';
import { canManageLiveStream } from '../../lib/channelAccess';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { cleanPicture } from '../../lib/media/clean-picture';
import { copyVideoThumbnail, discardThumbnail, setThumbnail, storeStreamThumbnail, STREAM_THUMBNAIL_SIZE, type StreamThumbnailFields } from '../../lib/live/thumbnail';
import { isPremiere } from '../../lib/live/premieres';
import { readStream, streamKey, type LiveStreamRecord } from '../../lib/live/streams';
import { logger } from '../../lib/logger';
import { addAuthToSchema } from '../../lib/openapi-auth';
import R2Repository, { NonVideoRepository } from '../../lib/r2Repo';
import { checkThumbnailShape, imageSize } from '../../lib/thumbnail/shape';
import { validateImageBuffer } from '../../lib/thumbnail/validator';
import type { VideoObject } from '@al-ummah/shared-types';
import { CHANNEL_SUSPENDED_CODE } from '../../middleware/auth';
import { publicStream } from './liveSession';

const Params = z.object({ id: Str({ description: 'Live stream id' }) });
const Result = { description: 'The stream', content: { 'application/json': { schema: z.object({ success: z.boolean(), result: z.object({ stream: z.record(z.string(), z.any()) }) }) } } };
const Err = (description: string) => ({ description, content: { 'application/json': { schema: z.object({ success: z.boolean(), code: z.string().optional(), error: z.string() }) } } });

/** The stream, when the caller manages its channel's live and no admin holds it. */
async function manageable(c: AppContext, id: string, userId: string): Promise<LiveStreamRecord | Response> {
	const stream = await readStream(c.env as never, id);
	if (!stream || !(await canManageLiveStream(c.env as never, stream, userId))) return apiError(c, 404, 'not_found');
	if (await liveStreamIsFrozen(c.env, stream as Record<string, unknown>)) return apiError(c, 403, CHANNEL_SUSPENDED_CODE);
	return stream;
}

/** Puts it on the record; the file no record shows after that is deleted. */
async function save(c: AppContext, stream: LiveStreamRecord, fields: StreamThumbnailFields): Promise<Response> {
	let before: StreamThumbnailFields | null = null;
	let saved: LiveStreamRecord | null = null;
	try {
		saved = await new NonVideoRepository<LiveStreamRecord>(c.env.videos).updateObject(streamKey(stream.id), (fresh) => {
			const { thumbnailUrl, thumbnailSizes } = fresh as StreamThumbnailFields;
			before = { thumbnailUrl, thumbnailSizes };
			setThumbnail(fresh, fields);
			fresh.dateModified = new Date().toISOString();
			return true;
		});
	} finally {
		await discardThumbnail(c.env, stream.id, saved ? before : fields);
	}
	return saved ? c.json({ success: true, result: { stream: publicStream(saved, true) } }) : apiError(c, 404, 'not_found');
}

export class LiveThumbnailUpload extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Live Streams'],
		summary: 'Upload a thumbnail for a live stream or premiere',
		description: '🔒 A JPEG, PNG or WebP image (max 2MB, min 320x180, 16:9) in the multipart field `thumbnail`. For those who manage the channel\'s live streams.',
		request: { params: Params },
		responses: { '200': Result, '400': Err('invalid_thumbnail'), '403': Err('Not allowed'), '404': Err('Not found'), '422': Err('thumbnail_shape: not 16:9, with the expected and actual sizes') },
	});

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const stream = await manageable(c, params.id, userId);
		if (stream instanceof Response) return stream;
		// chanfana only parses JSON bodies
		const file = (await c.req.parseBody())['thumbnail'];
		if (!file || typeof file === 'string') return apiError(c, 400, 'invalid_thumbnail');
		const image = await file.arrayBuffer();
		if (!(await validateImageBuffer(image, file.name)).valid) return apiError(c, 400, 'invalid_thumbnail');
		const shape = checkThumbnailShape(imageSize(new Uint8Array(image)), STREAM_THUMBNAIL_SIZE);
		if (!shape.ok) return apiError(c, 422, 'thumbnail_shape', { expected: shape.expected, actual: shape.actual });
		const picture = cleanPicture(image);
		if (!picture) return apiError(c, 400, 'invalid_thumbnail');
		const stored = await storeStreamThumbnail(c.env, stream.id, picture, 'custom');
		await recordImageOwner(c.env, stored.thumbnailUrl!, { kind: 'video_thumbnail', ownerId: userId, mediaHost: c.env.MEDIA_PUBLIC_HOST });
		logger.debug('[LiveThumbnail] Uploaded', { streamId: stream.id, userId });
		return save(c, stream, stored);
	}
}

export class LiveThumbnailClear extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Live Streams'],
		summary: 'Remove a live stream\'s own thumbnail',
		description: '🔒 A premiere shows its video\'s thumbnail again; a live stream shows none.',
		request: { params: Params },
		responses: { '200': Result, '403': Err('Not allowed'), '404': Err('Not found') },
	});

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const stream = await manageable(c, params.id, this.getUserId(c));
		if (stream instanceof Response) return stream;
		if ((stream as StreamThumbnailFields).thumbnailType !== 'custom') return c.json({ success: true, result: { stream: publicStream(stream, true) } });
		const video = isPremiere(stream) && stream.status !== 'cancelled' && stream.premiereVideoId ? await new R2Repository<VideoObject>(c.env.videos).getObject(stream.premiereVideoId) : null;
		return save(c, stream, video ? await copyVideoThumbnail(c.env, stream.id, video) : {});
	}
}
