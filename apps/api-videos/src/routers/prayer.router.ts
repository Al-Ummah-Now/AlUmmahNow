/**
 * Prayer router (wiki Epic 21 §3). Base: /api (served as /api/v1/prayer-times and /api/v1/hijri).
 * Anonymous: these routes never read auth state.
 */
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { HijriMonthGet, PrayerCitiesGet, PrayerCityGet, PrayerTimesGet } from '../endpoints/prayer/prayerTimes';
import { IslamicSeasonGet } from '../endpoints/prayer/season';

export const prayerRouter = fromHono(new Hono());
prayerRouter.get('/prayer-times', PrayerTimesGet);
prayerRouter.get('/prayer-cities', PrayerCitiesGet);
prayerRouter.get('/prayer-cities/lookup', PrayerCityGet);
prayerRouter.get('/hijri', HijriMonthGet);
prayerRouter.get('/islamic/season', IslamicSeasonGet);

export default prayerRouter;
