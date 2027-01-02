/**
 * One message that an ad was shown or its link opened (wiki AUN-ADS §8; docs/features/ads.md §Counting). Its five values
 * become one Workers Analytics Engine point and nothing else is kept: no account, cookie, address or user agent.
 */
import { ADS_CACHE_SECONDS, AD_PLATFORMS_OPEN, isAutomatedAgent, isCrawlerUserAgent, type AdCountMessage, type AdLanguage, type AdPlatform, type AdSurface } from '@al-ummah/shared-types';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../edge-cache';

export interface AdCountEnv {
	SEARCH_DB: D1Database;
	/** Unset locally: messages are checked and dropped */
	AD_EVENTS?: { writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
}

/** Where a creative may show */
interface Countable {
	id: string;
	language: AdLanguage;
	surfaces: AdSurface[];
	platforms: AdPlatform[];
}

/** A list is kept for a while and a page is open for a while: an ad that starts or ends around now still counts */
const SLACK_MS = 5 * 60_000;

/** The creatives that may show now, through idx_ad_campaigns_live: a message about any other is dropped. */
export async function countableCreatives(db: D1Database, now = Date.now()): Promise<Countable[]> {
	const [{ results: rows = [] }, { results: on = [] }] = await Promise.all([
		db
			.prepare(
				`SELECT a.id, a.language, r.surfaces, r.platforms, r.languages
				 FROM ad_campaigns c
				 JOIN ad_campaign_revisions r ON r.campaign_id = c.id AND r.revision = c.approved_revision
				 JOIN ad_creatives a ON a.campaign_id = r.campaign_id AND a.revision = r.revision
				 JOIN ad_sponsors s ON s.id = r.sponsor_id AND s.refused_at IS NULL AND s.deleted_at IS NULL
				 WHERE c.status = 'approved' AND c.deleted_at IS NULL AND c.ends_at > ? AND c.starts_at <= ?`,
			)
			.bind(new Date(now - SLACK_MS).toISOString(), new Date(now + SLACK_MS).toISOString())
			.all<{ id: string; language: AdLanguage; surfaces: string; platforms: string; languages: string }>(),
		db.prepare('SELECT platform FROM ad_platforms WHERE enabled = 1').all<{ platform: AdPlatform }>(),
	]);
	const open = on.map((p) => p.platform).filter((p) => AD_PLATFORMS_OPEN.includes(p));
	return rows
		.filter((r) => (JSON.parse(r.languages) as string[]).includes(r.language))
		.map((r) => ({ id: r.id, language: r.language, surfaces: JSON.parse(r.surfaces), platforms: (JSON.parse(r.platforms) as AdPlatform[]).filter((p) => open.includes(p)) }));
}

/** A search engine or a link preview draws the page as a person's browser does */
export const isPersonsBrowser = (userAgent: string | undefined): boolean => !!userAgent && !isAutomatedAgent(userAgent) && !isCrawlerUserAgent(userAgent);

/** May the ad show there now? */
export async function mayShow(env: AdCountEnv, { creative, surface, platform, language }: AdCountMessage, requestUrl: string, waitUntil: ((p: Promise<unknown>) => void) | null): Promise<boolean> {
	const key = edgeCacheUrl(requestUrl, 'ads/countable');
	let creatives = await readEdgeCache<Countable[]>(key);
	if (!creatives) {
		creatives = await countableCreatives(env.SEARCH_DB);
		writeEdgeCache(key, creatives, ADS_CACHE_SECONDS, waitUntil);
	}
	const ad = creatives.find((a) => a.id === creative);
	return !!ad && ad.language === language && ad.surfaces.includes(surface) && ad.platforms.includes(platform);
}

/** The index is what Analytics Engine samples by: a busy ad never thins out a quiet one. */
export function countAd(env: AdCountEnv, { creative, surface, platform, language, event }: AdCountMessage): void {
	env.AD_EVENTS?.writeDataPoint({ indexes: [creative], blobs: [creative, surface, platform, language, event], doubles: [1] });
}
