/**
 * The ads showing now in one place, on one platform (docs/features/ads.md). Nothing about the person is an input, so one
 * answer is everyone's.
 */
import { ADS_MAX, ADS_VERSION, AD_PLATFORMS_OPEN, AD_SPONSOR_KIND, adLinkDomain, readAds, type AdItem, type AdPlatform, type AdSurface, type AdWeight } from '@al-ummah/shared-types';
import { imagesOrigin } from '../brand';
import { logger } from '../logger';

interface LiveRow {
	id: string;
	name: string;
	link_url: string;
	image_key: string;
	video_key: string | null;
	priority: AdWeight;
	starts_at: string;
	ends_at: string | null;
}

export interface AdPlace {
	surface: AdSurface;
	platform: AdPlatform;
}

/** The end of an ad without a last day: apps that are out read a date */
const NO_END = '2100-01-01T00:00:00.000Z';

const itemOf = (env: object, r: LiveRow, platform: AdPlatform): AdItem => ({
	id: r.id,
	sponsor: { name: r.name, kind: AD_SPONSOR_KIND },
	paidBy: null,
	headline: r.name,
	body: null,
	image: { url: `${imagesOrigin(env)}${r.image_key}`, alt: r.name },
	...(r.video_key && platform === 'web' ? { video: `${imagesOrigin(env)}${r.video_key}` } : {}),
	link: { url: r.link_url, domain: adLinkDomain(new URL(r.link_url)) },
	weight: r.priority,
	startsAt: r.starts_at,
	endsAt: r.ends_at ?? NO_END,
});

/** The highest priority first. With more than ADS_MAX live, each new copy has another choice of the equal ones. */
export async function liveAds(env: { SEARCH_DB: D1Database }, place: AdPlace, now = new Date()): Promise<AdItem[]> {
	if (!AD_PLATFORMS_OPEN.includes(place.platform)) return [];
	const at = now.toISOString();
	const { results = [] } = await env.SEARCH_DB.prepare(
		`SELECT id, name, link_url, image_key, video_key, priority, coalesce(starts_at, created_at) AS starts_at, ends_at
		 FROM ads
		 WHERE enabled = 1 AND ${place.surface === 'home' ? 'on_home' : 'on_watch'} = 1 AND (starts_at IS NULL OR starts_at <= ?1) AND (ends_at IS NULL OR ends_at > ?1)
		 ORDER BY priority DESC, random() LIMIT ?2`,
	)
		.bind(at, ADS_MAX)
		.all<LiveRow>();
	// What a client would leave out is not sent
	const ads = readAds({ success: true, version: ADS_VERSION, ads: results.map((r) => itemOf(env, r, place.platform)) });
	if (ads.length !== results.length) logger.error('[Ads] Stored ads are not valid and are left out', { stored: results.length, sent: ads.length });
	return ads;
}
