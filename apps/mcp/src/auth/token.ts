/**
 * The caller's access token (wiki AUN-AGENTS §4.1): an Auth JWT whose `aud` is exactly this
 * server's resource (`https://mcp[.qa|.stage].alummahnow.net/mcp`, RFC 8707), signed by the
 * environment's issuer, not expired, naming the app it was granted to (`client_id`), and not
 * revoked. Anything else is 401 with the PRM challenge, so the client starts (or restarts) OAuth.
 */
import { clearClientCache, createClient } from '@al-ummah-now/openauth/client';
import { createSubjects } from '@al-ummah-now/openauth/subject';
import { AGENT_SCOPE_ROUTES, isTokenOfTenant, perTenant, withCrossRequestRetry } from '@al-ummah/shared-types';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import { z } from 'zod';
import type { Env } from '../env';
import { logger } from '../logger';
import { isTokenRevoked } from './revocation';

export const subjects = createSubjects({
	user: z.object({
		id: z.string(),
		email: z.string().optional(),
		roles: z.array(z.string()).optional(),
	}),
});

/** Every resource scope an agent token can carry (§4.3), in the order of the route map. */
export const RESOURCE_SCOPES: readonly string[] = Object.freeze(Object.keys(AGENT_SCOPE_ROUTES));

export interface Principal {
	userId: string;
	email?: string;
	/** The app the person granted access to (Claude, ChatGPT, a CIMD client, the aun CLI) */
	clientId: string;
	/** Granted resource scopes (identity scopes dropped) */
	scopes: ReadonlySet<string>;
	sid?: string;
	jti?: string;
	exp: number;
	/** `locale` claim when the token carries one */
	locale?: 'en' | 'ar';
	/** The raw token, only for the token exchange (never logged, never stored) */
	token: string;
}

export type TokenCheck = { ok: true; principal: Principal } | { ok: false; reason: 'missing' | 'invalid' | 'audience' | 'expired' | 'revoked' | 'no_client' };

type Verifier = (token: string) => Promise<{ ok: true; userId: string; email?: string } | { ok: false }>;

const cached = perTenant<{ issuer: string; verify: Verifier } | null>(() => null);

/** openauth verification for this issuer (keys cached per isolate by openauth). */
function verifierFor(issuer: string): Verifier {
	if (cached.value?.issuer === issuer) return cached.value.verify;
	const client = withCrossRequestRetry(createClient({ clientID: 'aun-mcp', issuer }), clearClientCache);
	const verify: Verifier = async (token) => {
		const result = await client.verify(subjects, token);
		if ('subject' in result && result.subject && result.subject.type === 'user') {
			const props = result.subject.properties as { id: string; email?: string };
			return { ok: true, userId: props.id, ...(props.email ? { email: props.email } : {}) };
		}
		return { ok: false };
	};
	cached.value = { issuer, verify };
	return verify;
}

/** Tests only: replace signature verification. */
export function __setVerifierForTests(issuer: string, verify: Verifier | null): void {
	cached.value = verify ? { issuer, verify } : null;
}

/**
 * Who a token of this issuer names (signature and issuer checked), or null. For the /connect
 * check's own token, whose audience the caller checks.
 */
export async function verifiedUserId(env: Pick<Env, 'OPENAUTH_ISSUER'>, token: string): Promise<string | null> {
	try {
		const verified = await verifierFor(env.OPENAUTH_ISSUER)(token);
		return verified.ok && isTokenOfTenant(token, tenantIdOf(env)) ? verified.userId : null;
	} catch (error) {
		logger.warn('[MCP] Token verification failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Claims of a token whose signature was verified. */
export function decodeClaims(token: string): Record<string, unknown> {
	try {
		const segment = token.split('.')[1] ?? '';
		const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
		const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
		return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)))) as Record<string, unknown>;
	} catch {
		return {};
	}
}

const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;

export function bearerOf(request: Request): string | null {
	const header = request.headers.get('Authorization') ?? '';
	const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(header.trim());
	return match ? match[1] : null;
}

export async function checkToken(request: Request, env: Env, now = Date.now()): Promise<TokenCheck> {
	const token = bearerOf(request);
	if (!token) return { ok: false, reason: 'missing' };
	let verified: Awaited<ReturnType<Verifier>>;
	try {
		verified = await verifierFor(env.OPENAUTH_ISSUER)(token);
	} catch (error) {
		logger.warn('[MCP] Token verification failed', { error: error instanceof Error ? error.message : String(error) });
		return { ok: false, reason: 'invalid' };
	}
	if (!verified.ok) return { ok: false, reason: 'invalid' };

	const claims = decodeClaims(token);
	const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	// Exactly this resource: a token for the videos API or a first-party app is not ours
	if (auds.length !== 1 || auds[0] !== env.MCP_RESOURCE) return { ok: false, reason: 'audience' };
	// Only this brand's tokens (wiki AUN-TENANTS 3.4)
	if (!isTokenOfTenant(claims, tenantIdOf(env))) return { ok: false, reason: 'invalid' };
	const exp = typeof claims.exp === 'number' ? claims.exp : 0;
	if (exp * 1000 <= now) return { ok: false, reason: 'expired' };
	const clientId = typeof claims.client_id === 'string' && claims.client_id ? claims.client_id.slice(0, 512) : '';
	if (!clientId) return { ok: false, reason: 'no_client' };

	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
	const sid = typeof claims.sid === 'string' && claims.sid ? claims.sid : undefined;
	if (await isTokenRevoked(env.TOKEN_REVOCATIONS, { userId: verified.userId, sid, clientId, authTime: num(claims.auth_time), iat: num(claims.iat), token }, now)) {
		return { ok: false, reason: 'revoked' };
	}

	const granted = typeof claims.scope === 'string' ? claims.scope.split(' ').filter((s) => SCOPE_TOKEN.test(s)) : [];
	const scopes = new Set(granted.filter((s) => RESOURCE_SCOPES.includes(s)));
	const locale = claims.locale === 'ar' || claims.locale === 'en' ? claims.locale : undefined;
	return {
		ok: true,
		principal: {
			userId: verified.userId,
			...(verified.email ? { email: verified.email } : {}),
			clientId,
			scopes,
			...(sid ? { sid } : {}),
			...(typeof claims.jti === 'string' ? { jti: claims.jti } : {}),
			exp,
			...(locale ? { locale } : {}),
			token,
		},
	};
}
