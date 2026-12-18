/**
 * Public, cached, read-only app downloads endpoint (owner decisions 2026-12-02).
 * Mounted at GET /api/app-config/downloads (and GET /api/v1/app-config/downloads).
 * The route gate comes from FEATURE_ROUTES (`GET /api/app-config/downloads` -> `appDownloads`).
 * When the catalogue has no visible installers, answers 404 feature_off (no hollow pages).
 */
import { PublicDownloadsResponseSchema } from '@al-ummah/shared-types';
import { PublicRoute, type AppContext } from '../../base';
import { readReleases } from '../../lib/app-updates/releases';
import { buildPublicDownloads, readDownloadsVisibility } from '../../lib/app-updates/downloads';
import { featureOff } from '../../lib/features/off';

export class AppDownloadsGet extends PublicRoute {
	schema = {
		tags: ['App Config'],
		summary: 'List publicly visible published app installers and packages',
		responses: {
			'200': {
				description: 'Published, non-quarantined, admin-enabled downloads for each app and platform',
				content: { 'application/json': { schema: PublicDownloadsResponseSchema } },
			},
			'404': { description: 'Feature disabled or no visible installers (feature_off)' },
		},
	};

	async handle(c: AppContext) {
		const kv = c.env.APP_CONFIG;
		const [releases, visibility] = await Promise.all([
			readReleases(kv),
			readDownloadsVisibility(kv),
		]);
		const payload = buildPublicDownloads(releases, visibility);
		if (payload.files.length === 0) {
			return featureOff(c, 'appDownloads');
		}
		c.header('Cache-Control', 'public, max-age=300');
		return c.json(payload);
	}
}
