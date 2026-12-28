/**
 * The invited channel watches the video before it answers, and while it is credited (AUN-958, R6):
 *
 * - GET /api/collaborations/:id/preview                       what plays, and the captions there are
 * - GET /api/collaborations/:id/preview/captions/:language    one track
 *
 * Who: collaborationPreviewItem (lib/collaborations.ts). The answers are the caller's alone.
 */
import { z } from 'zod';
import { MEDIA_PROVIDER_IDS } from '@al-ummah/shared-types';
import { AppContext, AuthenticatedRoute } from '../../base';
import { apiError } from '../../lib/api-error';
import { servedTrackVtt } from '../../lib/captions/served-track';
import { requestChannels } from '../../lib/channelAccess';
import { collaborationPreviewItem, itemView } from '../../lib/collaborations';
import { CollaborationError, type CollaborationItem, type CollaborationsEnv } from '../../lib/collaborationRows';
import { liveSessionAccess, signManagerUrl } from '../../lib/live/access';
import { signLiveVodUrl } from '../../lib/live/vod-sign';
import { applyPlayback, choosePlayback, logDecision } from '../../lib/media/playback';
import { readSubtitleMetadata, servedTracks } from '../../lib/subtitles/tracks';
import { ResponseError } from '../../lib/types';
import { RecordId, SubtitleLanguage } from '../../validation/identifiers';
import { NO_STORE } from '../channel/channelMembers';

const NOT_FOUND = { description: 'not_found: no role on the invited channel, the invitation is closed, or the video is gone', content: { 'application/json': { schema: ResponseError } } };

const Preview = z.object({
	id: z.string().describe('The video or recording'),
	playUrl: z.string().optional().describe('Left out while nothing can be played yet, e.g. the video is still processing'),
	thumbnailUrl: z.string().optional(),
	duration: z.number().optional().describe('Seconds'),
	delivery: z.object({ source: z.enum(MEDIA_PROVIDER_IDS) }).optional(),
	sources: z.array(z.object({ provider: z.enum(MEDIA_PROVIDER_IDS), src: z.string(), type: z.literal('application/x-mpegURL') })).describe('In the order to try; empty for a recording, which has only playUrl'),
	captions: z.array(
		z.object({
			language: z.string(),
			label: z.string(),
			labelLocalized: z.object({ en: z.string(), ar: z.string() }).optional(),
			isDefault: z.boolean(),
			url: z.string().describe('A path on this API, fetched with the caller’s token'),
		}),
	),
});

/** The item this person may preview, or the refusal. */
async function previewItem(c: AppContext, id: string, userId: string): Promise<CollaborationItem | Response> {
	try {
		return await collaborationPreviewItem(c.env as unknown as CollaborationsEnv, requestChannels(c as never), id, userId);
	} catch (error) {
		if (error instanceof CollaborationError) return apiError(c, error.status, error.code, undefined, NO_STORE);
		throw error;
	}
}

async function videoPreview(c: AppContext, id: string, item: CollaborationItem): Promise<z.infer<typeof Preview>> {
	const { record } = item;
	const [choice, captions] = await Promise.all([choosePlayback(c.env as never, record as never, { context: 'collaboration' }), readSubtitleMetadata(c.env.subtitles, item.id)]);
	logDecision(choice.decision);
	const { thumbnailUrl } = itemView(item);
	const view = applyPlayback<Record<string, any>>({ id: item.id, thumbnailUrl }, choice, record as never);
	return {
		...(view as { id: string; sources: z.infer<typeof Preview>['sources'] }),
		...(Number(record.duration) > 0 ? { duration: Number(record.duration) } : {}),
		// Captions from before the metadata file are listed on the video only, as the video's page lists them
		captions: servedTracks(captions?.tracks ?? (captions ? [] : (record.subtitles ?? []))).map((t) => ({
			language: t.language,
			label: t.label,
			...(t.labelLocalized ? { labelLocalized: t.labelLocalized } : {}),
			isDefault: t.isDefault === true,
			url: `/api/collaborations/${encodeURIComponent(id)}/preview/captions/${encodeURIComponent(t.language)}`,
		})),
	};
}

/** A live stream's recording, signed as its own team gets it when it is not open to everyone (lib/live/access.ts). */
async function recordingPreview(c: AppContext, item: CollaborationItem): Promise<z.infer<typeof Preview> | null> {
	const { record } = item;
	const url = typeof record.vodUrl === 'string' ? record.vodUrl : null;
	const session = /\/hls\/([^/]+)\//.exec(url ?? '')?.[1] ?? '';
	const access = liveSessionAccess(record, session);
	if (access === 'none') return null;
	const signed = await signLiveVodUrl(c.env as never, url);
	const playUrl = access === 'managers' ? await signManagerUrl(c.env as never, signed) : signed;
	const { thumbnailUrl } = itemView(item);
	return { id: item.id, ...(playUrl ? { playUrl } : {}), ...(thumbnailUrl ? { thumbnailUrl } : {}), sources: [], captions: [] };
}

export class CollaborationPreview extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'Watch the video of an invitation',
		description: '🔒 Any role on the invited channel, while the invitation waits or is accepted, whatever the video’s visibility. Playback and captions only.',
		request: { params: z.object({ id: RecordId }) },
		responses: { '200': { description: 'What plays', content: { 'application/json': { schema: z.object({ success: z.boolean(), data: Preview }) } } }, '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const item = await previewItem(c, params.id, this.getUserId(c));
		if (item instanceof Response) return item;
		const data = item.kind === 'video' ? await videoPreview(c, params.id, item) : await recordingPreview(c, item);
		return data ? c.json({ success: true, data }, 200, NO_STORE) : apiError(c, 404, 'not_found', undefined, NO_STORE);
	}
}

export class CollaborationPreviewCaptions extends AuthenticatedRoute {
	schema = {
		tags: ['Collaborations'],
		summary: 'A caption track of an invitation’s video',
		description: '🔒 As the preview. WebVTT.',
		request: { params: z.object({ id: RecordId, language: SubtitleLanguage }) },
		responses: { '200': { description: 'The track', content: { 'text/vtt': { schema: z.string() } } }, '404': NOT_FOUND },
	};
	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const item = await previewItem(c, params.id, this.getUserId(c));
		if (item instanceof Response) return item;
		const track = item.kind === 'video' ? await servedTrackVtt(c.env, item.id, item.channelId, params.language) : null;
		if (!track) return apiError(c, 404, 'not_found', undefined, NO_STORE);
		return new Response(track.vtt, { headers: { 'Content-Type': 'text/vtt; charset=utf-8', ...NO_STORE } });
	}
}
