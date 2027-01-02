/**
 * POST /api/ads/count  an ad was shown, or its link opened (wiki AUN-ADS §8; docs/features/ads.md §Counting)
 *
 * Anonymous (middleware/auth.ts). Always 204, whether it counted or not: nobody waits for the answer, and it tells nobody
 * which ads exist. The address is used for the limit at that moment and the user agent to leave robots out; neither is kept.
 */
import { z } from 'zod';
import { AD_COUNT_EVENTS, AD_COUNT_MAX_BYTES, AD_LANGUAGES, AD_PLATFORMS, AD_SURFACES, featureGate, readAdCount, type AdPlatform } from '@al-ummah/shared-types';
import { PublicRoute, type AppContext } from '../../base';
import { countAd, isPersonsBrowser, mayShow } from '../../lib/ads/count';
import { isAllowedOrigin } from '../../lib/cors';
import { logger } from '../../lib/logger';
import { readBoundedText } from '../analytics/telemetryBatches';
import { waitUntilOf } from '../../lib/search/ownership';
import { allowAdCount, allowSameAdCount } from '../../middleware/bot-protection';

const Message = z.strictObject({
	creative: z.string().describe('The `id` of the ad'),
	surface: z.enum(AD_SURFACES),
	platform: z.enum(AD_PLATFORMS),
	language: z.enum(AD_LANGUAGES),
	event: z.enum(AD_COUNT_EVENTS).describe('shown: half the card visible for one second. opened: its link was pressed. Each once per page opening'),
});

/** A browser always says which site sends: only ours may, so another site can't make its visitors count. Our apps say none. */
function fromItsPlatform(c: AppContext, platform: AdPlatform): boolean {
	const origin = c.req.header('Origin');
	return platform === 'web' ? !!origin && isAllowedOrigin(origin, c.env as never) : origin === undefined;
}

export class AdsCount extends PublicRoute {
	schema = {
		tags: ['Ads'],
		summary: 'Count that an ad was shown or opened (anonymous)',
		description:
			'🌐 Public. Send these five values and nothing else: a message with any other field is dropped whole. Send no account, cookie or device value. JSON, also as `text/plain`. Send it once and never retry. A `User-Agent` is required. `web` is counted from our own sites only; an app sends no `Origin`. Messages from automated browsers, and about an ad that does not show there now, are dropped. So is the same ad from one network over 20 times a minute.',
		request: { body: { content: { 'application/json': { schema: Message } } } },
		responses: { '204': { description: 'Always, counted or not' } },
	};

	async handle(c: AppContext) {
		const done = () => c.body(null, 204, { 'Cache-Control': 'no-store' });
		if (!isPersonsBrowser(c.req.header('User-Agent'))) return done();
		try {
			// The switch before any limiter, the address's limit before the body is read, and never more of it than fits
			const env = c.env as never;
			if (!(await featureGate(env, 'ads')).on || !(await allowAdCount(c))) return done();
			const text = await readBoundedText(c.req.raw, AD_COUNT_MAX_BYTES);
			if (text === null) return done();
			let raw: unknown;
			try {
				raw = JSON.parse(text);
			} catch {
				return done();
			}
			const message = readAdCount(raw);
			if (!message || !fromItsPlatform(c, message.platform)) return done();
			// Only an ad that may show uses up its own limit
			if (!(await mayShow(env, message, c.req.url, waitUntilOf(c))) || !(await allowSameAdCount(c, message.creative, message.event))) return done();
			countAd(env, message);
		} catch (error) {
			logger.error('[Ads] A message was not counted', { error: error instanceof Error ? error.message : String(error) });
		}
		return done();
	}
}
