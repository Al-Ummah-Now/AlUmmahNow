/**
 * Token exchange (RFC 8693, wiki AUN-AGENTS §4.2, AGT-D9): the person's MCP-audience token becomes
 * an access-only videos API token, `act` naming this gateway and `client_id` still the app they
 * granted. Auth checks the gateway's client secret, its policy (only mcp → videos API), the scope
 * (never wider) and the person's sign-in, app grant and the admin block list, and fails closed.
 *
 * The exchanged token is kept in this isolate's memory only (never KV), keyed by a hash of the
 * subject token, until a minute before it expires. api-videos checks revocation on every call,
 * so a cached token stops working as soon as the person disconnects the app.
 */
import { readSecret, type Env } from '../env';
import { logger } from '../logger';
import type { Principal } from './token';
import { tenantMap } from '@al-ummah/shared-types';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

/** Why there is no videos API token: `denied` → the person must sign in again (401); `unavailable` → retry (503). */
export class ExchangeError extends Error {
	readonly kind: 'denied' | 'unavailable';
	constructor(kind: 'denied' | 'unavailable', message: string) {
		super(message);
		this.name = 'ExchangeError';
		this.kind = kind;
	}
}

const MAX_CACHED = 1_000;
const EARLY_S = 60;
const cache = tenantMap<string, { token: string; until: number }>();

async function cacheKey(subjectToken: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subjectToken));
	return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

/** Basic client authentication (RFC 6749 §2.3.1: form-urlencoded id and secret). */
export function basicAuth(id: string, secret: string): string {
	const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');
	return `Basic ${btoa(`${enc(id)}:${enc(secret)}`)}`;
}

export interface ExchangeDeps {
	fetch?: (request: Request) => Promise<Response>;
	now?: () => number;
}

/** A videos API access token for this person and app. */
export async function videosApiToken(env: Env, principal: Principal, deps: ExchangeDeps = {}): Promise<string> {
	const now = deps.now?.() ?? Date.now();
	const key = await cacheKey(principal.token);
	const hit = cache.get(key);
	if (hit && hit.until > now) return hit.token;

	const clientId = env.AGENT_MCP_CLIENT_ID?.trim();
	const secret = await readSecret('AGENT_MCP_CLIENT_SECRET', env.AGENT_MCP_CLIENT_SECRET).catch(() => '');
	if (!clientId || !secret) {
		logger.error('[MCP] Token exchange is not configured (client id or secret missing)');
		throw new ExchangeError('unavailable', 'token exchange not configured');
	}

	const body = new URLSearchParams({
		grant_type: TOKEN_EXCHANGE_GRANT,
		subject_token: principal.token,
		subject_token_type: ACCESS_TOKEN_TYPE,
		requested_token_type: ACCESS_TOKEN_TYPE,
		resource: env.VIDEOS_API_RESOURCE,
	});
	const request = new Request(new URL('/token', env.OPENAUTH_ISSUER).toString(), {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', Authorization: basicAuth(clientId, secret) },
		body,
	});

	let response: Response;
	try {
		response = await (deps.fetch ?? ((r: Request) => fetch(r)))(request);
	} catch (error) {
		logger.warn('[MCP] Token exchange request failed', { error: error instanceof Error ? error.message : String(error) });
		throw new ExchangeError('unavailable', 'token exchange unreachable');
	}
	const json = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null;
	if (!response.ok || !json || typeof json.access_token !== 'string' || !json.access_token) {
		const code = typeof json?.error === 'string' ? json.error : `http_${response.status}`;
		// The grant or the person's sign-in is no longer good: they must connect again
		if (response.status === 400 && (code === 'invalid_grant' || code === 'invalid_request')) throw new ExchangeError('denied', code);
		if (response.status === 401 || response.status === 403) {
			// Our own client being refused is a configuration fault, not the person's
			if (code === 'invalid_client' || code === 'unauthorized_client') {
				logger.error('[MCP] Auth refused the gateway client', { code, status: response.status });
				throw new ExchangeError('unavailable', code);
			}
			throw new ExchangeError('denied', code);
		}
		logger.warn('[MCP] Token exchange refused', { code, status: response.status });
		throw new ExchangeError('unavailable', code);
	}

	const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 300;
	const until = Math.min(now + (expiresIn - EARLY_S) * 1000, principal.exp * 1000 - EARLY_S * 1000);
	if (until > now) {
		if (cache.size >= MAX_CACHED) cache.clear();
		cache.set(key, { token: json.access_token, until });
	}
	return json.access_token;
}

/** Tests only. */
export function clearExchangeCache(): void {
	cache.clear();
}
