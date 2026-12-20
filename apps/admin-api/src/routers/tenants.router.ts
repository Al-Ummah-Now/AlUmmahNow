/**
 * GET /api/tenants: the brands this admin may open (wiki AUN-TENANTS §4: the brand switcher and the
 * Brands page). A platform admin gets every brand; anyone else gets the one whose admin is open. Each
 * brand's name and pictures are its saved settings over its registry entry; a brand whose database can't
 * be read is still listed, with its registry values and `settingsRead: false`.
 */
import { Hono, type Context } from 'hono';
import { isPlatformAdmin } from '@al-ummah/shared-types';
import { brandOrigin, effectiveTenantSettings, listTenants, readSavedTenantSettings, type SavedTenantSettings, type Tenant } from '@al-ummah/tenancy';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import { requestTenant, tenantEnvironment, tenantSearchDb } from '../lib/tenant';
import type { AdminBindings, AuthContext } from '../base/types';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };

const app = new Hono<Env>();

async function row(c: Context<Env>, tenant: Tenant, current: Tenant) {
  const env = tenantEnvironment(c.env.ENVIRONMENT);
  let saved: SavedTenantSettings = {};
  let settingsRead = true;
  try {
    saved = await readSavedTenantSettings(tenantSearchDb(c.env, tenant), tenant.id);
  } catch (error) {
    settingsRead = false;
    logger.error('[Tenants] Brand settings unreadable; registry values shown', { tenant: tenant.id, error: error instanceof Error ? error.message : String(error) });
  }
  const values = effectiveTenantSettings(tenant.id, env, saved);
  return {
    id: tenant.id,
    status: tenant.status,
    current: tenant.id === current.id,
    name: { en: values['identity.name.en'], ar: values['identity.name.ar'] },
    logo: values['identity.logo'],
    icon: values['identity.icon'],
    domain: tenant.brand.domains[env].web ?? null,
    /** Where switching goes; null while the brand has no admin address in this environment */
    adminUrl: brandOrigin(tenant.brand, 'admin', env),
    settingsRead,
  };
}

app.get('/', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const current = requestTenant(c.req.raw);
  if (!current) return apiError(c, 404, 'not_found', { error: 'No brand has this address' });
  const platformAdmin = isPlatformAdmin(c.get('auth')?.roles);
  const tenants = await Promise.all((platformAdmin ? listTenants() : [current]).map((tenant) => row(c, tenant, current)));
  return c.json({ success: true, result: { tenants, platformAdmin } });
});

export default app;
