/**
 * One message that an ad was shown or its link opened (docs/features/ads.md §Counting). Its five values
 * become one Workers Analytics Engine point and nothing else is kept: no account, cookie, address or user agent.
 */
import { ADS_CACHE_SECONDS, AD_PLATFORMS_OPEN, isAutomatedAgent, isCrawlerUserAgent, type AdCountMessage, type AdSurface } from '@al-ummah/shared-types';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../edge-cache';

export interface AdCountEnv {
	SEARCH_DB: D1Database;
	/** Unset locally: messages are checked and dropped */
	AD_EVENTS?: { writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
}

/** Where an ad may show */
interface Countable {
	id: string;
	surfaces: AdSurface[];
}

/** A list is kept for a while and a page is open for a while: an ad that starts or ends around now still counts */
const SLACK_MS = 5 * 60_000;

/** The ads that may show now: a message about any other is dropped. */
export async function countableAds(db: D1Database, now = Date.now()): Promise<Countable[]> {
	const { results = [] } = await db
		.prepare('SELECT id, on_home, on_watch FROM ads WHERE enabled = 1 AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?)')
		.bind(new Date(now + SLACK_MS).toISOString(), new Date(now - SLACK_MS).toISOString())
		.all<{ id: string; on_home: number; on_watch: number }>();
	return results.map((r) => ({ id: r.id, surfaces: [...(r.on_home ? ['home' as const] : []), ...(r.on_watch ? ['watch' as const] : [])] }));
}

/** A search engine or a link preview draws the page as a person's browser does */
export const isPersonsBrowser = (userAgent: string | undefined): boolean => !!userAgent && !isAutomatedAgent(userAgent) && !isCrawlerUserAgent(userAgent);

/** May the ad show there now? */
export async function mayShow(env: AdCountEnv, { creative, surface, platform }: AdCountMessage, requestUrl: string, waitUntil: ((p: Promise<unknown>) => void) | null): Promise<boolean> {
	if (!AD_PLATFORMS_OPEN.includes(platform)) return false;
	const key = edgeCacheUrl(requestUrl, 'ads/countable');
	let ads = await readEdgeCache<Countable[]>(key);
	if (!ads) {
		ads = await countableAds(env.SEARCH_DB);
		writeEdgeCache(key, ads, ADS_CACHE_SECONDS, waitUntil);
	}
	return ads.some((ad) => ad.id === creative && ad.surfaces.includes(surface));
}

/** The index is what Analytics Engine samples by: a busy ad never thins out a quiet one. */
export function countAd(env: AdCountEnv, { creative, surface, platform, language, event }: AdCountMessage): void {
	env.AD_EVENTS?.writeDataPoint({ indexes: [creative], blobs: [creative, surface, platform, language, event], doubles: [1] });
}
