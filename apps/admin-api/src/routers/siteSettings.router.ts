import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { SiteThemeGet, SiteThemeHistory, SiteThemePut } from '../endpoints/siteSettings/SiteTheme';
import { GuidelinesSectionsGet, GuidelinesSectionsPut } from '../endpoints/siteSettings/GuidelinesSections';
import { MobileAppsGet, MobileAppsHistory, MobileAppsPut } from '../endpoints/mobileApps/MobileApps';
import playIntegrityKeyRouter from './playIntegrityKey.router';

const app = new Hono();
// The Play Integrity key (write-only, sealed; plain Hono routes like the DeepL key's)
app.route('/mobile-apps/play-integrity-key', playIntegrityKeyRouter as never);
const siteSettingsRouter = fromHono(app, { base: '' });

siteSettingsRouter.get('/theme', SiteThemeGet);
siteSettingsRouter.put('/theme', SiteThemePut);
siteSettingsRouter.get('/theme/history', SiteThemeHistory);
siteSettingsRouter.get('/community-guidelines', GuidelinesSectionsGet);
siteSettingsRouter.put('/community-guidelines', GuidelinesSectionsPut);
siteSettingsRouter.get('/mobile-apps', MobileAppsGet);
siteSettingsRouter.put('/mobile-apps', MobileAppsPut);
siteSettingsRouter.get('/mobile-apps/history', MobileAppsHistory);

export default siteSettingsRouter;
