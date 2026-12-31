/**
 * May viewers see the video categories? (Features page switch `videoCategories`, on by default.)
 *
 * Off: the places that show categories to viewers leave them out (Home rows, Explore, suggestions, the
 * viewers' GET /api/categories). Nothing else asks: uploads, imports, Studio, the admin, AI suggestions,
 * ranking and the kids and age rules use the categories as before.
 */
import { featureGate, type SwitchesEnv } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from './logger';

/** The last answer this isolate read, for when the switches cannot be read. A new isolate that cannot read them shows the categories: only a display is at stake. */
const lastKnown = perTenant(() => true);

/** At most 30 s behind the switch (feature-switch-store.ts). Never throws: an unreadable switch keeps its last known value. */
export async function viewerCategoriesOn(env: unknown): Promise<boolean> {
	try {
		lastKnown.value = (await featureGate((env ?? {}) as SwitchesEnv, 'videoCategories')).on;
	} catch (error) {
		logger.warn('[Categories] Switch unreadable; last known value kept', { on: lastKnown.value, error: error instanceof Error ? error.message : String(error) });
	}
	return lastKnown.value;
}
