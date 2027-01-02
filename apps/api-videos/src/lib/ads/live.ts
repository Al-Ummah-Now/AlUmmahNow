/**
 * The ads showing now in one place, on one platform, in one language (wiki AUN-ADS §5; docs/features/ads.md). Nothing about
 * the person is an input, so one answer is everyone's. Only the approved version of a campaign is ever read.
 */
import { ADS_MAX, ADS_VERSION, AD_PLATFORMS_OPEN, adLinkDomain, readAds, type AdItem, type AdLanguage, type AdPlatform, type AdSponsorKind, type AdSurface, type AdWeight } from '@al-ummah/shared-types';
import { imagesOrigin } from '../brand';
import { logger } from '../logger';

interface LiveRow {
	id: string;
	sponsor_name: string;
	sponsor_kind: AdSponsorKind;
	paid_by: string | null;
	headline: string;
	body: string | null;
	alt: string;
	image_key: string;
	link_url: string;
	weight: AdWeight;
	starts_at: string;
	ends_at: string;
}

export interface AdPlace {
	surface: AdSurface;
	platform: AdPlatform;
	lang: AdLanguage;
}

const itemOf = (env: object, r: LiveRow): AdItem => ({
	id: r.id,
	sponsor: { name: r.sponsor_name, kind: r.sponsor_kind },
	paidBy: r.paid_by || null,
	headline: r.headline,
	body: r.body || null,
	image: { url: `${imagesOrigin(env)}${r.image_key}`, alt: r.alt },
	link: { url: r.link_url, domain: adLinkDomain(new URL(r.link_url)) },
	weight: r.weight,
	startsAt: r.starts_at,
	endsAt: r.ends_at,
});

/** Through idx_ad_campaigns_live: the campaigns that have not ended. With more than ADS_MAX live, each new copy has another choice of them, by weight. */
export async function liveAds(env: { SEARCH_DB: D1Database }, place: AdPlace, now = new Date()): Promise<AdItem[]> {
	if (!AD_PLATFORMS_OPEN.includes(place.platform)) return [];
	const lang = place.lang === 'ar' ? 'ar' : 'en';
	const at = now.toISOString();
	const { results = [] } = await env.SEARCH_DB.prepare(
		`SELECT a.id, r.sponsor_name_${lang} AS sponsor_name, r.sponsor_kind, r.paid_by_${lang} AS paid_by, a.headline, a.body, a.alt, r.image_key, r.link_url, r.weight, r.starts_at, r.ends_at
		 FROM ad_campaigns c
		 JOIN ad_campaign_revisions r ON r.campaign_id = c.id AND r.revision = c.approved_revision
		 JOIN ad_creatives a ON a.campaign_id = r.campaign_id AND a.revision = r.revision AND a.language = ?
		 JOIN ad_sponsors s ON s.id = r.sponsor_id AND s.refused_at IS NULL AND s.deleted_at IS NULL
		 WHERE c.status = 'approved' AND c.deleted_at IS NULL AND c.ends_at > ? AND c.starts_at <= ?
		   AND EXISTS (SELECT 1 FROM ad_platforms WHERE platform = ? AND enabled = 1)
		   AND EXISTS (SELECT 1 FROM json_each(r.platforms) WHERE value = ?)
		   AND EXISTS (SELECT 1 FROM json_each(r.surfaces) WHERE value = ?)
		   AND EXISTS (SELECT 1 FROM json_each(r.languages) WHERE value = ?)
		 -- The best of as many draws as its weight: weight 3 comes first three times as often as weight 1
		 ORDER BY max(random(), CASE WHEN r.weight >= 2 THEN random() ELSE -9223372036854775808 END, CASE WHEN r.weight >= 3 THEN random() ELSE -9223372036854775808 END) DESC LIMIT ?`,
	)
		.bind(lang, at, at, place.platform, place.platform, place.surface, lang, ADS_MAX)
		.all<LiveRow>();
	// What a client would leave out is not sent
	const ads = readAds({ success: true, version: ADS_VERSION, ads: results.map((r) => itemOf(env, r)) });
	if (ads.length !== results.length) logger.error('[Ads] Stored ads are not valid and are left out', { stored: results.length, sent: ads.length });
	return ads;
}
