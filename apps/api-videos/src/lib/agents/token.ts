/**
 * Agent tokens (wiki AUN-AGENTS §4.2): an access token whose `aud` is this API's own resource
 * URL (RFC 8707). Auth issues them to the `aun` CLI and to assistants (directly, or through the
 * MCP gateway's token exchange, which adds `act`). Every other token keeps its client-id audience.
 */

/** Space-separated scopes of the token, as granted (openauth `scope` claim). */
export interface AgentClaims {
	/** The app the person granted access to (`client_id`; an exchanged token keeps the app's id) */
	clientId: string;
	/** Display name when the token carries one (`act.client_name`) */
	clientName?: string;
	scopes: string[];
	/** Who acts for the app: the MCP gateway's resource URL on an exchanged token */
	actor?: string;
}

export interface AgentResourceEnv {
	Issuer?: string;
	/** The videos API resource URL; overrides the one derived from Issuer (local stacks) */
	AGENT_RESOURCE?: string;
}

/**
 * This environment's videos API resource: from the issuer host (auth[.qa|.stage].alummahnow.net →
 * https://videos.api[.qa|.stage].alummahnow.net, as Auth derives it), else AGENT_RESOURCE.
 */
export function agentResourceFor(env: AgentResourceEnv | undefined): string | undefined {
	const override = env?.AGENT_RESOURCE?.trim();
	if (override) return override.replace(/\/+$/, '');
	let host: string;
	try {
		host = new URL(env?.Issuer ?? '').hostname;
	} catch {
		return undefined;
	}
	const match = /^auth\.((?:qa\.|stage\.)?)alummahnow\.net$/.exec(host);
	return match ? `https://videos.api.${match[1] ?? ''}alummahnow.net` : undefined;
}

const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;
const str = (v: unknown, max = 512) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

/** The agent claims of an already verified JWT; null when it names no client. */
export function agentClaimsOf(token: string): AgentClaims | null {
	let claims: Record<string, unknown>;
	try {
		const segment = token.split('.')[1] ?? '';
		const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
		// UTF-8: a client name may be Arabic
		claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)))) as Record<string, unknown>;
	} catch {
		return null;
	}
	const act = claims.act && typeof claims.act === 'object' ? (claims.act as Record<string, unknown>) : undefined;
	const clientId = str(claims.client_id) ?? str(act?.client_id);
	if (!clientId) return null;
	const scopes = typeof claims.scope === 'string' ? [...new Set(claims.scope.split(' ').filter((s) => SCOPE_TOKEN.test(s)))].slice(0, 50) : [];
	return {
		clientId,
		...(str(act?.client_name, 120) ? { clientName: str(act?.client_name, 120) } : {}),
		scopes,
		...(str(act?.sub) ? { actor: str(act?.sub) } : {}),
	};
}
