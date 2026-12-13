/**
 * Imported captions that differ from the creator's own track (shared-types PendingSubtitle). Viewers
 * never see them; Studio shows them until someone decides:
 *
 *   GET    /api/videos/:videoId/subtitles/:language/pending          the imported file
 *   POST   /api/videos/:videoId/subtitles/:language/pending/accept   use it as the creator's track
 *   DELETE /api/videos/:videoId/subtitles/:language/pending          keep the current track
 *
 * Owner or a channel role with `video.edit`.
 */
import { z } from 'zod';
import type { VideoObject } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { canOnVideo } from '../../lib/channelAccess';
import { apiError } from '../../lib/api-error';
import R2Repository from '../../lib/r2Repo';
import Queue, { MessageType } from '../../lib/queue';
import { acceptPending, dismissPending, readPending } from '../../lib/subtitles/pending';
import { RecordId, SubtitleLanguage } from '../../validation/identifiers';

const params = z.object({
	videoId: RecordId.describe('Video ID'),
	language: SubtitleLanguage.describe('ISO 639-1 language code (e.g., en, ar, ur)'),
});
const error = { 'application/json': { schema: z.object({ success: z.literal(false), code: z.string() }) } };
const refusals = {
	'403': { description: 'Not allowed to edit this video', content: error },
	'404': { description: 'No such video (video_not_found) or no import waiting in this language (pending_subtitle_not_found)', content: error },
};

async function editableVideo(c: AppContext, videoId: string, userId: string): Promise<VideoObject | Response> {
	const video = await new R2Repository<VideoObject>(c.env.videos).getObject(videoId);
	if (!video) return apiError(c, 404, 'video_not_found');
	return (await canOnVideo(c.env as never, video, userId, 'video.edit')) ? video : apiError(c, 403, 'forbidden');
}

const changed = (c: AppContext, video: VideoObject, userId: string, action: string, language: string) =>
	new Queue(c.env.queue).send(MessageType.VideoEdit, {
		videoId: video.id, userId, channelId: video.channelId, timestamp: new Date().toISOString(), action, language,
	});

export class SubtitlesPendingGet extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Subtitles'],
			summary: 'Download imported captions waiting for a decision',
			description: 'The imported file as received, as an attachment.',
			request: { params },
			responses: { '200': { description: 'The imported file', content: { 'text/plain': { schema: z.string() } } }, ...refusals },
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params: path } = await this.getValidatedData<typeof this.schema>();
		const video = await editableVideo(c, path.videoId, this.getUserId(c));
		if (video instanceof Response) return video;
		const found = await readPending(c.env.subtitles, path.videoId, path.language);
		if (!found) return apiError(c, 404, 'pending_subtitle_not_found');
		return new Response(found.file, {
			headers: {
				'Content-Type': 'text/plain; charset=utf-8',
				'Content-Disposition': `attachment; filename="${path.videoId}-${found.pending.language}-import.${found.pending.format}"`,
				'Cache-Control': 'private, no-store',
			},
		});
	}
}

export class SubtitlesPendingAccept extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Subtitles'],
			summary: 'Use imported captions as the creator\'s track',
			description: 'Replaces the creator\'s track of the language with the imported file, keeping its name and whether it is the default. A machine track of the language stays.',
			request: { params },
			responses: {
				'200': { description: 'The track now in use', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ track: z.any() }) }) } } },
				...refusals,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params: path } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const video = await editableVideo(c, path.videoId, userId);
		if (video instanceof Response) return video;
		const result = await acceptPending({ videos: c.env.videos, subtitles: c.env.subtitles }, video, path.language, {
			userId,
			apiBaseUrl: c.env.Audience || new URL(c.req.url).origin,
		});
		if (result.status === 'none') return apiError(c, 404, 'pending_subtitle_not_found');
		if (result.status !== 'ok') return result.status === 'forbidden' ? apiError(c, 403, 'forbidden') : apiError(c, 404, 'video_not_found');
		await changed(c, video, userId, 'subtitle_import_accept', path.language);
		return c.json({ success: true, data: { track: (result as Extract<typeof result, { status: 'ok' }>).track } });
	}
}

export class SubtitlesPendingDismiss extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Subtitles'],
			summary: 'Keep the current captions and discard an import',
			description: 'Deletes the imported file. Importing the same text again does not bring it back.',
			request: { params },
			responses: { '200': { description: 'Discarded', content: { 'application/json': { schema: z.object({ success: z.literal(true) }) } } }, ...refusals },
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params: path } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const video = await editableVideo(c, path.videoId, userId);
		if (video instanceof Response) return video;
		if (!(await dismissPending(c.env.subtitles, path.videoId, path.language))) return apiError(c, 404, 'pending_subtitle_not_found');
		await changed(c, video, userId, 'subtitle_import_dismiss', path.language);
		return c.json({ success: true });
	}
}
