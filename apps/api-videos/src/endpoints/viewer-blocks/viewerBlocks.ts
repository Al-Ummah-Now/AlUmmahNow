/**
 * Viewer blocks (wiki AUN-VIEWER-BLOCKS; lib/viewerBlocks.ts): channels and people the signed-in viewer
 * chose not to see, on every device of the account.
 *
 *   GET    /api/blocked-channels                 { items: [{ kind, id, blockedAt }] }
 *   GET    /api/blocked-channels?details=true    the same, with each one's name and avatar (Settings)
 *   POST   /api/blocked-channels                 { kind?: 'channel' | 'user', id }
 *   POST   /api/blocked-channels/merge           { items: [{ kind, id }] } a signed-out device's list
 *   DELETE /api/blocked-channels/:kind/:id
 *
 * Silent: the blocked side is never told and nothing changes for anyone else. Clients hide what the
 * blocked side published or wrote. A channel the viewer is on the team of, and the viewer themselves,
 * cannot be blocked.
 */
import { z } from 'zod';
import { channelRoleOf, type SearchDb } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { apiError } from '../../lib/api-error';
import { logger } from '../../lib/logger';
import { loadChannelRecord } from '../../lib/channelAccess';
import { resolveCommentAuthors } from '../../lib/commentAuthors';
import {
	BLOCK_TARGET_ID,
	MAX_VIEWER_BLOCKS,
	addViewerBlock,
	countViewerBlocks,
	hasViewerBlock,
	isBlockTarget,
	listViewerBlocks,
	removeViewerBlock,
	type ViewerBlockKind,
	type ViewerBlockRow,
} from '../../lib/viewerBlocks';

const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const Kind = z.enum(['channel', 'user']);
const Item = z.object({
	kind: Kind,
	id: z.string(),
	blockedAt: z.string(),
	displayName: z.string().optional().describe('With details=true: the channel name, or the person\'s name'),
	displayNameLocalized: z.record(z.string(), z.string()).optional(),
	avatarUrl: z.string().optional(),
});
const ListBody = z.object({ success: z.literal(true), items: z.array(Item), max: z.number().int() });

function db(c: AppContext): SearchDb | null {
	return (c.env.SEARCH_DB as unknown as SearchDb | undefined) ?? null;
}

function noStore(c: AppContext) {
	c.header('Cache-Control', 'private, no-store');
}

type Refusal = 'not_found' | 'own_channel' | 'self';

/** Why this target can't be blocked by `userId`, or null when it can. */
async function refusal(c: AppContext, userId: string, kind: ViewerBlockKind, id: string): Promise<Refusal | null> {
	if (kind === 'user') {
		if (id === userId) return 'self';
		return (await c.env.profiles.head(id)) ? null : 'not_found';
	}
	const channel = await loadChannelRecord(c.env as never, id);
	if (!channel) return 'not_found';
	// The viewer's own channel, or one they help run
	return channelRoleOf(channel, userId) ? 'own_channel' : null;
}

async function withDetails(c: AppContext, rows: ViewerBlockRow[]) {
	const subjects = rows.map((r) => (r.kind === 'channel' ? { userId: '', channelId: r.id } : { userId: r.id, channelId: null }));
	const authorOf = await resolveCommentAuthors(c.env as never, subjects, { step: 'viewer-blocks' });
	return rows.map((r, i) => {
		const author = authorOf(subjects[i]);
		return {
			...r,
			displayName: author.displayName,
			...(author.displayNameLocalized ? { displayNameLocalized: author.displayNameLocalized } : {}),
			...(author.avatarUrl ? { avatarUrl: author.avatarUrl } : {}),
		};
	});
}

export class ViewerBlocksList extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Viewer blocks'],
		summary: 'List the channels and people the viewer blocked',
		description: 'Newest first. With `details=true` each entry carries its current name and avatar (read from the channel or profile), for a settings list.',
		request: { query: z.object({ details: z.enum(['true', 'false']).optional() }) },
		responses: {
			'200': { description: 'The blocks', content: { 'application/json': { schema: ListBody } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		noStore(c);
		const rows = await listViewerBlocks(store, userId);
		const items = query?.details === 'true' ? await withDetails(c, rows) : rows;
		return c.json({ success: true as const, items, max: MAX_VIEWER_BLOCKS });
	}
}

export class ViewerBlockAdd extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Viewer blocks'],
		summary: 'Block a channel or a person for the viewer',
		description: "Silent and only for this viewer. Blocking again changes nothing. 400 `own_channel` for a channel the viewer is on the team of, 400 `self` for the viewer's own account, 404 `not_found` for an unknown channel or account, 409 `limit_reached` past the most an account keeps.",
		request: {
			body: { content: { 'application/json': { schema: z.object({ kind: Kind.default('channel'), id: z.string().regex(BLOCK_TARGET_ID) }) } } },
		},
		responses: {
			'200': { description: 'Blocked', content: { 'application/json': { schema: z.object({ success: z.literal(true), added: z.boolean() }) } } },
			'400': { description: 'The viewer\'s own channel or account', content: Err },
			'404': { description: 'No such channel or account', content: Err },
			'409': { description: 'The list is full', content: Err },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		const kind = (body.kind ?? 'channel') as ViewerBlockKind;
		if (await hasViewerBlock(store, userId, kind, body.id)) return c.json({ success: true as const, added: false });
		const refused = await refusal(c, userId, kind, body.id);
		if (refused === 'not_found') return apiError(c, 404, 'not_found');
		if (refused) return apiError(c, 400, refused);
		if ((await countViewerBlocks(store, userId)) >= MAX_VIEWER_BLOCKS) return apiError(c, 409, 'limit_reached', { max: MAX_VIEWER_BLOCKS } as never);
		const added = await addViewerBlock(store, userId, kind, body.id);
		logger.debug('[ViewerBlocks] Blocked', { userId, kind, targetId: body.id, added });
		return c.json({ success: true as const, added });
	}
}

export class ViewerBlocksMerge extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Viewer blocks'],
		summary: "Add a signed-out device's blocks to the account",
		description: 'Used once at sign-in with what the device kept while signed out. Entries that cannot be blocked (unknown, the viewer\'s own) and entries past the limit are skipped. Answers the whole list afterwards.',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({ items: z.array(z.object({ kind: Kind, id: z.string().regex(BLOCK_TARGET_ID) })).max(MAX_VIEWER_BLOCKS) }),
					},
				},
			},
		},
		responses: {
			'200': { description: 'The whole list after the merge', content: { 'application/json': { schema: ListBody.extend({ added: z.number().int(), skipped: z.number().int() }) } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		noStore(c);
		const existing = await listViewerBlocks(store, userId);
		const have = new Set(existing.map((r) => `${r.kind}:${r.id}`));
		const wanted = new Map<string, { kind: ViewerBlockKind; id: string }>();
		for (const item of body.items) {
			if (!isBlockTarget(item.kind, item.id)) continue;
			const key = `${item.kind}:${item.id}`;
			if (!have.has(key)) wanted.set(key, { kind: item.kind, id: item.id });
		}
		let room = Math.max(0, MAX_VIEWER_BLOCKS - existing.length);
		let added = 0;
		let skipped = body.items.length - wanted.size;
		// The device's list in its own order, oldest last; each target is read once
		const now = Date.now();
		let step = 0;
		for (const { kind, id } of wanted.values()) {
			if (room === 0 || (await refusal(c, userId, kind, id))) {
				skipped++;
				continue;
			}
			// One millisecond apart so the list keeps the device's order (newest first)
			if (await addViewerBlock(store, userId, kind, id, new Date(now - step++))) {
				added++;
				room--;
			}
		}
		logger.debug('[ViewerBlocks] Merged', { userId, added, skipped });
		return c.json({ success: true as const, items: await listViewerBlocks(store, userId), max: MAX_VIEWER_BLOCKS, added, skipped });
	}
}

export class ViewerBlockRemove extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ['Viewer blocks'],
		summary: 'Unblock a channel or a person',
		request: { params: z.object({ kind: Kind, id: z.string().regex(BLOCK_TARGET_ID) }) },
		responses: {
			'200': { description: 'Unblocked (or was not blocked)', content: { 'application/json': { schema: z.object({ success: z.literal(true), removed: z.boolean() }) } } },
			'503': { description: 'The index is not available', content: Err },
		},
	}, 'required');

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const store = db(c);
		if (!store) return apiError(c, 503, 'index_unavailable');
		const removed = await removeViewerBlock(store, userId, params.kind as ViewerBlockKind, params.id);
		logger.debug('[ViewerBlocks] Unblocked', { userId, kind: params.kind, targetId: params.id, removed });
		return c.json({ success: true as const, removed });
	}
}
