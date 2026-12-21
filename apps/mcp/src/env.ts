/**
 * The MCP server's bindings and settings (wrangler.jsonc, wrangler.qa.jsonc).
 */
import type { ErrorReporterEnv } from '@al-ummah/shared-types';
import { tenantMap } from '@al-ummah/shared-types';

/** A Secrets Store binding, or a plain Worker secret in local development. */
export type SecretBinding = string | { get(): Promise<string> };

export interface Env extends ErrorReporterEnv {
	ENVIRONMENT?: string;
	LOG_LEVEL?: string;
	/** This server's resource (RFC 8707/9728), with its path: https://mcp[.qa|.stage].alummahnow.net/mcp */
	MCP_RESOURCE: string;
	/** The authorization server: https://auth[.qa|.stage].alummahnow.net */
	OPENAUTH_ISSUER: string;
	/** The videos API resource the gateway exchanges tokens for, also its origin */
	VIDEOS_API_RESOURCE: string;
	/** The videos API through a service binding (no public hop); absent locally, then fetch */
	API_VIDEOS?: Fetcher;
	/** The gateway's confidential client at Auth (token exchange only) */
	AGENT_MCP_CLIENT_ID?: string;
	AGENT_MCP_CLIENT_SECRET?: SecretBinding;
	/** HMAC key for MRTR requestState (integrity of answers carried between rounds) */
	MCP_STATE_KEY?: SecretBinding;
	/** Signed-out sign-ins, sessions and apps (Auth writes; read only here) */
	TOKEN_REVOCATIONS?: KVNamespace;
	/** 2025-11-25 sessions opened with initialize (Mcp-Session-Id → owner), 1 h sliding */
	MCP_SESSIONS_KV?: KVNamespace;
	/** idempotency_key results (24 h) and confirm tokens (10 min) */
	IDEMPOTENCY_KV?: KVNamespace;
	/** Browser origins allowed to call /mcp besides none at all (comma-separated) */
	ALLOWED_ORIGINS?: string;
	/** Developer docs for agent access (PRM resource_documentation) */
	DOCS_URL?: string;
}

const secretCache = tenantMap<string, string>();

/**
 * What ensure-resources.ts (scripts/release) stores in a Secrets Store secret before its real value
 * is set: read as no secret.
 */
export const UNSET_SECRET = 'unset';

/** A secret's value (Secrets Store reads are cached per isolate); '' when not bound or still the placeholder. */
export async function readSecret(name: string, binding: SecretBinding | undefined): Promise<string> {
	if (!binding) return '';
	if (typeof binding === 'string') return binding === UNSET_SECRET ? '' : binding;
	const cached = secretCache.get(name);
	if (cached) return cached;
	const value = (await binding.get()).trim();
	if (!value || value === UNSET_SECRET) return '';
	secretCache.set(name, value);
	return value;
}

/** Tests only. */
export function __clearSecretCache(): void {
	secretCache.clear();
}

export const SERVER_NAME = 'al-ummah-now';
export const SERVER_VERSION = '0.1.0';
/** Sent to api-videos as X-AUN-Client (RequestOrigin, audit "via") */
export const CLIENT_HEADER_VALUE = `aun-mcp/${SERVER_VERSION}`;

/** Origin of a resource URL without its path: https://mcp.alummahnow.net/mcp → https://mcp.alummahnow.net */
export function originOf(url: string): string {
	return new URL(url).origin;
}

/** The PRM URL for this resource (RFC 9728 §3.1: inserted before the resource path). */
export function metadataUrl(env: Pick<Env, 'MCP_RESOURCE'>): string {
	const u = new URL(env.MCP_RESOURCE);
	return `${u.origin}/.well-known/oauth-protected-resource${u.pathname === '/' ? '' : u.pathname}`;
}
