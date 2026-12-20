/** The brand of a Worker's `env`: the one its request, message or run belongs to. */
import { brandOf, brandOrigin } from './brand.ts';
import { DEFAULT_TENANT_ID } from './registry.ts';
import type { Brand, TenantApp, TenantEnvironment, TenantHosts, TenantId } from './types.ts';

/** What the brand is read from. A tenant's view of `env` names it; Al Ummah Now's is the plain `env`, which doesn't. */
export interface BrandEnv {
  TENANT_ID?: string;
  ENVIRONMENT?: string;
}

export const tenantIdOfEnv = (env: object): TenantId => (env as BrandEnv).TENANT_ID || DEFAULT_TENANT_ID;

/** An unknown ID throws: it never reads as Al Ummah Now. */
export const brandOfEnv = (env: object): Brand => brandOf(tenantIdOfEnv(env));

/** Workers say `staging` where hosts say `stage`. Local and test runs read as production. */
export function tenantEnvironment(environment: string | undefined): TenantEnvironment {
  if (environment === 'qa') return 'qa';
  return environment === 'stage' || environment === 'staging' ? 'stage' : 'production';
}

export const brandHostsOfEnv = (env: object): TenantHosts => brandOfEnv(env).domains[tenantEnvironment((env as BrandEnv).ENVIRONMENT)];

/** `https://…` of one of the brand's apps in this environment, or null when it doesn't have the app. */
export const brandOriginOfEnv = (env: object, app: TenantApp): string | null =>
  brandOrigin(brandOfEnv(env), app, tenantEnvironment((env as BrandEnv).ENVIRONMENT));
