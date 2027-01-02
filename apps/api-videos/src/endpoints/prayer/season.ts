/**
 * The published Islamic season covering a date (wiki Epic 21 §4 21.2 and §5.3). Public and
 * cacheable; gated by `ramadanMode` (FEATURE_ROUTES). Outside a season it answers `season: null`
 * and the apps show nothing seasonal.
 *
 * GET /api/islamic/season?date=YYYY-MM-DD
 */
import { z } from 'zod';
import { PublicRoute, type AppContext } from '../../base';
import { activeSeason, validDate } from '../../lib/islamic-seasons';
import { apiError } from '../../lib/api-error';
import { getVideosByIds } from '../../lib/channelSectionPopulator';
import { logger } from '../../lib/logger';
import { feedItem } from '../../lib/ranking/sectionResponse';

/** Cards a Home row shows; the season's other items stay as ids */
const SEASON_VIDEOS = 24;

export class IslamicSeasonGet extends PublicRoute {
	schema = {
		tags: ['Prayer'],
		summary: 'The published Islamic season covering a date',
		description: 'Admin-curated (Ramadan, the first ten days of Dhul-Hijjah, others) with a bilingual source label and ordered item ids, and `videos`: its first videos as feed cards, only those anyone may watch. Dates are an admin override, never a claim of a moon sighting.',
		request: { query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("The viewer's local date") }) },
		responses: { '200': { description: '{ season } or { season: null }' }, '400': { description: 'Not a real date' } },
	};

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		if (!validDate(query.date)) return apiError(c, 400, 'invalid_request', { field: 'date' });
		const season = await activeSeason(c.env.SEARCH_DB as D1Database, query.date);
		c.header('Cache-Control', 'public, max-age=300');
		if (!season) return c.json({ success: true as const, data: { season: null } });
		const { id, kind, title, description, source, startsOn, endsOn, items, updatedAt } = season;
		const ids = season.items.filter((item) => item.type === 'video').slice(0, SEASON_VIDEOS).map((item) => item.id);
		const videos = await getVideosByIds(ids, c.env).catch((error: unknown) => {
			logger.warn('[Season] Videos not read', { error: error instanceof Error ? error.message : String(error) });
			return [];
		});
		return c.json({ success: true as const, data: { season: { id, kind, title, description, source, startsOn, endsOn, items, updatedAt, videos: videos.map((video) => feedItem(video as never)) } } });
	}
}
