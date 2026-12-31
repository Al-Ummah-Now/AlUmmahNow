/**
 * GET /api/discovery/home — the home page's rails in one call (wiki E07 "Discovery ranking").
 *
 * Served from Cache API (per-colo) and the shared precomputed snapshot in global_settings
 * (written by the hourly discovery.rank job and refreshed stale-while-revalidate), with
 * singleflight coalescing and D1 failure backoff so a busy D1 never turns into a per-request
 * retry storm (see lib/ranking/homeCache.ts).
 */
import { z } from 'zod';
import { PublicRoute, type AppContext } from '../../base';
import { Num, Str } from '../../lib/chanfana-params';
import { waitUntilOf } from '../../lib/search/ownership';
import { FeedVideoFields, RailInfoSchema } from '../../lib/ranking/sectionResponse';
import { viewerCategoriesOn } from '../../lib/viewer-categories';
import type { RailId } from '../../lib/ranking/job';
import type { RailPage } from '../../lib/ranking/serve';
import {
	DEFAULT_HOME_RAILS,
	HOME_RAIL_KEYS,
	MAX_CATEGORY_RAILS,
	MAX_HOME_LIMIT,
	MIN_HOME_ITEMS,
	dedupeHome,
	homeRailOrder,
	serveDiscoveryHome,
	type HomeRailKey,
} from '../../lib/ranking/homeCache';

export { DEFAULT_HOME_RAILS, HOME_RAIL_KEYS, MAX_CATEGORY_RAILS, MIN_HOME_ITEMS, dedupeHome, homeRailOrder, type HomeRailKey };

const CLIENT_MAX_AGE = 30;

export interface HomeRailOut {
	key: HomeRailKey;
	rail: RailId;
	category?: string;
	page: RailPage;
}

const HomeRailSchema = z.object({
	key: z.enum(HOME_RAIL_KEYS).describe('The home rail (admin order)'),
	rail: z.string().describe('The ranked list behind it, for "See all": /api/videos/sections/* or /api/trending'),
	category: z.string().optional(),
	categoryLabel: z.object({ en: z.string(), ar: z.string() }).optional().describe("A category rail's heading per language"),
	info: RailInfoSchema,
	data: z.array(z.object(FeedVideoFields)),
	cursor: z.string().optional(),
});

export class DiscoveryHome extends PublicRoute {
	schema = {
		tags: ['Video Sections'],
		summary: 'Home rails',
		description:
			'🔓 Public. The home page rails in the order set in the videos admin, each the first page of its ranked list (wiki E07 Discovery ranking). Rails never repeat a video or a heading, and thin rails are left out, as are the category rails while the admin hides categories from viewers. `info.label` is the heading to show (with no viewer signal Trending reads new_this_week, Popular reads featured).',
		request: {
			query: z.object({
				language: z.enum(['ar', 'en']).optional().describe("Viewer's language: its videos rank higher (others stay)"),
				limit: Num({ description: 'Videos per rail (4-24)', default: 12 }).optional(),
				lang: Str({ description: 'Alias of language' }).optional(),
			}),
		},
		responses: {
			'200': {
				description: 'Home rails',
				content: { 'application/json': { schema: z.object({ success: z.boolean(), data: z.object({ rails: z.array(HomeRailSchema) }) }) } },
			},
		},
	};

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		const language = query.language ?? (query.lang === 'ar' || query.lang === 'en' ? query.lang : undefined);
		const limit = Math.min(MAX_HOME_LIMIT, Math.max(MIN_HOME_ITEMS, Math.trunc(Number(query.limit)) || 12));
		const waitUntil = waitUntilOf(c as never);
		const { body, cacheControl } = await serveDiscoveryHome(c.env as never, {
			requestUrl: c.req.url,
			language,
			limit,
			waitUntil,
			categories: await viewerCategoriesOn(c.env),
		});
		// At most 30 s in browsers and apps, so a change of the categories switch shows within a minute
		c.header('Cache-Control', cacheControl.replace(/max-age=(\d+)/, (_, age) => `max-age=${Math.min(Number(age), CLIENT_MAX_AGE)}`));
		return c.json(body);
	}
}
