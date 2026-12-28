/**
 * The tag field's helpers (docs/features/25-tag-suggestions.md), for people who may edit the
 * channel's videos (its owner, admins and editors):
 *
 *   GET  /api/channels/:channelId/tag-suggestions?q=&limit=   the channel's tags, then the glossary
 *   POST /api/channels/:channelId/tag-counterparts            { tags } → each one in the other language
 */
import { z } from 'zod';
import { can, channelRoleOf, MAX_TAGS, parseTagText, shortenTag } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { loadChannelRecord } from '../../lib/channelAccess';
import { executionCtxOf } from '../../lib/channelComments';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { tagCounterparts } from '../../lib/tags/counterparts';
import { pickTagSuggestions, readChannelTags } from '../../lib/tags/suggest';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const answer = (data: z.ZodType) => ({ description: 'Success', ...json(z.object({ success: z.literal(true), data })) });
const errors = Object.fromEntries([400, 401, 403, 404, 429].map((status) => [
	status, { description: 'Request failed', ...json(z.object({ success: z.literal(false), code: z.string(), message: z.string(), lang: z.enum(['en', 'ar']), action: z.string() })) },
]));
const params = z.object({ channelId: z.string().min(1).max(128) });
const language = z.enum(['ar', 'en']);
const privateHeaders = { 'Cache-Control': 'private, no-store' };

/** null: the caller may edit the channel's videos; else the refusal. */
async function refuseUnlessEditor(c: AppContext, channelId: string, userId: string): Promise<Response | null> {
	const channel = await loadChannelRecord(c.env as never, channelId);
	if (!channel || channel.isDeleted) return apiError(c, 404, 'channel_not_found');
	return can(channelRoleOf(channel, userId), 'video.edit') ? null : apiError(c, 403, 'forbidden');
}

export class ChannelTagSuggestions extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Tags'],
			summary: 'Suggest tags while typing',
			description: "The channel's own tags, most used first, then terms from the shared Islamic glossary. Without `q`: the channel's most used tags. `q` ignores case, tashkeel and tatweel. For the channel's owner, admins and editors.",
			request: { params, query: z.object({ q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }) },
			responses: {
				'200': answer(z.object({ suggestions: z.array(z.object({ tag: z.string(), language, source: z.enum(['channel', 'glossary']) })) })),
				...errors,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params: { channelId }, query } = await this.getValidatedData<typeof this.schema>();
		const refused = await refuseUnlessEditor(c, channelId, this.getUserId(c));
		if (refused) return refused;
		const db = (c.env as { SEARCH_DB?: D1Database }).SEARCH_DB;
		const channelTags = db ? await readChannelTags(db as never, channelId) : [];
		return c.json({ success: true, data: { suggestions: pickTagSuggestions(channelTags, query.q ?? '', query.limit) } }, 200, privateHeaders);
	}
}

export class ChannelTagCounterparts extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Tags'],
			summary: 'Tags in the other language',
			description: "Each tag's Arabic or English counterpart, in the order asked: from the shared glossary, else machine translated. `counterpart` is null when there is none or translation is not available; that is never an error. For the channel's owner, admins and editors.",
			request: { params, body: json(z.object({ tags: z.array(z.string().min(1).max(200)).min(1).max(MAX_TAGS) })) },
			responses: {
				'200': answer(z.object({
					counterparts: z.array(z.object({
						tag: z.string(), language, counterpart: z.string().nullable(), counterpartLanguage: language.nullable(), source: z.enum(['glossary', 'machine']).nullable(),
					})),
				})),
				...errors,
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params: { channelId }, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const refused = await refuseUnlessEditor(c, channelId, userId);
		if (refused) return refused;
		// Matched as clean tags, answered under the text that was sent
		const clean = body.tags.map((tag) => {
			const { tags, tooLong } = parseTagText(tag);
			return tags[0] ?? (tooLong[0] ? shortenTag(tooLong[0]) : tag);
		});
		const found = await tagCounterparts(c.env as never, userId, clean, executionCtxOf(c));
		return c.json({ success: true, data: { counterparts: found.map((item, i) => ({ ...item, tag: body.tags[i] })) } }, 200, privateHeaders);
	}
}
