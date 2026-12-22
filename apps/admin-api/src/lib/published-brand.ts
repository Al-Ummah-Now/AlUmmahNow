/**
 * The brand settings pages show, published to the brand's APP_CONFIG for the Next.js sites (tenancy saved.ts
 * publishSavedSettings): after each save, and every 5 minutes, which also repairs a copy a save could not write.
 */
import { publishSavedSettings, readSavedTenantSettings, type SavedTenantSettings } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import { logger } from './logger';
import { tenantSearchDb } from './tenant';

/** `saved`: what a save just read back; without it the settings are read now. Never throws: a failure is logged, and the next run tries again. */
export async function publishBrandSettings(env: unknown, saved?: SavedTenantSettings): Promise<void> {
  const kv = (env as { APP_CONFIG?: Parameters<typeof publishSavedSettings>[0] }).APP_CONFIG;
  if (!kv) return;
  const tenant = tenantIdOf(env);
  try {
    await publishSavedSettings(kv, saved ?? (await readSavedTenantSettings(tenantSearchDb(env), tenant)));
  } catch (error) {
    logger.error('[BrandSettings] Settings not published for the sites; the next run tries again', { tenant, error: error instanceof Error ? error.message : String(error) });
  }
}
