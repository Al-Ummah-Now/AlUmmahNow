/**
 * Studio's agent marker (wiki AUN-AGENTS-LOCAL §4.3, AGT-D17). An assistant on the person's
 * computer drives Studio, and Studio makes every server call with its own sign-in, adding
 * `X-AUN-Agent: <approved agent name>` to the calls an agent session asked for.
 *
 * The marker is read only when the verified token was issued to Studio's desktop PKCE client
 * (Windows, Linux and the Mac share it: AlUmmahNowAuth migrations 0013 / migrations-qa 0013,
 * AlUmmahNowApple AUN_STUDIO_CLIENT_ID_MAC). Any other token's marker is ignored, so a web or
 * third-party token can't claim it, and an unsigned request never gets here.
 *
 * What it proves: nothing about the agent. Studio is a public client on the person's computer,
 * so the marker is reported, not provable; a marked call still passes the agent gate and limits.
 */
import type { Context } from 'hono';
import type { AgentCaller } from './gate';
import type { AgentClaims } from './token';
import { AGENT_HEADER, FIRST_PARTY_CLIENT_IDS, authEnvironmentOf, sanitizeAgentName } from '@al-ummah/shared-types';
import { authHostsOf, brandOfEnv, type Brand } from '@al-ummah/tenancy';

/** Studio's desktop client ids of the issuer's environment (none for an unknown issuer). */
export function studioAgentClientIds(issuer: string | undefined | null, brand: Brand): string[] {
	const env = authEnvironmentOf(issuer, authHostsOf(brand));
	return env ? [FIRST_PARTY_CLIENT_IDS[env].studioDesktop] : [];
}

export interface StudioAgentMarker {
	/** The verified Studio client the token was issued to */
	clientId: string;
	/** The sanitised marker */
	agentName: string;
}

/**
 * The marker of a request, when it is honoured: a verified Studio desktop token and a non-empty
 * `X-AUN-Agent` after sanitising. Null otherwise (the request is the person's own).
 */
export function studioAgentMarker(c: Context, verifiedClientId: string | undefined, issuer: string | undefined | null): StudioAgentMarker | null {
	if (!verifiedClientId || !studioAgentClientIds(issuer, brandOfEnv(c.env)).includes(verifiedClientId)) return null;
	const agentName = sanitizeAgentName(c.req.header(AGENT_HEADER));
	return agentName ? { clientId: verifiedClientId, agentName } : null;
}

/** What agentCallerOf reads of a verified token (middleware/auth.ts AuthPayload). */
export interface VerifiedTokenFacts {
	sub: string;
	roles?: string[];
	/** The token's issuer (picks the environment's Studio client) */
	iss?: string;
	/** An agent token's claims (aud = this API's resource) */
	agent?: AgentClaims;
	/** A first-party token's client (its verified `aud`) */
	clientId?: string;
}

/**
 * The agent behind a verified token, when there is one: an agent token (AUN-AGENTS §4.2), or
 * Studio's own sign-in carrying the X-AUN-Agent marker. Any other token's marker is ignored.
 */
export function agentCallerOf(c: Context, payload: VerifiedTokenFacts): AgentCaller | null {
	if (payload.agent) {
		return {
			userId: payload.sub,
			roles: payload.roles ?? [],
			clientId: payload.agent.clientId,
			...(payload.agent.clientName ? { clientName: payload.agent.clientName } : {}),
			scopes: payload.agent.scopes,
			via: 'token',
		};
	}
	const marker = studioAgentMarker(c, payload.clientId, payload.iss);
	if (!marker) return null;
	return { userId: payload.sub, roles: payload.roles ?? [], clientId: marker.clientId, scopes: 'all', via: 'studio', agentName: marker.agentName };
}
