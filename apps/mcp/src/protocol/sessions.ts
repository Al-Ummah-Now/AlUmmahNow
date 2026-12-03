/**
 * 2025-11-25 compatibility sessions (wiki AUN-AGENTS §4.1, AGT-D13): a client that opens with
 * `initialize` gets a random `Mcp-Session-Id` kept in MCP_SESSIONS_KV for an hour (sliding),
 * holding who opened it and what the client said it can do. Every later call must come from the
 * same person and app; `DELETE /mcp` ends it. No Durable Objects: nothing is pushed to the
 * client, so the session only remembers the handshake.
 */
import type { Env } from '../env';

export const SESSION_TTL_S = 3600;
/** Refresh the TTL at most this often (KV writes cost) */
const SLIDE_AFTER_S = 600;

export interface LegacySession {
	sub: string;
	clientId: string;
	protocolVersion: string;
	clientCapabilities: Record<string, unknown>;
	touchedAt: number;
}

const SESSION_ID = /^[A-Za-z0-9_-]{32,64}$/;

export function newSessionId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createSession(env: Env, session: Omit<LegacySession, 'touchedAt'>, now = Date.now()): Promise<string | null> {
	if (!env.MCP_SESSIONS_KV) return null;
	const id = newSessionId();
	await env.MCP_SESSIONS_KV.put(`s:${id}`, JSON.stringify({ ...session, touchedAt: Math.floor(now / 1000) }), { expirationTtl: SESSION_TTL_S });
	return id;
}

export type SessionLookup = { ok: true; session: LegacySession } | { ok: false; reason: 'unknown' | 'mismatch' };

/** The session for this id, if it belongs to this person and app; slides its TTL. */
export async function loadSession(env: Env, id: string, owner: { sub: string; clientId: string }, now = Date.now()): Promise<SessionLookup> {
	if (!env.MCP_SESSIONS_KV || !SESSION_ID.test(id)) return { ok: false, reason: 'unknown' };
	const key = `s:${id}`;
	const session = await env.MCP_SESSIONS_KV.get<LegacySession>(key, { type: 'json' });
	if (!session) return { ok: false, reason: 'unknown' };
	if (session.sub !== owner.sub || session.clientId !== owner.clientId) return { ok: false, reason: 'mismatch' };
	const nowS = Math.floor(now / 1000);
	if (nowS - session.touchedAt >= SLIDE_AFTER_S) {
		const touched = { ...session, touchedAt: nowS };
		await env.MCP_SESSIONS_KV.put(key, JSON.stringify(touched), { expirationTtl: SESSION_TTL_S });
		return { ok: true, session: touched };
	}
	return { ok: true, session };
}

/** Ends a session the caller owns; true when it existed. */
export async function deleteSession(env: Env, id: string, owner: { sub: string; clientId: string }): Promise<boolean> {
	const found = await loadSession(env, id, owner);
	if (!found.ok) return false;
	await env.MCP_SESSIONS_KV!.delete(`s:${id}`);
	return true;
}
