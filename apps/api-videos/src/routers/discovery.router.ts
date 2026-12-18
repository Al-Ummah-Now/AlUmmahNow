import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { SearchSuggestionsGet, TrendingGet, RecommendationsGet } from '../endpoints/discovery/discovery';
import { ShortsPublicFeed } from '../endpoints/video/publicPlay';
import { DiscoveryHome } from '../endpoints/discovery/home';
import { DiscoveryFeatured } from '../endpoints/discovery/featured';
import { SitemapPageGet, SitemapSummaryGet } from '../endpoints/sitemap/sitemap';

const app = new Hono();

/**
 * Discovery domain: typeahead suggestions, trending and recommendations.
 * Mounted at '/api' because the public paths are /api/search/suggestions,
 * /api/trending, /api/recommendations and /api/shorts (the www Shorts viewer).
 */
export const discoveryRouter = fromHono(app);

discoveryRouter.get('/search/suggestions', SearchSuggestionsGet);
discoveryRouter.get('/trending', TrendingGet);
// The home page's ranked rails in the admin's order (wiki E07 Discovery ranking)
discoveryRouter.get('/discovery/home', DiscoveryHome);
// The featured video on Home and Explore: admin pins, else the automatic pick (wiki AUN-FEED-RANKING §3)
discoveryRouter.get('/discovery/featured', DiscoveryFeatured);
discoveryRouter.get('/recommendations', RecommendationsGet);
discoveryRouter.get('/shorts', ShortsPublicFeed);
// The videos site's sitemaps (wiki AUN-SEO): public items only
discoveryRouter.get('/sitemap', SitemapSummaryGet);
discoveryRouter.get('/sitemap/:kind', SitemapPageGet);

export default discoveryRouter;
