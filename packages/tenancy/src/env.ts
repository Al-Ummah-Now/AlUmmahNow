/** The brand of a Worker's `env`: the one its request, message or run belongs to. */
import { brandOf, brandOrigin } from './brand.ts';
import { DEFAULT_TENANT_ID } from './registry.ts';
import type { Brand, TenantApp, TenantEnvironment, TenantHosts, TenantId } from './types.ts';

/** Set on a tenant's view of `env` (worker/env.ts); Al Ummah Now's is the plain `env`, which has none. */
const TENANT = Symbol.for('aun.tenant');

/** Also given no env at all: a handler called by a test or a crash is Al Ummah Now's. */
export const tenantIdOfEnv = (env: unknown): TenantId => (env as { [TENANT]?: TenantId } | null | undefined)?.[TENANT] ?? DEFAULT_TENANT_ID;

const environmentOf = (env: object): string | undefined => (env as { ENVIRONMENT?: string }).ENVIRONMENT;

/** An unknown ID throws: it never reads as Al Ummah Now. */
export const brandOfEnv = (env: unknown): Brand => brandOf(tenantIdOfEnv(env));

/** Workers say `staging` where hosts say `stage`. Local and test runs read as production. */
export function tenantEnvironment(environment: string | undefined): TenantEnvironment {
  if (environment === 'qa') return 'qa';
  return environment === 'stage' || environment === 'staging' ? 'stage' : 'production';
}

export const brandHostsOfEnv = (env: object): TenantHosts => brandOfEnv(env).domains[tenantEnvironment(environmentOf(env))];

/** `https://…` of one of the brand's apps in this environment, or null when it doesn't have the app. */
export const brandOriginOfEnv = (env: object, app: TenantApp): string | null =>
  brandOrigin(brandOfEnv(env), app, tenantEnvironment(environmentOf(env)));
