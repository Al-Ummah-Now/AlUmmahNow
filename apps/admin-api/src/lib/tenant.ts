/** The brand an admin request is for, and each brand's own database (wiki AUN-TENANTS §2, §3.2). */
import { tenantForHost, type Tenant, type TenantEnvironment, type TenantSettingsDb } from '@al-ummah/tenancy';

/** The brand whose admin API this host is, or null: an unknown host is never Al Ummah Now's. */
export const requestTenant = (request: Request): Tenant | null => tenantForHost(new URL(request.url).host);

/** Which of the registry's domains this deployment answers on. Local stacks read production's. */
export const tenantEnvironment = (environment: string | undefined): TenantEnvironment => (environment === 'stage' || environment === 'qa' ? environment : 'production');

/** A brand's SEARCH_DB. A missing binding throws with its name; another brand's is never read instead. */
export function tenantSearchDb(env: unknown, tenant: Tenant): TenantSettingsDb {
  const name = tenant.bindingSuffix ? `SEARCH_DB__${tenant.bindingSuffix}` : 'SEARCH_DB';
  const db = (env as Record<string, unknown>)[name] as TenantSettingsDb | undefined;
  if (!db) throw new Error(`Tenant "${tenant.id}" has no ${name} binding`);
  return db;
}
