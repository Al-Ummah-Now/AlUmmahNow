/**
 * The environments `aun` can sign in to. Each has one Auth server and two resources (RFC 8707): the
 * videos API, which `aun` itself calls, and the agent connector (MCP), which `aun mcp` bridges to.
 */
import { DEFAULT_TENANT_ID, getTenant, type TenantId } from '@al-ummah/tenancy';

export type EnvName = 'production' | 'stage' | 'qa';

export interface EnvConfig {
	name: EnvName;
	issuer: string;
	/** The videos API: its origin is also its resource (token audience) */
	api: string;
	/** The agent connector's resource, with its path */
	mcp: string;
}

/** A brand's environment, from its hosts in the tenant registry. Null when the brand has no such app there. */
export function envOf(name: EnvName, tenantId: TenantId = DEFAULT_TENANT_ID): EnvConfig | null {
	const { auth, api, mcp } = getTenant(tenantId).brand.domains[name];
	return auth && api && mcp ? { name, issuer: `https://${auth}`, api: `https://${api}`, mcp: `https://${mcp}/mcp` } : null;
}

/** The same, where the profile was made for it. */
export function knownEnv(name: EnvName, tenantId?: TenantId): EnvConfig {
	const env = envOf(name, tenantId);
	if (!env) throw new Error(`${tenantId ?? DEFAULT_TENANT_ID} has no ${name} environment`);
	return env;
}

/** The public PKCE client registered at Auth for `aun` (AlUmmahNowAuth migration 0058), the same id everywhere. */
export const CLI_CLIENT_ID = 'aun-cli';

/** `prod` is accepted for `production`. */
export function envNamed(value: string | undefined): EnvName | null {
	const v = (value ?? '').trim().toLowerCase();
	if (v === 'prod' || v === 'production') return 'production';
	if (v === 'stage' || v === 'qa') return v;
	return null;
}

/** Which of the two resources a stored sign-in is for. */
export type ResourceKind = 'api' | 'mcp';

export function resourceOf(env: EnvConfig, kind: ResourceKind): string {
	return kind === 'api' ? env.api : env.mcp;
}
