/**
 * GET /api/ads?surface&platform&lang  the ads showing now (docs/features/ads.md)
 *
 * Anonymous (middleware/auth.ts): no account, cookie or channel is read, and the answer depends on the three values only.
 * Off or nothing live is an empty list, never an error. The copy at the edge is read only while
 * the switch is on, so turning it off never waits for that copy to expire.
 */
import { z } from 'zod';
import { ADS_CACHE_SECONDS, ADS_VERSION, AD_LANGUAGES, AD_PLATFORMS, AD_SPONSOR_KIND, AD_SURFACES, NO_ADS, featureGate, type AdItem, type AdsResponse } from '@al-ummah/shared-types';
import { PublicRoute, type AppContext } from '../../base';
import { liveAds } from '../../lib/ads/live';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../../lib/edge-cache';
import { logger } from '../../lib/logger';
import { waitUntilOf } from '../../lib/search/ownership';

const Ad = z.object({
	id: z.string().describe('Hide, count and report use it'),
	sponsor: z.object({ name: z.string().describe('Who it is from, as the card says: the domain the link opens, or the name of an app'), kind: z.literal(AD_SPONSOR_KIND) }),
	paidBy: z.string().nullable().describe('Always null'),
	headline: z.string().describe('The name again'),
	body: z.string().nullable().describe('Always null'),
	image: z.object({ url: z.string(), alt: z.string() }).describe('16:9, on our own domain. For a video, its still'),
	video: z.string().optional().describe('An MP4 to play without sound while it is visible. Only with `platform=web`'),
	link: z.object({ url: z.string(), domain: z.string() }),
	weight: z.number().int().describe('3, 2 or 1. Only ads of the highest weight show, equal ones take turns, and a lower one only when no higher one can be shown'),
	startsAt: z.string(),
	endsAt: z.string().describe('The first moment it no longer shows. Far away for an ad without a last day'),
});

const answer = (ads: AdItem[]): AdsResponse => ({ success: true, version: ADS_VERSION, ads });

export class AdsGet extends PublicRoute {
	schema = {
		tags: ['Ads'],
		summary: 'The ads showing now (anonymous)',
		description:
			'🌐 Public. Send nothing about the person: the answer is the same for everyone. Ask only when `features.ads` is true and, on the video page, when the video has `adsAllowed`. The client picks one: the highest weight, at random among equals. An empty list means no ads: the switch is off, or nothing is live.',
		request: {
			query: z.object({
				surface: z.enum(AD_SURFACES),
				platform: z.enum(AD_PLATFORMS).describe('ios: iPhone and iPad. desktop: Windows and Linux'),
				lang: z.enum(AD_LANGUAGES).describe('The language of the interface. Ads are the same in each'),
			}),
		},
		responses: {
			'200': {
				description: 'At most 10 ads',
				content: { 'application/json': { schema: z.object({ success: z.literal(true), version: z.literal(ADS_VERSION), ads: z.array(Ad) }) } },
			},
			'400': { description: 'A missing or unknown value' },
		},
	};

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		const headers = { 'Cache-Control': `public, max-age=${ADS_CACHE_SECONDS}` };
		try {
			if (!(await featureGate(c.env as never, 'ads')).on) return c.json(NO_ADS, 200, headers);
			const key = edgeCacheUrl(c.req.url, `ads/${query.surface}/${query.platform}`);
			const kept = await readEdgeCache<AdsResponse>(key);
			if (kept) return c.json(kept, 200, headers);
			const body = answer(await liveAds(c.env as never, query));
			writeEdgeCache(key, body, ADS_CACHE_SECONDS, waitUntilOf(c));
			return c.json(body, 200, headers);
		} catch (error) {
			logger.error('[Ads] Live ads not read; answering none', { ...query, error: error instanceof Error ? error.message : String(error) });
			return c.json(NO_ADS, 200, { 'Cache-Control': 'no-store' });
		}
	}
}
