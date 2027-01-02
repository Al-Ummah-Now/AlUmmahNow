/** Direct ads (docs/features/ads.md). Base: /api/ads. Anonymous: these routes never read auth state (middleware/auth.ts). */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { AdsCount } from '../endpoints/ads/adsCount';
import { AdsGet } from '../endpoints/ads/adsGet';

export const adsRouter = fromHono(new Hono());
adsRouter.get('/', AdsGet);
adsRouter.post('/count', AdsCount);

export default adsRouter;
