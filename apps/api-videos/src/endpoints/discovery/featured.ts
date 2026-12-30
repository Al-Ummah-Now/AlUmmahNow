/**
 * GET /api/discovery/featured — the featured video at the top of Home or Explore (wiki
 * AUN-FEED-RANKING §3, rollout phase 1): an admin's pin for this viewer, else the automatic pick,
 * else the newest ready landscape video (lib/ranking/featured.ts).
 *
 * Signed out, the answer is the same for every guest of a language within a 6-hour rotation, so a
 * browser may keep it 60 s (private: no shared cache holds the answer). Which video it is is kept at the edge
 * for as long, and checked on every request (lib/ranking/featured-kept.ts). Any request
 * that carries an Authorization header (valid, expired or invalid) is never stored: its answer may
 * depend on the viewer's subscriptions, and a token that failed must not leave a cached guest answer.
 */
import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import { FEATURED_SURFACES } from '@al-ummah/shared-types';
import { OptionalAuthRoute, type AppContext } from '../../base';
import { logger } from '../../lib/logger';
import { withChannelNames } from '../../lib/channelNames';
import { FeedVideoFields, feedItem } from '../../lib/ranking/sectionResponse';
import { waitUntilOf } from '../../lib/search/ownership';
import { resolveFeatured } from '../../lib/ranking/featured';
import { guestFeatured } from '../../lib/ranking/featured-kept';
import { readCopyOwnersAhead } from '../../middleware/bunny-signing';
import { readCreditsAhead } from '../../lib/credits';
import { requestNotInterested } from '../../lib/viewer-block-filter';

const FeaturedResponse = z.object({
	success: z.boolean(),
	data: z.object(FeedVideoFields).nullable().describe('The featured video, or null when no public video qualifies'),
	metadata: z.object({
		surface: z.enum(FEATURED_SURFACES),
		mode: z.enum(['automatic', 'manual']).describe("The surface's stored mode; a live pin shows whatever it is (owner, 2026-12-10)"),
		source: z.enum(['pin', 'automatic', 'newest']).describe('Where the video came from'),
		fallback: z.boolean().describe('The surface has live pins, but none applies to this viewer: the automatic pick is showing'),
	}),
});

/** Work that only fills what is kept for the next request: featuredCachePolicy starts them once the answer is ready. */
const LATER = 'featuredLater';
type Later = (() => Promise<unknown>)[];

// Install before auth and channel validation so even a rejected identity cannot be cached.
export const featuredCachePolicy: MiddlewareHandler = async (c, next) => {
	c.header('Vary', 'Authorization, channelId', { append: true });
	c.header('Cache-Control', 'private, no-store');
	const later: Later = [];
	c.set(LATER, later);
	await next();
	// Here the body is signed and complete. Started in the handler, these reads would share the Worker's few
	// connections with what the credits and the signing still wait for
	const waitUntil = later.length ? waitUntilOf(c as never) : null;
	for (const work of later) waitUntil?.(work().catch((error) => logger.warn('[Featured] Kept copies not filled', { error: error instanceof Error ? error.message : String(error) })));
};

export class DiscoveryFeatured extends OptionalAuthRoute {
	schema = {
		tags: ['Discovery'],
		summary: 'The featured video for Home or Explore',
		description:
			"The big video at the top of Home or Explore (wiki AUN-FEED-RANKING §3). An admin's pin for this viewer's audience and interface language wins (highest priority first; a pin shows whether or not the viewer already watched it); otherwise the automatic pick: a recent landscape video from the site ranking, rotated among the top 5 every 6 hours for guests, unwatched and with fresh uploads from subscriptions for signed-in viewers.",
		request: {
			headers: z.object({ channelId: z.string().nullable().optional().describe("The signed-in viewer's active channel, validated by channel membership") }),
			query: z.object({
				surface: z.enum(FEATURED_SURFACES).default('home').describe('home or explore'),
				language: z.enum(['ar', 'en']).default('en').describe("The viewer's interface language"),
			}),
		},
		responses: {
			'200': { description: 'The featured video', content: { 'application/json': { schema: FeaturedResponse } } },
		},
	};

	async handle(c: AppContext) {
		const data = await this.getValidatedData<typeof this.schema>();
		const { surface, language } = data.query;
		const userId = this.getUserId(c) ?? null;
		try {
			const later = waitUntilOf(c as never) ? (c.get(LATER as never) as Later | undefined) : undefined;
			const actingChannelId = userId ? c.get('channelId') : undefined;
			const hidden = await requestNotInterested(c);
			const options = later ? { afterAnswer: (work: () => Promise<unknown>) => void later.push(work) } : {};
			// Every guest of a language gets the same one. A failed token or a guest's own "Not interested" list stays out of what is kept for them
			const carriesAuth = userId !== null || c.req.raw.headers.has('Authorization');
			const result = carriesAuth || hidden.size
				? await resolveFeatured(c.env as never, surface, { userId, language, actingChannelId, hidden }, options)
				: await guestFeatured(c.env as never, surface, language, c.req.url, options);
			if (result.video) readCreditsAhead(c, result.video.id);
			const [[named]] = await Promise.all([
				result.video ? withChannelNames(c.env.channels, [result.video]) : [null],
				result.video ? readCopyOwnersAhead(c.env, result.video) : undefined,
			]);
			if (!carriesAuth) c.header('Cache-Control', 'private, max-age=60');
			return c.json({
				success: true,
				data: named ? feedItem(named as never) : null,
				metadata: { surface, mode: result.mode, source: result.source, fallback: result.fallback },
			});
		} catch (error) {
			logger.error('[Featured] Resolution failed', { surface, error: error instanceof Error ? error.message : String(error) });
			return c.json({ success: true, data: null, metadata: { surface, mode: 'automatic', source: 'newest', fallback: false } });
		}
	}
}
