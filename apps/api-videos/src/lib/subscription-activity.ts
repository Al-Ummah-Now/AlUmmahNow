/**
 * What is new in a member's subscriptions (Story 29.15): each channel's newest public video, its own or one it
 * was credited on before that came out (AUN-958, R15), whether it
 * is live, and whether that video is newer than the member's last visit. Two queries for all the
 * channels together, whatever their number: one on the search index, one on the member's own rows.
 */
import { LIVE_METADATA_TABLE, newestCreditSql, type SearchChannelPayload } from '@al-ummah/shared-types';
import { collaborationsOn } from './credits';
import { logger } from './logger';

/** A video older than this is no longer new, visited or not. */
export const NEW_VIDEO_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export const SUBSCRIPTION_SORTS = ['oldest', 'recent', 'activity', 'name'] as const;
export type SubscriptionSort = (typeof SUBSCRIPTION_SORTS)[number];
export const SUBSCRIPTION_FILTERS = ['all', 'new', 'live'] as const;
export type SubscriptionFilter = (typeof SUBSCRIPTION_FILTERS)[number];

type IndexedChannel = Pick<SearchChannelPayload, 'name' | 'nameLocalized' | 'avatarUrl' | 'handle'>;

export interface ChannelActivity {
	id: string;
	/** From the search index; null for a channel the public can't find */
	channel: IndexedChannel | null;
	latestVideoAt: number | null;
	isLive: boolean;
	hasNew: boolean;
	/** The member chose not to see this channel (viewer_blocks) */
	blocked: boolean;
}

/** New: published after the last visit (or after subscribing), within the window. */
export function isNewSince(publishedAt: number | null, since: number | null, now: number): boolean {
	return publishedAt !== null && publishedAt <= now && publishedAt > Math.max(since ?? 0, now - NEW_VIDEO_WINDOW_MS);
}

/** Null when the search index is not bound or a query fails. The order of `channelIds` is kept. */
export async function subscriptionActivity(
	env: { SEARCH_DB?: unknown; NOTIFICATIONS_DB?: D1Database },
	userId: string,
	channelIds: string[],
	now = Date.now(),
): Promise<ChannelActivity[] | null> {
	const search = env.SEARCH_DB as D1Database | undefined;
	if (!search) return null;
	if (channelIds.length === 0) return [];
	const credits = await collaborationsOn(env);
	try {
		const [indexed, visits] = await Promise.all([
			search
				.prepare(
					`SELECT j.value AS id, c.id IS NOT NULL AS found,
					        json_extract(c.payload, '$.name') AS name, json_extract(c.payload, '$.nameLocalized') AS names,
					        json_extract(c.payload, '$.avatarUrl') AS avatar, json_extract(c.payload, '$.handle') AS handle,
					        (SELECT v.created_at FROM search_videos v WHERE v.channel_id = j.value AND v.visible = 1 ORDER BY v.created_at DESC LIMIT 1) AS latest,
					        ${credits ? newestCreditSql('j.value', '?2') : 'NULL'} AS credited,
					        EXISTS (SELECT 1 FROM ${LIVE_METADATA_TABLE} l WHERE l.channel_id = j.value AND l.status = 'live' AND l.visibility = 'public' AND l.recording_withheld = 0 AND l.purge_pending = 0) AS live,
					        EXISTS (SELECT 1 FROM viewer_blocks b WHERE b.user_id = ?2 AND b.kind = 'channel' AND b.target_id = j.value) AS blocked
					 FROM json_each(?1) AS j LEFT JOIN search_channels c ON c.id = j.value AND c.visible = 1`,
				)
				.bind(JSON.stringify(channelIds), userId)
				.all<{ id: string; found: number; name: string | null; names: string | null; avatar: string | null; handle: string | null; latest: number | null; credited: number | null; live: number; blocked: number }>(),
			env.NOTIFICATIONS_DB
				?.prepare('SELECT channel_id, COALESCE(visited_at, created_at) AS since FROM channel_subscribers WHERE user_id = ?1')
				.bind(userId)
				.all<{ channel_id: string; since: number }>(),
		]);
		const since = new Map((visits?.results ?? []).map((row) => [row.channel_id, Number(row.since)]));
		const rows = new Map((indexed.results ?? []).map((row) => [row.id, row]));
		return channelIds.map((id) => {
			const row = rows.get(id);
			const latest = Math.max(Number(row?.latest ?? 0), Number(row?.credited ?? 0)) || null;
			return {
				id,
				channel: row?.found
					? {
							name: row.name ?? '',
							nameLocalized: row.names ? (JSON.parse(row.names) as Record<string, string>) : undefined,
							avatarUrl: row.avatar ?? undefined,
							handle: row.handle ?? undefined,
						}
					: null,
				latestVideoAt: latest,
				isLive: row?.live === 1,
				// Without the member's row there is no visit to compare with
				hasNew: since.has(id) && isNewSince(latest, since.get(id)!, now),
				blocked: row?.blocked === 1,
			};
		});
	} catch (error) {
		logger.warn('[Subscriptions] Activity query failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

const byActivity = (a: ChannelActivity, b: ChannelActivity) =>
	Number(b.isLive) - Number(a.isLive) || (b.latestVideoAt ?? 0) - (a.latestVideoAt ?? 0);

/** `oldest` is the order the ids came in: by when the member subscribed. */
export function sortActivity(items: ChannelActivity[], sort: SubscriptionSort, lang: 'en' | 'ar'): ChannelActivity[] {
	if (sort === 'oldest') return items;
	if (sort === 'recent') return [...items].reverse();
	if (sort === 'activity') return [...items].sort(byActivity);
	const nameOf = (item: ChannelActivity) => item.channel?.nameLocalized?.[lang] || item.channel?.name || item.channel?.handle || '';
	// A channel without a public name goes last
	return [...items].sort((a, b) => {
		const [x, y] = [nameOf(a), nameOf(b)];
		return x && y ? x.localeCompare(y, lang, { sensitivity: 'base', numeric: true }) : Number(!x) - Number(!y);
	});
}

/** The side menu's order: live, then with new videos, then by the newest video. */
export function menuOrder(items: ChannelActivity[]): ChannelActivity[] {
	return [...items].sort((a, b) => Number(b.isLive) - Number(a.isLive) || Number(b.hasNew) - Number(a.hasNew) || byActivity(a, b));
}

const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export function filterActivity(items: ChannelActivity[], filter: SubscriptionFilter, query: string): ChannelActivity[] {
	const words = fold(query).split(/\s+/).filter(Boolean);
	return items.filter((item) => {
		if (filter === 'new' && !item.hasNew) return false;
		if (filter === 'live' && !item.isLive) return false;
		if (words.length === 0) return true;
		const text = fold([item.channel?.name, item.channel?.handle, ...Object.values(item.channel?.nameLocalized ?? {})].filter(Boolean).join(' '));
		return words.every((word) => text.includes(word));
	});
}

/** The member opened a channel's page: one row. Never moves back in time. */
export async function markChannelVisited(db: D1Database, userId: string, channelId: string, now = Date.now()): Promise<void> {
	await db
		.prepare('UPDATE channel_subscribers SET visited_at = MAX(COALESCE(visited_at, 0), ?3) WHERE channel_id = ?1 AND user_id = ?2')
		.bind(channelId, userId, now)
		.run();
}

export async function markAllVisited(db: D1Database, userId: string, now = Date.now()): Promise<void> {
	await db.prepare('UPDATE channel_subscribers SET visited_at = MAX(COALESCE(visited_at, 0), ?2) WHERE user_id = ?1').bind(userId, now).run();
}

export async function markFeedVisited(db: D1Database, userId: string, now = Date.now()): Promise<void> {
	await db
		.prepare(
			`INSERT INTO subscription_feed_visits (user_id, visited_at) VALUES (?1, ?2)
			 ON CONFLICT (user_id) DO UPDATE SET visited_at = MAX(visited_at, excluded.visited_at)`,
		)
		.bind(userId, now)
		.run();
}

export async function feedVisitedAt(db: D1Database | undefined, userId: string): Promise<number | null> {
	const row = await db?.prepare('SELECT visited_at FROM subscription_feed_visits WHERE user_id = ?1').bind(userId).first<{ visited_at: number }>();
	return row ? Number(row.visited_at) : null;
}
