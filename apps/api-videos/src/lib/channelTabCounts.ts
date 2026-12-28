import { creditTabsQuery, type ChannelTabCounts, type ChannelTabCredits } from '@al-ummah/shared-types';
import { channelFormatCountsFromIndex, type OwnershipEnv } from './search/ownership';
import { channelLiveCount, type LiveTabViewer } from './live/channelStreams';
import { readEdgeCache, writeEdgeCache } from './edge-cache';
import { logger } from './logger';

/** The buckets and database the counts read (api-videos env). */
export interface TabCountsEnv extends OwnershipEnv {
	channel_sections?: R2Bucket;
}

/** Section types whose content is channels (the Channels tab: featured + public subscriptions). */
const CHANNEL_SECTION_TYPES = new Set(['featured_channels', 'subscribed_channels']);
/** Sections read at most (a channel has a handful; the Channels tab reads the same list) */
const MAX_SECTIONS = 100;

async function indexedCount(env: TabCountsEnv, table: 'search_playlists' | 'search_posts', channelId: string): Promise<number> {
	const db = env.SEARCH_DB;
	if (!db) throw new Error('SEARCH_DB is not bound');
	// Without the channel index SQLite may scan every visible playlist using its feed index.
	const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} INDEXED BY idx_${table}_channel WHERE channel_id = ? AND visible = 1`).bind(channelId).first<{ n: number }>();
	return Number(row?.n) || 0;
}

type SectionCountCache = { url: string; waitUntil: ((work: Promise<unknown>) => void) | null };
type CountedSection = { type?: string; channelIds?: string[]; content?: { channelIds?: string[] }; consent?: unknown; isDeleted?: boolean };

/** Which tabs hold something the channel is credited on; undefined where its tabs don't show credits. */
async function creditTabs(env: TabCountsEnv, channelId: string, shown: Promise<boolean>): Promise<ChannelTabCredits | undefined> {
	if (!(await shown)) return undefined;
	const db = env.SEARCH_DB;
	if (!db) throw new Error('SEARCH_DB is not bound');
	const { sql, params } = creditTabsQuery(channelId);
	const row = await db.prepare(sql).bind(...params).first<{ videos: number; shorts: number; live: number }>();
	return { videos: row?.videos === 1, shorts: row?.shorts === 1, live: row?.live === 1 };
}

/** Channels the channel shows on its Channels tab: featured ids, plus a public subscriptions section. */
async function featuredChannelCount(env: TabCountsEnv, channelId: string, cache?: SectionCountCache): Promise<number> {
	const bucket = env.channel_sections;
	if (!bucket) throw new Error('channel_sections is not bound');
	const listed = await bucket.list({ prefix: `${channelId}/`, limit: MAX_SECTIONS });
	const objects = listed.objects;
	if (!objects.length) return 0;
	// Membership and contents are validated on every hit, including consent withdrawals.
	const version = JSON.stringify(objects.map(({ key, etag }) => [key, etag]));
	if (cache) {
		const hit = await readEdgeCache<{ version: string; count: number }>(cache.url);
		if (hit?.version === version) return hit.count;
	}
	const ids = new Set<string>();
	let subscriptions = 0;
	let unchanged = true;
	for (let start = 0; start < objects.length; start += 6) {
		await Promise.all(objects.slice(start, start + 6).map(async ({ key, etag }) => {
			const object = await bucket.get(key);
			if (object?.etag !== etag) unchanged = false;
			const section = await object?.json<CountedSection>().catch(() => null);
			if (!section || section.isDeleted || !CHANNEL_SECTION_TYPES.has(String(section.type))) return;
			if (section.type === 'subscribed_channels') {
				if (section.consent) subscriptions = 1;
			} else {
				for (const id of section.channelIds ?? section.content?.channelIds ?? []) if (id && id !== channelId) ids.add(id);
			}
		}));
	}
	const count = ids.size + subscriptions;
	if (cache && unchanged) writeEdgeCache(cache.url, { version, count }, 300, cache.waitUntil);
	return count;
}

/**
 * What each channel tab holds for a visitor (#1669): the page hides empty Shorts, Live,
 * Playlists, Community and Channels tabs (no hollow pages). `live` is what the Live tab
 * lists for this viewer, by the tab's own rule (lib/live/channelStreams.ts). Indexed reads only (never a
 * table or bucket scan). Every count is of the channel's own; `hasCollaborations` says which tabs also hold
 * what it is credited on (R18). Null when any count cannot be read: the page then shows every tab.
 */
export async function channelTabCounts(env: TabCountsEnv, channelId: string, viewer: Promise<LiveTabViewer>, cache?: SectionCountCache, showsCredits: Promise<boolean> = Promise.resolve(false)): Promise<{ counts: ChannelTabCounts; hasCollaborations?: ChannelTabCredits } | null> {
	try {
		const [formats, live, playlists, community, channels, hasCollaborations] = await Promise.all([
			channelFormatCountsFromIndex(env, channelId),
			viewer.then((v) => channelLiveCount(env, channelId, v)),
			indexedCount(env, 'search_playlists', channelId),
			indexedCount(env, 'search_posts', channelId),
			featuredChannelCount(env, channelId, cache),
			creditTabs(env, channelId, showsCredits),
		]);
		if (!formats) return null;
		return { counts: { ...formats, live, playlists, community, channels }, ...(hasCollaborations ? { hasCollaborations } : {}) };
	} catch (error) {
		logger.warn('[channelTabCounts] counts unavailable; every tab shown', { channelId, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}
