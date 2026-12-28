/**
 * Viewer blocks applied by the API (wiki AUN-VIEWER-BLOCKS): for a signed-in viewer with blocks, the public
 * lists they read (home, featured, feeds, Explore, search, recommendations and up next, Shorts, trending,
 * sections, live streams and chat, video and post comments, community posts, a channel's videos, Shorts,
 * streams and the sections of its Home tab)
 * leave out what the blocked channels published and what blocked people wrote, before the answer leaves the
 * API. Every client gets the same: the web's server rendering (it sends the viewer's token), the browser and
 * the native apps. One indexed D1 read per such request, read while the list is built.
 *
 * Signed out, the web's server sends the device's list (its `aun_vb` cookie) as X-Viewer-Blocks and gets the
 * same treatment, so a guest's server-rendered page leaves it out too.
 *
 * Videos the viewer marked "Not interested" (Epic 29.11, lib/notInterested.ts; signed out, X-Not-Interested)
 * are left out the same way, but only of what the site suggests (isSuggestionList): search, channels and the
 * subscriptions feed still show them.
 *
 * The answers of a viewer with either list are `private, no-store`, and every answer here varies on
 * Authorization and both headers, so no cache hands one viewer's list to another.
 */
import type { MiddlewareHandler } from 'hono';
import { decodeNotInterested, decodeViewerBlocks, MAX_GUEST_VIEWER_BLOCKS, NOT_INTERESTED_HEADER, VIEWER_BLOCKS_HEADER, type SearchDb } from '@al-ummah/shared-types';
import { isSectionContentEmpty, type SectionContent } from './channelSectionPopulator';
import { logger } from './logger';
import { notInterestedSet } from './notInterested';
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
	/^\/api\/channels\/[^/]+\/(videos|shorts|live|sections\/populated)$/,
];

/** The path without the version alias and a closing slash. */
export const normalizeApiPath = (path: string) => path.replace(/^\/api\/v\d+(?=\/)/, '/api').replace(/\/+$/, '');

export function isFilteredRoute(path: string): boolean {
	const normalized = normalizeApiPath(path);
	return FILTERED_ROUTES.some((re) => re.test(normalized));
}

/** The lists that suggest videos: each is one of FILTERED_ROUTES. */
const SUGGESTION_ROUTES: RegExp[] = [
	/^\/api\/discovery\/(home|featured)$/,
	/^\/api\/(recommendations|shorts|trending|explore)$/,
	/^\/api\/videos\/sections\/[^/]+(\/[^/]+)?$/,
];

/** GET /api/videos is a suggestion only as the site's own list: one channel's videos and a title search are not. */
export function isSuggestionList(path: string, list: { channelId?: string; q?: string } = {}): boolean {
	const normalized = normalizeApiPath(path);
	if (normalized === '/api/videos') return !list.channelId && !list.q;
	return SUGGESTION_ROUTES.some((re) => re.test(normalized));
}

type Json = unknown;
const NONE: ReadonlySet<string> = new Set();
const NO_BLOCKS: ViewerBlockSet = { channels: NONE, users: NONE };
const isObject = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: Json): string | null => (typeof v === 'string' && v ? v : null);

/** A channel record itself (Explore's new channels, a search result of type channel), not something it published. */
function isChannelRecord(x: Record<string, Json>): boolean {
	if ('channelId' in x) return false;
	return x.type === 'channel' || x.kind === 'channel' || ('handle' in x && ('subscriberCount' in x || 'subscribersCount' in x));
}

/** The channels credited on a video (lib/credits.ts), also of the video a search result holds. */
function creditedIds(x: Record<string, Json>): string[] {
	const video = isObject(x.video) ? x.video : null;
	return [x.collaborators, video?.collaborators].flatMap((list) => (Array.isArray(list) ? list.flatMap((ch) => (isObject(ch) && str(ch.id) ? [ch.id as string] : [])) : []));
}

/** Whether an item is something a blocked channel published or is credited on, a blocked person wrote, or a blocked channel itself. */
export function isBlockedItem(x: Json, blocks: ViewerBlockSet): boolean {
	if (!isObject(x)) return false;
	const author = isObject(x.author) ? x.author : null;
	const channel = isObject(x.channel) ? x.channel : null;
	const channelIds = [str(x.channelId), str(x.channel_id), typeof x.channel === 'string' ? str(x.channel) : null, str(author?.channelId), str(channel?.id)];
	if (channelIds.some((id) => id !== null && blocks.channels.has(id)) || creditedIds(x).some((id) => blocks.channels.has(id))) return true;
	if (isChannelRecord(x) && str(x.id) && blocks.channels.has(x.id as string)) return true;
	const userIds = [str(x.userId), str(x.authorId), str(author?.userId)];
	return userIds.some((id) => id !== null && blocks.users.has(id));
}

/**
 * The value without blocked items: array entries are left out, and a single item held in an object field
 * (the featured `data`) becomes null. The root itself is never removed. Returns how many were taken out.
 */
export function stripBlocked(value: Json, blocks: ViewerBlockSet, hiddenVideos: ReadonlySet<string> = NONE): { value: Json; removed: number } {
	const left = (item: Json) => isBlockedItem(item, blocks) || (hiddenVideos.size > 0 && isObject(item) && str(item.id) !== null && hiddenVideos.has(item.id as string));
	let removed = 0;
	const walk = (v: Json): Json => {
		if (Array.isArray(v)) {
			const kept: Json[] = [];
			for (const item of v) {
				if (left(item)) removed++;
				else kept.push(walk(item));
			}
			return kept;
		}
		if (!isObject(v)) return v;
		const out: Record<string, Json> = {};
		for (const [key, child] of Object.entries(v)) {
			if (isObject(child) && left(child)) {
				removed++;
				out[key] = null;
			} else out[key] = walk(child);
		}
		return out;
	};
	return { value: walk(value), removed };
}

/**
 * The sections of a channel's Home tab without blocked items. A section left with nothing is left out, as the
 * route does for one that is empty (an app would show its title over nothing). Who edits the layout gets it as
 * visitors do, whatever they blocked: a section that visitors see must not read as an empty one.
 */
function stripHomeSections(body: Json, blocks: ViewerBlockSet): { value: Json; removed: number } {
	const listed = isObject(body) && isObject(body.result) ? body.result.sections : null;
	if (Array.isArray(listed) && listed.some((section) => isObject(section) && section.canEdit === true)) return { value: body, removed: 0 };
	const stripped = stripBlocked(body, blocks);
	const result = isObject(stripped.value) ? stripped.value.result : null;
	if (!stripped.removed || !isObject(result) || !Array.isArray(result.sections)) return stripped;
	result.sections = result.sections.filter((section) => !isObject(section) || !isObject(section.populatedContent) || !isSectionContentEmpty(String(section.type), section.populatedContent as SectionContent));
	if (isObject(result.pagination)) result.pagination.total = (result.sections as Json[]).length;
	return stripped;
}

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

/** The viewer's "Not interested" ids for this request (none when the route is not filtered by them). */
export function requestNotInterested(c: { get: (key: never) => unknown }): Promise<ReadonlySet<string>> {
	return (c.get('notInterested' as never) as Promise<ReadonlySet<string>> | undefined) ?? Promise.resolve(NONE);
}

/** Hono middleware: see the file comment. Registered after the optional auth middleware. */
export const viewerBlockFilter: MiddlewareHandler = async (c, next) => {
	if (c.req.method !== 'GET' || !isFilteredRoute(c.req.path)) return next();
	const userId = c.get('userId' as never) as string | undefined;
	const db = (c.env as { SEARCH_DB?: SearchDb }).SEARCH_DB;
	const suggests = isSuggestionList(c.req.path, { channelId: c.req.query('channelId') || c.req.header('channelId'), q: c.req.query('q')?.trim() });
	let blocked: Promise<ViewerBlockSet | null>;
	let hidden: Promise<ReadonlySet<string>> = Promise.resolve(NONE);
	if (userId && db) {
		// Read while the list is built; a list that can't be read filters nothing
		const unread = (what: string) => (error: unknown) => {
			logger.error(`[ViewerBlocks] Could not read the viewer's ${what}; list served without that filter`, { userId, path: c.req.path, error: error instanceof Error ? error.message : String(error) });
			return null;
		};
		blocked = viewerBlockSet(db, userId).catch(unread('blocks'));
		if (suggests) hidden = notInterestedSet(db, userId).catch(unread('not-interested videos')).then((ids) => ids ?? NONE);
	} else if (!userId) {
		// Signed out: the web's server sends this device's lists (its cookies) so the page renders without them
		blocked = Promise.resolve(guestBlockSet(c.req.header(VIEWER_BLOCKS_HEADER)));
		if (suggests) hidden = Promise.resolve(new Set(decodeNotInterested(c.req.header(NOT_INTERESTED_HEADER))));
	} else {
		return next();
	}
	// The featured video picks another one instead of answering nothing (endpoints/discovery/featured.ts)
	c.set('notInterested' as never, hidden as never);
	await next();
	c.header('Vary', `Authorization, ${VIEWER_BLOCKS_HEADER}, ${NOT_INTERESTED_HEADER}`, { append: true });
	const [blocks, hiddenVideos] = await Promise.all([blocked, hidden]);
	if (!(blocks && (blocks.channels.size || blocks.users.size)) && hiddenVideos.size === 0) return;
	const res = c.res;
	if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return;
	let body: Json;
	try {
		body = await res.clone().json();
	} catch {
		return;
	}
	const { value, removed } = /\/sections\/populated\/?$/.test(c.req.path) ? stripHomeSections(body, blocks ?? NO_BLOCKS) : stripBlocked(body, blocks ?? NO_BLOCKS, hiddenVideos);
	if (removed) c.res = new Response(JSON.stringify(value), { status: res.status, statusText: res.statusText, headers: res.headers });
	// Set after the swap: Hono copies the old answer's headers onto a new one
	c.res.headers.set('Cache-Control', 'private, no-store');
	c.res.headers.delete('ETag');
	if (removed) c.res.headers.delete('Content-Length');
	if (removed) logger.debug('[ViewerBlocks] Left out of a list', { userId, path: c.req.path, removed });
};
