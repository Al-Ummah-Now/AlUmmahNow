/**
 * `collaborators` on every answer that carries a video or a recording (AUN-958, R11, R13): the channels
 * credited on it, in the owner's order, beside its unchanged channelId and channelName.
 *
 * They are added to the finished answer, after every cache was read (the anonymous first page, home, the
 * kept video cards), so a removed or hidden channel's name is gone with the next answer and no cache holds one.
 * One round trip to the search index per answer, whatever the number of videos. Without a credit the field is
 * left out, never an empty list; so it is while the switch is off or the read fails.
 *
 * A watch history entry is a copy kept from when the video was watched, shown whatever became of the video. It
 * gets names only where its route says that the viewer may still open the video (creditOnly).
 *
 * It runs inside viewerBlockFilter, which leaves out the videos of a credited channel the viewer blocked, and
 * inside the URL signing, which serves the names' pictures.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { COLLABORATION_ITEM_KINDS, collaboratorsOfQuery, creditedChannelIdsQuery, featureGate, hasKidsProtections, type CollaborationItemKind, type SearchChannelPayload, type SearchDb, type VideoCollaborator } from '@al-ummah/shared-types';
import { logger } from './logger';
import { normalizeApiPath } from './apiPath';
import { subscribedAmong } from './subscription-store';
import { collaborationSettingsOf } from './collaborationRows';

type Json = Record<string, unknown>;

/** The routes whose answers carry videos or recordings (paths without the /api/v1 alias). test/credits-routes.spec.ts holds the rest to a reason. */
const CREDITED_ROUTES: RegExp[] = [
	/^\/api\/discovery\/(home|featured)$/,
	/^\/api\/(recommendations|shorts|trending|explore|search|watch-history|continue-watching|not-interested)$/,
	/^\/api\/videos$/,
	/^\/api\/videos\/sections\/[^/]+(\/[^/]+)?$/,
	// One video, and its lists of the same depth (search, scheduled)
	/^\/api\/videos\/[^/]+$/,
	/^\/api\/videos\/[^/]+\/play$/,
	/^\/api\/playlists\/[^/]+(\/queue)?$/,
	/^\/api\/library\/(watch-later|liked)$/,
	/^\/api\/live-streams(\/[^/]+)?$/,
	/^\/api\/profile\/subscriptions\/feed$/,
	/^\/api\/channels\/[^/]+\/(videos|shorts|live|content|sections\/populated)$/,
];
const ONE_ITEM = /^\/api\/(videos|live-streams)\/[^/]+$/;

/** GET, and the save of one video or stream: its answer replaces the one the app shows. */
export function carriesCredits(method: string, path: string): boolean {
	const normalized = normalizeApiPath(path);
	if (method === 'GET') return CREDITED_ROUTES.some((re) => re.test(normalized));
	return (method === 'PUT' || method === 'PATCH') && ONE_ITEM.test(normalized);
}

/** Whether collaborations are on; off while the switch cannot be read. */
export const collaborationsOn = async (env: object): Promise<boolean> => (await featureGate(env as never, 'collaborations').catch(() => ({ on: false as const }))).on;

/** Whether a channel's tabs hold what it is credited on: the switch (off while it cannot be read), and the channel's own choice (R18). */
export async function showsCredits(env: object, channel: Parameters<typeof collaborationSettingsOf>[0]): Promise<boolean> {
	return collaborationSettingsOf(channel).showInTabs && (await collaborationsOn(env));
}

const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The key of the videos of a kept list that the viewer may open. */
const OPENS = 'creditedVideos' as never;
const NONE: ReadonlySet<string> = new Set();

/** For a route that lists kept copies: only these videos may get names. Without the call none does. */
export function creditOnly(c: Context<any>, videoIds: ReadonlySet<string>): void {
	c.set(OPENS, videoIds as never);
}

const AHEAD = 'creditsAhead' as never;
interface CreditsAhead {
	id: string;
	credits: Promise<Map<string, VideoCollaborator[]> | null>;
}

/**
 * For a route that knows which video it will answer with, once it knows that the caller may have it: starts reading
 * its credits beside the route's own reads. creditedChannels uses them, and reads them itself when they failed.
 */
export function readCreditsAhead(c: Context<any>, id: string): void {
	const db = (c.env as { SEARCH_DB?: SearchDb }).SEARCH_DB;
	if (!db) return;
	const read = async () => ((await collaborationsOn(c.env)) ? creditsOf(db, [id]) : null);
	c.set(AHEAD, { id, credits: read().catch(() => null) } satisfies CreditsAhead as never);
}

/** The id of the video or recording this object is, whichever list it stands in; null for anything else. */
function creditedItemId(x: Json, opens: ReadonlySet<string>): string | null {
	if (!text(x.channelId) || 'videosCount' in x) return null;
	// The watch history names the video by videoId, beside the entry's own id
	if ('videoTitle' in x) return opens.has(x.videoId as string) ? text(x.videoId) : null;
	return 'title' in x ? text(x.id) : null;
}

/** Every video and recording in an answer, by id. */
export function creditedItems(value: unknown, opens: ReadonlySet<string> = NONE, found = new Map<string, Json[]>()): Map<string, Json[]> {
	if (Array.isArray(value)) for (const item of value) creditedItems(item, opens, found);
	else if (value && typeof value === 'object') {
		const id = creditedItemId(value as Json, opens);
		if (id) found.set(id, [...(found.get(id) ?? []), value as Json]);
		for (const child of Object.values(value)) if (child && typeof child === 'object') creditedItems(child, opens, found);
	}
	return found;
}

/** Credited channels everyone may see, by the id of the video or recording. Throws when the index can't be read. */
export async function creditsOf(db: SearchDb, ids: string[], kinds: readonly CollaborationItemKind[] = COLLABORATION_ITEM_KINDS): Promise<Map<string, VideoCollaborator[]>> {
	const credits = new Map<string, VideoCollaborator[]>();
	if (!ids.length) return credits;
	const parts = kinds.map((kind) => collaboratorsOfQuery(kind, ids));
	const pages = (await db.batch(parts.map((p) => db.prepare(p.sql).bind(...p.params)))) as Array<{ results?: Array<{ item_id: string; channel_id: string; payload: string }> }>;
	for (const row of pages.flatMap((page) => page.results ?? [])) {
		const channel = JSON.parse(row.payload) as SearchChannelPayload;
		credits.set(row.item_id, [
			...(credits.get(row.item_id) ?? []),
			{
				id: row.channel_id,
				name: channel.name,
				...(channel.nameLocalized ? { nameLocalized: channel.nameLocalized } : {}),
				...(channel.handle ? { handle: channel.handle } : {}),
				...(channel.avatarUrl ? { avatarUrl: channel.avatarUrl } : {}),
				isVerified: channel.isVerified === true,
				subscriberCount: channel.subscribersCount ?? 0,
			},
		]);
	}
	return credits;
}

/** These videos with the channels credited on each, for a list that ranks by channel; unchanged when they can't be read. One seek for each video. */
export async function withCreditedChannels<T extends { id: string }>(db: SearchDb, videos: T[]): Promise<Array<T & { creditedChannels?: string[] }>> {
	if (!videos.length) return videos;
	const part = creditedChannelIdsQuery(videos.map((v) => v.id));
	const credits = new Map<string, string[]>();
	try {
		const { results } = await db.prepare(part.sql).bind(...part.params).all<{ item_id: string; channel_id: string }>();
		for (const row of results ?? []) credits.set(row.item_id, [...(credits.get(row.item_id) ?? []), row.channel_id]);
	} catch (error) {
		logger.warn('[Collaborations] Credited channels not read for a ranking', { error: error instanceof Error ? error.message : String(error) });
	}
	return videos.map((v) => (credits.has(v.id) ? { ...v, creditedChannels: credits.get(v.id) } : v));
}

/** Seconds a cache outside the API may keep an answer with names: how long one that ended can still be read there. */
const NAMES_MAX_AGE = 60;

/** The same Cache-Control with no time over NAMES_MAX_AGE; serving it stale after that is left out. */
export function cappedCacheControl(value: string): string {
	return value
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part && !/^stale-/i.test(part))
		.map((part) => part.replace(/^(max-age|s-maxage)\s*=\s*"?(\d+)"?$/i, (_all, name: string, seconds: string) => `${name}=${Math.min(Number(seconds), NAMES_MAX_AGE)}`))
		.join(', ');
}

/** Hono middleware: see the file comment. */
export const creditedChannels: MiddlewareHandler = async (c, next) => {
	await next();
	const env = c.env as { SEARCH_DB?: SearchDb; NOTIFICATIONS_DB?: D1Database };
	const db = env.SEARCH_DB;
	const res = c.res;
	if (!db || !carriesCredits(c.req.method, c.req.path) || !res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return;
	try {
		if (!(await featureGate(env as never, 'collaborations')).on) return;
		const body = (await res.clone().json()) as unknown;
		const items = creditedItems(body, (c.get(OPENS) as ReadonlySet<string> | undefined) ?? NONE);
		const ahead = c.get(AHEAD) as CreditsAhead | undefined;
		const known = ahead && items.has(ahead.id) ? await ahead.credits : null;
		const rest = await creditsOf(db, [...items.keys()].filter((id) => !known || id !== ahead!.id));
		const credits = known ? new Map([...known, ...rest]) : rest;
		if (!credits.size) return;
		const path = normalizeApiPath(c.req.path);
		const one = ONE_ITEM.test(path) ? decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)) : null;
		const userId = c.get('userId' as never) as string | undefined;
		const own = one ? (credits.get(one) ?? []) : [];
		// The watch page's sheet has a Subscribe button for each channel (R12)
		const followed = own.length && userId
			? await subscribedAmong(env.NOTIFICATIONS_DB, userId, own.map((ch) => ch.id)).catch((error) => {
				// Unknown is left out: "not subscribed" would be a claim, and the names don't depend on it
				logger.error('[Collaborations] Subscriptions to credited channels not read', { videoId: one, error: error instanceof Error ? error.message : String(error) });
				return null;
			})
			: null;
		for (const [id, places] of items) {
			const channels = credits.get(id);
			if (!channels) continue;
			const shown = channels.map(({ subscriberCount, ...channel }) => (id === one ? { ...channel, subscriberCount, ...(followed ? { isSubscribed: followed.has(channel.id) } : {}) } : channel));
			for (const item of places) {
				item.collaborators = shown;
				// Names on a video for kids are not links. An answer from the index knows it by the category
				if (hasKidsProtections(item)) item.madeForKids = true;
			}
		}
		c.res = new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers: res.headers });
		// After the swap: Hono copies the old answer's headers onto a new one
		c.res.headers.delete('Content-Length');
		const kept = res.headers.get('Cache-Control');
		if (kept) c.res.headers.set('Cache-Control', cappedCacheControl(kept));
	} catch (error) {
		logger.error('[Collaborations] Credited channels not added to an answer; it shows the owner only', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
	}
};
