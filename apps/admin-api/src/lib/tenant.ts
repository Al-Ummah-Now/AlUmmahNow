/** The brand an admin request is for, and its own database (wiki AUN-TENANTS §2, §3.2). */
import { getTenant, type Tenant, type TenantEnvironment, type TenantSettingsDb } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';

/** The brand of the env the request was given: withTenancy chose it by host, and refused an unknown one. */
export const requestTenant = (env: unknown): Tenant => getTenant(tenantIdOf(env));

/** Which of the registry's domains this deployment answers on. Local stacks read production's. */
export const tenantEnvironment = (environment: string | undefined): TenantEnvironment => (environment === 'stage' || environment === 'qa' ? environment : 'production');

/** The SEARCH_DB of the env's brand: the view already names the brand's own. Missing: throws, naming it. */
export function tenantSearchDb(env: unknown): TenantSettingsDb {
  const db = (env as { SEARCH_DB?: TenantSettingsDb } | null | undefined)?.SEARCH_DB;
  if (!db) throw new Error(`Tenant "${tenantIdOf(env)}" has no SEARCH_DB binding`);
  return db;
}
