/**
 * State a tool call carries across rounds (wiki AUN-AGENTS §5.4):
 *
 * - MRTR `requestState` (2026-07-28): the answers gathered so far, bound to the person, the tool
 *   and its arguments, signed with HMAC-SHA-256 (MCP_STATE_KEY) and valid 10 minutes. The client
 *   echoes it untouched; anything altered, expired or replayed for other arguments is ignored and
 *   the questions are asked again.
 * - `confirm_token` (2025-11-25 and clients without form elicitation): a random single-use token in
 *   IDEMPOTENCY_KV for 10 minutes, bound the same way.
 * - `idempotency_key`: a write's result kept 24 h in IDEMPOTENCY_KV per person and tool; the same
 *   key with other arguments is refused.
 */
import { readSecret, type Env } from '../env';

export const STATE_TTL_S = 600;
export const CONFIRM_TTL_S = 600;
export const IDEMPOTENCY_TTL_S = 24 * 60 * 60;

/** Arguments that steer the round trip, not the action: left out of the binding hash. */
const CONTROL_ARGS = new Set(['confirm_token', 'idempotency_key']);

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => {
	const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
	const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/** SHA-256 of the arguments without the control ones (stable key order). */
export async function argsHash(args: Record<string, unknown>): Promise<string> {
	const kept = Object.fromEntries(Object.entries(args).filter(([k]) => !CONTROL_ARGS.has(k)));
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(kept)));
	return b64url(new Uint8Array(digest));
}

export interface InputResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, unknown>;
}

interface StatePayload {
	v: 1;
	sub: string;
	tool: string;
	args: string;
	answers: Record<string, InputResponse>;
	exp: number;
}

async function hmacKey(env: Env): Promise<CryptoKey | null> {
	const secret = await readSecret('MCP_STATE_KEY', env.MCP_STATE_KEY).catch(() => '');
	if (!secret) return null;
	return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** Whether MRTR can be offered (a state key is configured). */
export async function canSignState(env: Env): Promise<boolean> {
	return (await hmacKey(env)) !== null;
}

export async function signState(env: Env, input: { sub: string; tool: string; args: string; answers: Record<string, InputResponse> }, now = Date.now()): Promise<string | null> {
	const key = await hmacKey(env);
	if (!key) return null;
	const payload: StatePayload = { v: 1, ...input, exp: Math.floor(now / 1000) + STATE_TTL_S };
	const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
	return `${body}.${b64url(sig)}`;
}

/** The answers of a genuine, current state for this person, tool and arguments; else none. */
export async function readState(env: Env, state: unknown, expect: { sub: string; tool: string; args: string }, now = Date.now()): Promise<Record<string, InputResponse>> {
	if (typeof state !== 'string' || state.length > 8192) return {};
	const [body, sig] = state.split('.');
	if (!body || !sig) return {};
	const key = await hmacKey(env);
	if (!key) return {};
	try {
		const ok = await crypto.subtle.verify('HMAC', key, fromB64url(sig), new TextEncoder().encode(body));
		if (!ok) return {};
		const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as StatePayload;
		if (payload.v !== 1 || payload.sub !== expect.sub || payload.tool !== expect.tool || payload.args !== expect.args) return {};
		if (payload.exp * 1000 <= now) return {};
		return payload.answers && typeof payload.answers === 'object' ? payload.answers : {};
	} catch {
		return {};
	}
}

const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(24)));

interface ConfirmRecord {
	sub: string;
	tool: string;
	args: string;
}

export async function issueConfirmToken(env: Env, record: ConfirmRecord): Promise<string | null> {
	if (!env.IDEMPOTENCY_KV) return null;
	const token = randomToken();
	await env.IDEMPOTENCY_KV.put(`confirm:${token}`, JSON.stringify(record), { expirationTtl: CONFIRM_TTL_S });
	return token;
}

/** Whether a confirm token is good for this call; a good one is used up. */
export async function consumeConfirmToken(env: Env, token: unknown, expect: ConfirmRecord): Promise<boolean> {
	if (!env.IDEMPOTENCY_KV || typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return false;
	const key = `confirm:${token}`;
	const record = await env.IDEMPOTENCY_KV.get<ConfirmRecord>(key, { type: 'json' });
	if (!record || record.sub !== expect.sub || record.tool !== expect.tool || record.args !== expect.args) return false;
	await env.IDEMPOTENCY_KV.delete(key);
	return true;
}

interface IdempotentRecord {
	args: string;
	result: Record<string, unknown>;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export function idempotencyStoreKey(sub: string, tool: string, key: string): string | null {
	return IDEMPOTENCY_KEY.test(key) ? `idem:${sub}:${tool}:${key}` : null;
}

export async function readIdempotent(env: Env, storeKey: string): Promise<IdempotentRecord | null> {
	if (!env.IDEMPOTENCY_KV) return null;
	return env.IDEMPOTENCY_KV.get<IdempotentRecord>(storeKey, { type: 'json' });
}

export async function writeIdempotent(env: Env, storeKey: string, record: IdempotentRecord): Promise<void> {
	if (!env.IDEMPOTENCY_KV) return;
	await env.IDEMPOTENCY_KV.put(storeKey, JSON.stringify(record), { expirationTtl: IDEMPOTENCY_TTL_S });
}
