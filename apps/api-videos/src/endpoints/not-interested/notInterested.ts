/**
 * "Not interested" videos (Epic 29.11, #372; lib/notInterested.ts): what the signed-in viewer asked not to be
 * suggested, on every device of the account.
 *
 *   GET    /api/not-interested                 { items: [{ id, markedAt }] }
 *   GET    /api/not-interested?details=true    the same, with each video's card fields (Settings)
 *   POST   /api/not-interested                 { id }
 *   POST   /api/not-interested/merge           { ids } a signed-out device's list, newest first
 *   DELETE /api/not-interested/:id             Undo, or "Suggest again" in Settings
 *   POST   /api/not-interested/details         { ids } card fields, no sign-in: a signed-out device's list
 */
import { z } from 'zod';
import { MAX_GUEST_NOT_INTERESTED, NOT_INTERESTED_ID, type SearchDb, type VideoObject } from '@al-ummah/shared-types';
import { AuthenticatedRoute, OptionalAuthRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { apiError } from '../../lib/api-error';
import { withChannelNames } from '../../lib/channelNames';
import { logger } from '../../lib/logger';
import { addNotInterested, listNotInterested, mergeNotInterested, removeNotInterested } from '../../lib/notInterested';
import { readPublicVideo } from '../../lib/ranking/featured';
import { FeedVideoFields, feedItem } from '../../lib/ranking/sectionResponse';
import { mapVideoReads } from '../../lib/ranking/videoReads';

const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const VideoId = z.string().regex(NOT_INTERESTED_ID);
const GuestIds = z.object({ ids: z.array(VideoId).max(MAX_GUEST_NOT_INTERESTED) });
const Video = z.object(FeedVideoFields).nullable().optional().describe('The video as a feed shows it; null when it is not public any more');
const Item = z.object({ id: z.string(), markedAt: z.string(), video: Video });

function db(c: AppContext): SearchDb | null {
	return (c.env.SEARCH_DB as unknown as SearchDb | undefined) ?? null;
}

function noStore(c: AppContext) {
	c.header('Cache-Control', 'private, no-store');
}

/** Each row with its video as the public feeds show it (null: not public any more, or gone). */
async function withVideos<R extends { id: string }>(c: AppContext, rows: R[]) {
	const videos = await mapVideoReads(rows, (row) => readPublicVideo(c.env as never, row.id));
	const found = videos.filter((v): v is VideoObject => !!v);
	const byId = new Map((await withChannelNames(c.env.channels, found)).map((v) => [v.id, feedItem(v as never)]));
	return rows.map((row) => ({ ...row, video: byId.get(row.id) ?? null }));
}

export class NotInterestedList extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Not interested'],
		summary: 'List the videos the viewer is not interested in',
		description: 'Newest first. With `details=true` each entry carries its video as a feed shows it, for a settings list; `video` is null when it is not public any more.',
		request: { query: z.object({ details: z.enum(['true', 'false']).optional() }) },
		responses: {
			'200': { description: 'The list', content: { 'application/json': { schema: z.object({ success: z.literal(true), items: z.array(Item) }) } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		noStore(c);
		const rows = await listNotInterested(store, this.getUserId(c));
		return c.json({ success: true as const, items: query?.details === 'true' ? await withVideos(c, rows) : rows });
	}
}

export class NotInterestedAdd extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Not interested'],
		summary: 'Stop suggesting a video to the viewer',
		description: 'Only for this viewer, on every device: Home, All videos, recommendations, up next, trending and Explore leave the video out. Search, its channel and playlists still show it. Marking it again changes nothing. 404 `not_found` for an unknown or non-public video.',
		request: { body: { content: { 'application/json': { schema: z.object({ id: VideoId }) } } } },
		responses: {
			'200': { description: 'Marked', content: { 'application/json': { schema: z.object({ success: z.literal(true), added: z.boolean() }) } } },
			'404': { description: 'No such public video', content: Err },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		if (!(await readPublicVideo(c.env as never, body.id))) return apiError(c, 404, 'not_found');
		const added = await addNotInterested(store, userId, body.id);
		logger.debug('[NotInterested] Marked', { userId, videoId: body.id, added });
		return c.json({ success: true as const, added });
	}
}

export class NotInterestedMerge extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Not interested'],
		summary: "Add a signed-out device's list to the account",
		description: 'Used once at sign-in with what the device kept while signed out, newest first.',
		request: { body: { content: { 'application/json': { schema: GuestIds } } } },
		responses: {
			'200': { description: 'Merged', content: { 'application/json': { schema: z.object({ success: z.literal(true), added: z.number().int() }) } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		const added = await mergeNotInterested(store, userId, body.ids);
		logger.debug('[NotInterested] Merged', { userId, added });
		return c.json({ success: true as const, added });
	}
}

export class NotInterestedRemove extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Not interested'],
		summary: 'Suggest a video to the viewer again',
		request: { params: z.object({ id: VideoId }) },
		responses: {
			'200': { description: 'Off the list (or was not on it)', content: { 'application/json': { schema: z.object({ success: z.literal(true), removed: z.boolean() }) } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		const removed = await removeNotInterested(store, userId, params.id);
		logger.debug('[NotInterested] Removed', { userId, videoId: params.id, removed });
		return c.json({ success: true as const, removed });
	}
}

export class NotInterestedDetails extends OptionalAuthRoute {
	schema = {
		tags: ['Not interested'],
		summary: "The videos of a signed-out device's list",
		description: `Public: returns only what a feed already shows. A signed-out viewer's list is kept on the device; its Settings page reads the titles here. At most ${MAX_GUEST_NOT_INTERESTED} ids; \`video\` is null for one that is not public.`,
		request: { body: { content: { 'application/json': { schema: GuestIds } } } },
		responses: {
			'200': { description: 'The same ids with their videos', content: { 'application/json': { schema: z.object({ success: z.literal(true), items: z.array(Item.omit({ markedAt: true })) }) } } },
		},
	};

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		noStore(c);
		return c.json({ success: true as const, items: await withVideos(c, [...new Set<string>(body.ids)].map((id) => ({ id }))) });
	}
}
