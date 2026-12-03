/**
 * The agent kill switch (wiki AUN-AGENTS AGT-D3), shared by the videos admin API (writes), the
 * videos API and the MCP gateway (read). Auth reads the same keys (AlUmmahNowAuth
 * apps/auth/src/agents/denylist.ts). They live in the TOKEN_REVOCATIONS KV namespace:
 *
 *   deny:client:<client_id>   one client (a metadata document URL or a registered id)
 *   deny:domain:<host>        a domain and all its subdomains
 *
 * Readers fail closed: a list that can't be read refuses the agent (a kill switch that can be
 * skipped is no switch).
 */

export interface AgentDenyEntry {
	/** Who blocked it (admin user id) and when (ISO). */
	by: string;
	at: string;
	reason?: string | null;
}

export interface DenylistReader {
	get(key: string, options: { type: 'json'; cacheTtl?: number }): Promise<unknown>;
}

export const DENY_CLIENT_PREFIX = 'deny:client:';
export const DENY_DOMAIN_PREFIX = 'deny:domain:';

export const denyClientKey = (clientId: string): string => `${DENY_CLIENT_PREFIX}${clientId}`;
export const denyDomainKey = (host: string): string => `${DENY_DOMAIN_PREFIX}${host.toLowerCase().replace(/\.$/, '')}`;

/** A client id that is a metadata document URL (CIMD): https with a path. */
export function isMetadataClientId(clientId: string | null | undefined): clientId is string {
	if (!clientId || clientId.length > 2048 || !clientId.startsWith('https://')) return false;
	try {
		const url = new URL(clientId);
		return url.protocol === 'https:' && !!url.pathname && url.pathname !== '/' && !url.hash && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** The host and each parent domain with at least two labels: a.b.example.com → [a.b.example.com, b.example.com, example.com]. */
export function domainsOf(host: string): string[] {
	const labels = host.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
	const out: string[] = [];
	for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join('.'));
	return out;
}

/** The KV keys that block a client: its own, and its metadata URL's domains. */
export function denyKeysFor(clientId: string): string[] {
	const keys = [denyClientKey(clientId)];
	if (isMetadataClientId(clientId)) keys.push(...domainsOf(new URL(clientId).hostname).map(denyDomainKey));
	return keys;
}

/**
 * Whether the client (or its domain) is blocked. Throws when the list can't be read or isn't
 * bound, so callers fail closed.
 */
export async function isAgentClientDenied(kv: DenylistReader | undefined, clientId: string): Promise<boolean> {
	if (!kv) throw new Error('TOKEN_REVOCATIONS is not bound');
	const hits = await Promise.all(denyKeysFor(clientId).map((key) => kv.get(key, { type: 'json', cacheTtl: 30 })));
	return hits.some((hit) => hit !== null && hit !== undefined);
}

/** A valid block target: a client id, or a bare domain name (no scheme, path or port). */
export function parseDenyTarget(kind: 'client' | 'domain', value: string): string | null {
	const v = value.trim();
	if (!v || v.length > 2048) return null;
	if (kind === 'client') return /[\s\u0000-\u001f]/.test(v) ? null : v;
	const host = v.toLowerCase().replace(/\.$/, '');
	return /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host) ? host : null;
}
