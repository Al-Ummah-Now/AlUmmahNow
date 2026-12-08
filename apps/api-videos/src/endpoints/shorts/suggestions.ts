/**
 * Suggested Shorts in Studio (wiki AUN-SHORTS-SUGGEST; switch `shortsSuggest`, 404 `feature_off`
 * while off, applied from FEATURE_ROUTES). Every route needs `video.edit` on the video's channel.
 *
 *   POST /api/studio/projects/:videoId/short-suggestions          { force? } start (or join, or reuse) a run
 *   GET  /api/studio/projects/:videoId/short-suggestions          the latest run and its suggestions
 *   GET  /api/studio/short-suggestions                            the channel's suggestions across its videos
 *   POST /api/studio/short-suggestions/:id/dismiss
 *   POST /api/studio/short-suggestions/:id/extracted              { shortVideoId } (AUN-SHORTS-EXTRACT)
 *   POST /api/studio/short-suggestions/bulk-dismiss               { ids ≤ 100 }
 *
 * Phase 2 (switch `shortsSuggestAuto`; owners and channel admins, `channel.edit`):
 *   GET  /api/studio/short-suggest-settings                       the channel's automatic setting and its month
 *   PUT  /api/studio/short-suggest-settings                       { auto, includePrivate? }
 */
import { z } from 'zod';
import {
	can,
	channelRoleOf,
	shortSuggestRequestSchema,
	shortSuggestSettingsOf,
	shortSuggestSettingsSchema,
	shortSuggestSettingsViewSchema,
	shortsMonthKey,
	type ShortSuggestSettings,
	type ShortSuggestSettingsView,
	shortSuggestionBulkDismissSchema,
	shortSuggestionExtractedSchema,
	shortSuggestionListQuerySchema,
	shortSuggestionRunViewSchema,
	shortSuggestionViewSchema,
	type VideoObject,
} from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { loadChannelRecord } from '../../lib/channelAccess';
import { channelOwnerTier } from '../../lib/creatorTiers';
import R2Repository from '../../lib/r2Repo';
import { apiError } from '../../lib/api-error';
import { logger } from '../../lib/logger';
import { RecordId } from '../../validation/identifiers';
import {
	ShortSuggestionHttpError,
	allowanceMinutes,
	dismissSuggestions,
	getVideoSuggestions,
	listChannelSuggestions,
	markSuggestionExtracted,
	readSuggestion,
	readSuggestions,
	requestShortSuggestions,
	toSuggestionView,
	usedMinutes,
} from '../../lib/shorts/suggestions';

const ID = z.object({ videoId: RecordId });
const SUGGESTION = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
const bodyJson = <S extends z.ZodType>(schema: S) => ({ content: { 'application/json': { schema } } });
const errorResponse = { description: 'Request failed', ...bodyJson(z.object({ success: z.literal(false), error: z.string() })) };
const response = <S extends z.ZodType>(schema: S) => ({ description: 'Success', ...bodyJson(z.object({ success: z.literal(true), data: schema })) });
const runResult = z.object({
	state: z.enum(['cached', 'existing', 'started', 'needs_captions']),
	run: shortSuggestionRunViewSchema.nullable(),
	suggestions: z.array(shortSuggestionViewSchema),
});

async function handled(c: AppContext, task: () => Promise<Response>): Promise<Response> {
	try {
		return await task();
	} catch (error) {
		if (error instanceof ShortSuggestionHttpError) return apiError(c, error.status as 400, error.code, error.extra);
		logger.error('[ShortSuggestions] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
		return apiError(c, 500, 'internal_error');
	}
}

/** The caller may edit videos on this channel (`video.edit`); returns the channel's owner. */
async function requireChannelEditor(c: AppContext, channelId: string, userId: string): Promise<string> {
	// The Studio acts as one channel at a time: a suggestion of another channel does not exist here
	if (c.get('channelId') && c.get('channelId') !== channelId) throw new ShortSuggestionHttpError(404, 'not_found');
	const channel = await loadChannelRecord({ channels: c.env.channels }, channelId);
	const role = channelRoleOf(channel, userId);
	if (!channel?.userId || channel.isDeleted || channel.isSuspended || !can(role, 'video.edit')) throw new ShortSuggestionHttpError(403, 'forbidden');
	return channel.userId;
}

async function requireVideo(c: AppContext, videoId: string, userId: string): Promise<{ video: VideoObject; ownerId: string }> {
	const video = await new R2Repository<VideoObject>(c.env.videos).getObject(videoId);
	if (!video || video.isDeleted || !video.channelId) throw new ShortSuggestionHttpError(404, 'video_not_found');
	return { video, ownerId: await requireChannelEditor(c, video.channelId, userId) };
}

export class ShortSuggestionsCreate extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: 'Suggest Shorts from a video (or return its running or stored suggestions)',
		description: 'Body (optional): { force?: boolean }. 201 when a run starts; 200 with state cached, existing or needs_captions.',
		request: { params: ID },
		responses: { '200': response(runResult), '201': response(runResult), '402': errorResponse, '403': errorResponse, '404': errorResponse, '422': errorResponse, '503': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const raw = await c.req.json().catch(() => ({}));
		const body = shortSuggestRequestSchema.safeParse(raw ?? {});
		if (!body.success) return apiError(c, 400, 'invalid_request');
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const { video, ownerId } = await requireVideo(c, params.videoId, userId);
			const tier = c.env.SEARCH_DB ? await channelOwnerTier(c.env.SEARCH_DB as never, ownerId) : null;
			const out = await requestShortSuggestions(c.env as never, { video, userId, ownerId, tier, force: body.data.force });
			return c.json({ success: true, data: out }, out.state === 'started' ? 201 : 200);
		});
	}
}

export class ShortSuggestionsGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: "A video's latest Short suggestions run and its suggestions",
		request: { params: ID, query: z.object({ includeDismissed: z.enum(['0', '1']).optional() }) },
		responses: { '200': response(z.object({ run: shortSuggestionRunViewSchema.nullable(), suggestions: z.array(shortSuggestionViewSchema) })), '403': errorResponse, '404': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return handled(c, async () => {
			await requireVideo(c, params.videoId, userId);
			return c.json({ success: true, data: await getVideoSuggestions(c.env as never, params.videoId, query.includeDismissed === '1') });
		});
	}
}

export class ShortSuggestionsList extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: "The channel's Short suggestions across all its analysed videos",
		request: { query: shortSuggestionListQuerySchema },
		responses: { '200': response(z.object({ items: z.array(shortSuggestionViewSchema), nextCursor: z.string().nullable() })), '400': errorResponse, '403': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const parsed = shortSuggestionListQuerySchema.safeParse(c.req.query());
		if (!parsed.success) return apiError(c, 400, 'invalid_request');
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const channelId = parsed.data.channelId ?? c.get('channelId');
			if (!channelId) throw new ShortSuggestionHttpError(400, 'channel_required');
			await requireChannelEditor(c, channelId, userId);
			return c.json({ success: true, data: await listChannelSuggestions(c.env as never, channelId, parsed.data) });
		});
	}
}

export class ShortSuggestionDismiss extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: 'Dismiss a Short suggestion',
		request: { params: SUGGESTION },
		responses: { '200': response(shortSuggestionViewSchema), '403': errorResponse, '404': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const row = await readSuggestion(c.env as never, params.id);
			if (!row) throw new ShortSuggestionHttpError(404, 'suggestion_not_found');
			await requireChannelEditor(c, row.channel_id, userId);
			await dismissSuggestions(c.env as never, [row.id], row.channel_id);
			return c.json({ success: true, data: toSuggestionView((await readSuggestion(c.env as never, row.id))!) });
		});
	}
}

export class ShortSuggestionExtracted extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: 'Record the Short made from a suggestion',
		request: { params: SUGGESTION, body: bodyJson(shortSuggestionExtractedSchema) },
		responses: { '200': response(shortSuggestionViewSchema), '403': errorResponse, '404': errorResponse, '409': errorResponse, '422': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const row = await readSuggestion(c.env as never, params.id);
			if (!row) throw new ShortSuggestionHttpError(404, 'suggestion_not_found');
			await requireChannelEditor(c, row.channel_id, userId);
			// The Short must exist on the same channel
			const short = await new R2Repository<VideoObject>(c.env.videos).getObject(body.shortVideoId);
			if (!short || short.isDeleted || short.channelId !== row.channel_id) throw new ShortSuggestionHttpError(422, 'short_not_found');
			return c.json({ success: true, data: toSuggestionView(await markSuggestionExtracted(c.env as never, row.id, body.shortVideoId, row.channel_id)) });
		});
	}
}

export class ShortSuggestionsBulkDismiss extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: 'Dismiss several Short suggestions',
		request: { body: bodyJson(shortSuggestionBulkDismissSchema) },
		responses: { '200': response(z.object({ dismissed: z.number().int() })), '403': errorResponse, '404': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const ids = [...new Set(body.ids as string[])];
			const rows = await readSuggestions(c.env as never, ids);
			if (rows.length !== ids.length) throw new ShortSuggestionHttpError(404, 'suggestion_not_found');
			// Every channel involved must be one the caller edits
			const byChannel = new Map<string, string[]>();
			for (const row of rows) {
				const list = byChannel.get(row.channel_id) ?? [];
				list.push(row.id);
				byChannel.set(row.channel_id, list);
			}
			for (const channelId of byChannel.keys()) await requireChannelEditor(c, channelId, userId);
			let dismissed = 0;
			for (const [channelId, chIds] of byChannel) dismissed += await dismissSuggestions(c.env as never, chIds, channelId);
			return c.json({ success: true, data: { dismissed } });
		});
	}
}

// --- Phase 2: the channel's automatic setting ---------------------------------------------------

const CHANNEL_QUERY = z.object({ channelId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional() });

type ChannelRecord = { userId?: string; isDeleted?: boolean; isSuspended?: boolean; shortSuggestSettings?: unknown };

/** The channel the Studio acts as (header), or `?channelId=` when it names the same one; owners and channel admins only. */
async function requireChannelManager(c: AppContext, userId: string): Promise<{ channelId: string; channel: ChannelRecord & { userId: string } }> {
	const header = c.get('channelId');
	const query = c.req.query('channelId');
	if (header && query && header !== query) throw new ShortSuggestionHttpError(404, 'not_found');
	const channelId = header || query;
	if (!channelId || !/^[A-Za-z0-9_-]{1,80}$/.test(channelId)) throw new ShortSuggestionHttpError(400, 'channel_required');
	const channel = (await loadChannelRecord({ channels: c.env.channels }, channelId)) as (ChannelRecord & Parameters<typeof channelRoleOf>[0]) | null;
	if (!channel?.userId || channel.isDeleted || channel.isSuspended || !can(channelRoleOf(channel, userId), 'channel.edit')) throw new ShortSuggestionHttpError(403, 'forbidden');
	return { channelId, channel: channel as ChannelRecord & { userId: string } };
}

async function settingsView(c: AppContext, channel: ChannelRecord & { userId: string }, settings: ShortSuggestSettings): Promise<ShortSuggestSettingsView> {
	const db = c.env.SEARCH_DB as D1Database | undefined;
	const tier = db ? await channelOwnerTier(db as never, channel.userId).catch(() => null) : null;
	const used = db ? await usedMinutes(c.env as never, channel.userId, shortsMonthKey(new Date()), 'auto').catch(() => 0) : 0;
	return { ...settings, usedMinutes: used, limitMinutes: allowanceMinutes(tier, 'auto') };
}

/** Writes the channel record's `shortSuggestSettings` with an etag check (a concurrent edit is retried). */
async function writeSettings(c: AppContext, channelId: string, settings: ShortSuggestSettings): Promise<ChannelRecord & { userId: string }> {
	const bucket = c.env.channels as R2Bucket;
	for (let attempt = 1; attempt <= 5; attempt++) {
		const object = await bucket.get(channelId);
		if (!object) throw new ShortSuggestionHttpError(404, 'channel_not_found');
		const channel = await object.json<ChannelRecord & { userId: string }>();
		const next = { ...channel, shortSuggestSettings: settings, dateModified: new Date().toISOString() };
		const written = await bucket.put(channelId, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } });
		if (written) return next;
		await new Promise((r) => setTimeout(r, 25 * attempt));
	}
	throw new ShortSuggestionHttpError(409, 'conflict');
}

export class ShortSuggestSettingsGet extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: "The channel's automatic Short suggestions setting and this month's automatic minutes",
		request: { query: CHANNEL_QUERY },
		responses: { '200': response(shortSuggestSettingsViewSchema), '400': errorResponse, '403': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const { channel } = await requireChannelManager(c, userId);
			return c.json({ success: true, data: await settingsView(c, channel, shortSuggestSettingsOf(channel)) });
		});
	}
}

export class ShortSuggestSettingsPut extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Studio'],
		summary: "Change the channel's automatic Short suggestions setting",
		request: { query: CHANNEL_QUERY, body: bodyJson(shortSuggestSettingsSchema) },
		responses: { '200': response(shortSuggestSettingsViewSchema), '400': errorResponse, '403': errorResponse, '409': errorResponse },
	}, 'required');

	async handle(c: AppContext) {
		const raw = await c.req.json().catch(() => null);
		const body = shortSuggestSettingsSchema.safeParse(raw);
		if (!body.success) return apiError(c, 400, 'invalid_request');
		const userId = this.getUserId(c);
		return handled(c, async () => {
			const { channelId, channel } = await requireChannelManager(c, userId);
			const current = shortSuggestSettingsOf(channel);
			const settings: ShortSuggestSettings = { auto: body.data.auto, includePrivate: body.data.includePrivate ?? current.includePrivate };
			const saved = await writeSettings(c, channelId, settings);
			logger.info('[ShortSuggestions] Automatic setting changed', { channelId, by: userId, ...settings });
			return c.json({ success: true, data: await settingsView(c, saved, settings) });
		});
	}
}
