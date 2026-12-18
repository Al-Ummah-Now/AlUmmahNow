import { can, channelRoleOf, STUDIO_REPROCESS_OUTCOMES, type StudioReprocessResult } from '@al-ummah/shared-types';
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { loadChannelRecord } from '../../lib/channelAccess';
import { auditStudioRetry, REPROCESS_PAGE_SIZE, retryStudioVideo } from '../../lib/media/studio-reprocess';
import { waitUntilOf } from '../../lib/search/ownership';
import { ResponseError } from '../../lib/types';
import { RecordId } from '../../validation/identifiers';

const failure = { 'application/json': { schema: ResponseError } };
const request = z.union([
	z.strictObject({ videoId: RecordId }),
	z.strictObject({ all: z.literal(true), cursor: RecordId.optional() }),
]);

export class ChannelReprocess extends AuthenticatedRoute {
	schema = {
		tags: ['Channels'],
		summary: "Process this channel's failed videos again from their stored originals",
		description: 'Requires the channel video.upload permission. Pass one videoId, or all: true to visit every failed video in bounded pages. Follow the returned cursor until it is null. Each result reports whether it queued, is cooling down, needs a new upload, or reached a retry limit and was flagged for staff. The transcode queue controls concurrency.',
		request: {
			params: z.object({ id: RecordId }),
			body: { content: { 'application/json': { schema: request } } },
		},
		responses: {
			'200': { description: 'Recovery outcome for each attempted video', content: { 'application/json': { schema: z.object({
				success: z.boolean(),
				result: z.object({ results: z.array(z.object({ videoId: RecordId, outcome: z.enum(STUDIO_REPROCESS_OUTCOMES) })), cursor: z.string().nullable() }),
			}) } } },
			'400': { description: 'Invalid input', content: failure },
			'401': { description: 'Sign in required', content: failure },
			'403': { description: 'No permission to upload or manage the channel’s videos', content: failure },
			'404': { description: 'Channel not found', content: failure },
			'503': { description: 'Processing is temporarily unavailable', content: failure },
		},
	};

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const actorId = this.getUserId(c) as string;
		const channelId = params.id;
		const videoId = 'videoId' in body ? body.videoId : null;
		const db = c.env.SEARCH_DB;
		const channel = await loadChannelRecord({ channels: c.env.channels }, channelId);
		if (!channel || channel.isDeleted) return apiError(c, 404, 'channel_not_found');
		if (!can(channelRoleOf(channel, actorId), 'video.upload')) {
			if (db) await auditStudioRetry(db, channelId, videoId, actorId, 'denied').catch(() => undefined);
			return apiError(c, 403, 'forbidden');
		}
		if (!db || !c.env.TRANSCODE_QUEUE || !c.env.MEDIA_ORIGINALS) return apiError(c, 503, 'unavailable');

		const ids = 'videoId' in body ? [body.videoId] : (await db.prepare(
			"SELECT id FROM content_ownership WHERE kind = 'video' AND is_deleted = 0 AND studio_status = 'failed' AND channel_id = ? AND id > ? ORDER BY id LIMIT ?",
		).bind(channelId, body.cursor ?? '', REPROCESS_PAGE_SIZE + 1).all<{ id: string }>()).results.map(({ id }) => id);
		const page = ids.slice(0, REPROCESS_PAGE_SIZE);
		if (!page.length) await auditStudioRetry(db, channelId, null, actorId, 'skipped');
		const waitUntil = waitUntilOf(c);
		const ctx = waitUntil ? { waitUntil } : undefined;
		const results: StudioReprocessResult['results'] = [];
		for (const id of page) {
			results.push({ videoId: id, outcome: await retryStudioVideo({ ...c.env, SEARCH_DB: db }, ctx, channelId, id, actorId) });
		}
		return c.json({ success: true, result: { results, cursor: ids.length > page.length ? page.at(-1)! : null } });
	}
}
