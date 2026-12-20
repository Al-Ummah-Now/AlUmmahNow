/**
 * OAuth discovery and challenges (wiki AUN-AGENTS §4.1 item 2):
 * - Protected Resource Metadata (RFC 9728) at /.well-known/oauth-protected-resource/mcp (and the
 *   root fallback): the resource, its authorization server, every resource scope (never
 *   offline_access, which stays in the AS metadata), header bearer tokens only;
 * - 401 `WWW-Authenticate: Bearer resource_metadata=..., scope="videos:read channels:read"` for a
 *   missing or bad token, so the client starts OAuth;
 * - 403 `error="insufficient_scope"` naming the granted plus the needed scopes (step-up), the same
 *   challenge also in a tool result's `_meta["mcp/www_authenticate"]` for hosts that read it there.
 */
import { brandName, brandOfEnv } from '@al-ummah/tenancy';
import { metadataUrl, type Env } from '../env';
import { RESOURCE_SCOPES } from './token';

/** What a new connection asks for first: read access; wider scopes come by step-up. */
export const INITIAL_SCOPES = ['videos:read', 'channels:read'] as const;

export function protectedResourceMetadata(env: Env): Record<string, unknown> {
	return {
		resource: env.MCP_RESOURCE,
		authorization_servers: [env.OPENAUTH_ISSUER],
		scopes_supported: [...RESOURCE_SCOPES],
		bearer_methods_supported: ['header'],
		resource_name: brandName(brandOfEnv(env), 'en'),
		...(env.DOCS_URL ? { resource_documentation: env.DOCS_URL } : {}),
	};
}

const quote = (v: string) => `"${v.replace(/["\\]/g, '')}"`;

export function unauthorizedChallenge(env: Env, error?: 'invalid_token'): string {
	const parts = [`resource_metadata=${quote(metadataUrl(env))}`, `scope=${quote(INITIAL_SCOPES.join(' '))}`];
	if (error) parts.unshift(`error=${quote(error)}`);
	return `Bearer ${parts.join(', ')}`;
}

/** Step-up: the scopes the token has plus the ones the call needs. */
export function insufficientScopeChallenge(env: Env, granted: Iterable<string>, needed: readonly string[]): string {
	const scopes = [...new Set([...granted, ...needed])].sort((a, b) => RESOURCE_SCOPES.indexOf(a) - RESOURCE_SCOPES.indexOf(b));
	return `Bearer error="insufficient_scope", scope=${quote(scopes.join(' '))}, resource_metadata=${quote(metadataUrl(env))}`;
}
