/**
 * Viewer blocks applied by the API (wiki AUN-VIEWER-BLOCKS): for a signed-in viewer with blocks, the public
 * lists they read (home, featured, feeds, Explore, search, recommendations and up next, Shorts, trending,
 * sections, live streams and chat, video and post comments, community posts, a channel's videos and Shorts)
 * leave out what the blocked channels published and what blocked people wrote, before the answer leaves the
 * API. Every client gets the same: the web's server rendering (it sends the viewer's token), the browser and
 * the native apps. One indexed D1 read per such request, read while the list is built.
 *
 * Signed out, the web's server sends the device's list (its `aun_vb` cookie) as X-Viewer-Blocks and gets the
 * same treatment, so a guest's server-rendered page leaves it out too.
 *
 * The answers it changed are `private, no-store`, and every answer here varies on Authorization and
 * X-Viewer-Blocks, so no cache hands one viewer's list to another.
 */
import type { MiddlewareHandler } from 'hono';
import { decodeViewerBlocks, MAX_GUEST_VIEWER_BLOCKS, VIEWER_BLOCKS_HEADER, type SearchDb } from '@al-ummah/shared-types';
import { logger } from './logger';
import { viewerBlockSet, type ViewerBlockSet } from './viewerBlocks';

/** The GET routes whose lists are filtered (paths without the /api/v1 alias). */
const FILTERED_ROUTES: RegExp[] = [
	/^\/api\/discovery\/(home|featured)$/,
	/^\/api\/(recommendations|shorts|trending|explore|search|search\/suggestions)$/,
	/^\/api\/videos$/,
	/^\/api\/videos\/search$/,
	/^\/api\/videos\/sections\/[^/]+(\/[^/]+)?$/,
	/^\/api\/videos\/[^/]+\/comments$/,
	/^\/api\/videos\/[^/]+\/comments\/[^/]+\/replies$/,
	/^\/api\/community\/channels\/[^/]+\/posts$/,
	/^\/api\/community\/channels\/[^/]+\/posts\/[^/]+\/comments$/,
	/^\/api\/community\/channels\/[^/]+\/posts\/[^/]+\/comments\/[^/]+\/replies$/,
	/^\/api\/live-streams$/,
	/^\/api\/live-streams\/[^/]+\/chat$/,
	/^\/api\/profile\/subscriptions\/feed$/,
	/^\/api\/channels\/[^/]+\/(videos|shorts)$/,
];

export function isFilteredRoute(path: string): boolean {
	const normalized = path.replace(/^\/api\/v\d+(?=\/)/, '/api').replace(/\/+$/, '');
	return FILTERED_ROUTES.some((re) => re.test(normalized));
}

type Json = unknown;
const isObject = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: Json): string | null => (typeof v === 'string' && v ? v : null);

/** A channel record itself (Explore's new channels, a search result of type channel), not something it published. */
function isChannelRecord(x: Record<string, Json>): boolean {
	if ('channelId' in x) return false;
	return x.type === 'channel' || x.kind === 'channel' || ('handle' in x && ('subscriberCount' in x || 'subscribersCount' in x));
}

/** Whether an item is something a blocked channel published or a blocked person wrote, or a blocked channel itself. */
export function isBlockedItem(x: Json, blocks: ViewerBlockSet): boolean {
	if (!isObject(x)) return false;
	const author = isObject(x.author) ? x.author : null;
	const channel = isObject(x.channel) ? x.channel : null;
	const channelIds = [str(x.channelId), str(x.channel_id), typeof x.channel === 'string' ? str(x.channel) : null, str(author?.channelId), str(channel?.id)];
	if (channelIds.some((id) => id !== null && blocks.channels.has(id))) return true;
	if (isChannelRecord(x) && str(x.id) && blocks.channels.has(x.id as string)) return true;
	const userIds = [str(x.userId), str(x.authorId), str(author?.userId)];
	return userIds.some((id) => id !== null && blocks.users.has(id));
}

/**
 * The value without blocked items: array entries are left out, and a single item held in an object field
 * (the featured `data`) becomes null. The root itself is never removed. Returns how many were taken out.
 */
export function stripBlocked(value: Json, blocks: ViewerBlockSet): { value: Json; removed: number } {
	let removed = 0;
	const walk = (v: Json): Json => {
		if (Array.isArray(v)) {
			const kept: Json[] = [];
			for (const item of v) {
				if (isBlockedItem(item, blocks)) removed++;
				else kept.push(walk(item));
			}
			return kept;
		}
		if (!isObject(v)) return v;
		const out: Record<string, Json> = {};
		for (const [key, child] of Object.entries(v)) {
			if (isObject(child) && isBlockedItem(child, blocks)) {
				removed++;
				out[key] = null;
			} else out[key] = walk(child);
		}
		return out;
	};
	return { value: walk(value), removed };
}

/** Hono middleware: see the file comment. Registered after the optional auth middleware. */
/** A signed-out viewer's list from the X-Viewer-Blocks header; null when absent or empty. */
export function guestBlockSet(header: string | undefined): ViewerBlockSet | null {
	if (!header) return null;
	const channels = new Set<string>();
	const users = new Set<string>();
	for (const { kind, id } of decodeViewerBlocks(header).slice(0, MAX_GUEST_VIEWER_BLOCKS)) {
		(kind === 'channel' ? channels : users).add(id);
	}
	return channels.size || users.size ? { channels, users } : null;
}

export const viewerBlockFilter: MiddlewareHandler = async (c, next) => {
	if (c.req.method !== 'GET' || !isFilteredRoute(c.req.path)) return next();
	const userId = c.get('userId' as never) as string | undefined;
	const db = (c.env as { SEARCH_DB?: SearchDb }).SEARCH_DB;
	let pending: Promise<ViewerBlockSet | null>;
	if (userId && db) {
		// Read while the list is built
		pending = viewerBlockSet(db, userId).catch((error) => {
			logger.error('[ViewerBlocks] Could not read the viewer\'s blocks; list served unfiltered', { userId, path: c.req.path, error: error instanceof Error ? error.message : String(error) });
			return null;
		});
	} else if (!userId) {
		// Signed out: the web's server sends this device's list (its cookie) so the page renders without it
		pending = Promise.resolve(guestBlockSet(c.req.header(VIEWER_BLOCKS_HEADER)));
	} else {
		return next();
	}
	await next();
	c.header('Vary', `Authorization, ${VIEWER_BLOCKS_HEADER}`, { append: true });
	const blocks = await pending;
	if (!blocks || (blocks.channels.size === 0 && blocks.users.size === 0)) return;
	const res = c.res;
	if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return;
	let body: Json;
	try {
		body = await res.clone().json();
	} catch {
		return;
	}
	const { value, removed } = stripBlocked(body, blocks);
	if (removed) c.res = new Response(JSON.stringify(value), { status: res.status, statusText: res.statusText, headers: res.headers });
	// Set after the swap: Hono copies the old answer's headers onto a new one
	c.res.headers.set('Cache-Control', 'private, no-store');
	c.res.headers.delete('ETag');
	if (removed) c.res.headers.delete('Content-Length');
	if (removed) logger.debug('[ViewerBlocks] Left out of a list', { userId, path: c.req.path, removed });
};
