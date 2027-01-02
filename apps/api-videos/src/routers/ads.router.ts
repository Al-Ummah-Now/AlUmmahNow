/** Our own ads (wiki AUN-ADS). Base: /api/ads. Anonymous: these routes never read auth state (middleware/auth.ts). */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { AdsGet } from '../endpoints/ads/adsGet';

export const adsRouter = fromHono(new Hono());
adsRouter.get('/', AdsGet);

export default adsRouter;
