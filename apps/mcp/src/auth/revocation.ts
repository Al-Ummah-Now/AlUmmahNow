/**
 * Token revocation check (#437, #762, AUN-AGENTS). Same rules as apps/api-videos
 * src/lib/token-revocation.ts (keep in sync across api-videos, admin-api, websocket-server, web,
 * admin-web and this server).
 *
 * TOKEN_REVOCATIONS entries (Auth writes them): `u:<usr_id>` (every sign-in), `s:<sid>` (one
 * sign-in), `c:<usr_id>:<client_id>` (the person disconnected one app), `t:<sha256>` (a signed-out
 * token without `sid`). A token is revoked when its sign-in (`auth_time`, else `iat`) is before the
 * entry's `before`.
 *
 * Cached per isolate for 10 s plus the KV edge cache. KV errors fail open here: the gateway's
 * token exchange at Auth checks the same entries and fails closed, so no tool call reaches the
 * videos API with a revoked sign-in.
 */
import { logger } from '../logger';
import { tenantMap } from '@al-ummah/shared-types';

export interface RevocationEntry {
	v: number;
	before?: number;
	reason?: string;
	updatedAt?: number;
}

export interface TokenTimes {
	userId: string;
	sid?: string;
	clientId?: string;
	authTime?: number;
	iat?: number;
	/** Raw verified JWT, checked under `t:<sha256>` only when `sid` is absent */
	token?: string;
}

const CACHE_MS = 10_000;
const KV_CACHE_TTL_S = 30;
const MAX_CACHED = 5_000;
const cache = tenantMap<string, { entry: RevocationEntry | null; until: number }>();

export function isRevoked(entry: RevocationEntry | null | undefined, token: Pick<TokenTimes, 'authTime' | 'iat'>): boolean {
	if (!entry || entry.before === undefined) return false;
	const signedInAt = token.authTime ?? token.iat;
	if (signedInAt === undefined) return true;
	return signedInAt < entry.before;
}

export async function tokenHashKey(rawToken: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawToken));
	let binary = '';
	for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
	return `t:${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

async function lookup(kv: KVNamespace, key: string, now: number): Promise<RevocationEntry | null> {
	const hit = cache.get(key);
	if (hit && hit.until > now) return hit.entry;
	const entry = await kv.get<RevocationEntry>(key, { type: 'json', cacheTtl: KV_CACHE_TTL_S });
	if (cache.size >= MAX_CACHED) cache.clear();
	cache.set(key, { entry: entry ?? null, until: now + CACHE_MS });
	return entry ?? null;
}

/** Whether the (already signature-verified) token belongs to a revoked sign-in or app. */
export async function isTokenRevoked(kv: KVNamespace | undefined, token: TokenTimes, now = Date.now()): Promise<boolean> {
	if (!kv || !token.userId) return false;
	try {
		const sessionKey = token.sid ? `s:${token.sid}` : token.token ? await tokenHashKey(token.token) : null;
		const [user, session, client] = await Promise.all([
			lookup(kv, `u:${token.userId}`, now),
			sessionKey ? lookup(kv, sessionKey, now) : null,
			token.clientId ? lookup(kv, `c:${token.userId}:${token.clientId}`, now) : null,
		]);
		return isRevoked(user, token) || isRevoked(session, token) || isRevoked(client, token);
	} catch (error) {
		logger.warn('[MCP] Revocation list unavailable; the token exchange still checks it', { error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

/** Tests only. */
export function clearRevocationCache(): void {
	cache.clear();
}
