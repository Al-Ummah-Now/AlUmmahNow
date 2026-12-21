/**
 * A stored sign-in: tokens for one resource (the videos API or the agent connector) of one
 * environment. Access tokens are refreshed in this process, under a lock shared with other `aun`
 * processes (refresh tokens rotate: two processes refreshing at once would void each other), and the
 * rotated refresh token is saved back. Tokens are never printed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../config';
import { DEFAULT_TENANT_ID, findTenant, type TenantId } from '@al-ummah/tenancy';
import { CLI_CLIENT_ID, envOf, knownEnv, resourceOf, type EnvName, type ResourceKind } from '../envs';
import type { Io } from '../io';
import { accountFor, type CredentialStore } from '../store/index';

export interface StoredSession {
	v: 1;
	/** The brand; none: Al Ummah Now */
	tenant?: TenantId;
	env: EnvName;
	resource: string;
	access_token: string;
	refresh_token?: string;
	/** ms since epoch */
	expires_at: number;
	scope: string;
	user?: { id?: string; email?: string };
}

export interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
}

/** The sign-in is gone (refused refresh, signed out elsewhere, revoked): sign in again. */
export class SignInNeeded extends Error {
	constructor(
		readonly reason: 'missing' | 'ended',
		readonly kind: ResourceKind,
	) {
		super(reason === 'missing' ? 'not signed in' : 'sign-in ended');
		this.name = 'SignInNeeded';
	}
}

export class TokenEndpointError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
	) {
		super(`token endpoint ${status} ${code}`);
		this.name = 'TokenEndpointError';
	}
}

export const base64url = (b: Buffer) => b.toString('base64url');

export function pkcePair(): { verifier: string; challenge: string } {
	const verifier = base64url(randomBytes(32));
	return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

/** The claims a token shows about the person (read for display only; the servers verify it). */
export function claimsOf(token: string): { email?: string; id?: string; scope?: string; aud?: unknown; exp?: number } {
	try {
		const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
		const props = (payload.properties ?? {}) as Record<string, unknown>;
		return {
			email: typeof props.email === 'string' ? props.email : undefined,
			id: typeof props.id === 'string' ? props.id : undefined,
			scope: typeof payload.scope === 'string' ? payload.scope : undefined,
			aud: payload.aud,
			exp: typeof payload.exp === 'number' ? payload.exp : undefined,
		};
	} catch {
		return {};
	}
}

export async function postToken(io: Pick<Io, 'fetch'>, issuer: string, form: Record<string, string>): Promise<TokenResponse> {
	let res: Response;
	try {
		res = await io.fetch(new URL('/token', issuer), {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
			body: new URLSearchParams(form),
		});
	} catch {
		throw new TokenEndpointError(0, 'network_error');
	}
	const body = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string };
	if (!res.ok || typeof body.access_token !== 'string') throw new TokenEndpointError(res.status, body.error ?? 'invalid_response');
	return body as TokenResponse;
}

export function sessionFrom(env: EnvName, kind: ResourceKind, tokens: TokenResponse, now: number, previous?: StoredSession, tenantId: TenantId = previous?.tenant ?? DEFAULT_TENANT_ID): StoredSession {
	const claims = claimsOf(tokens.access_token);
	const expiresIn = tokens.expires_in ?? (claims.exp ? claims.exp - Math.floor(now / 1000) : 900);
	return {
		v: 1,
		...(tenantId === DEFAULT_TENANT_ID ? {} : { tenant: tenantId }),
		env,
		resource: resourceOf(knownEnv(env, tenantId), kind),
		access_token: tokens.access_token,
		...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : previous?.refresh_token ? { refresh_token: previous.refresh_token } : {}),
		expires_at: now + expiresIn * 1000,
		scope: tokens.scope ?? claims.scope ?? previous?.scope ?? '',
		user: { ...(claims.id ? { id: claims.id } : previous?.user?.id ? { id: previous.user.id } : {}), ...(claims.email ? { email: claims.email } : previous?.user?.email ? { email: previous.user.email } : {}) },
	};
}

export function parseSession(raw: string | null): StoredSession | null {
	if (!raw) return null;
	try {
		const s = JSON.parse(raw) as StoredSession;
		const tenantId = s.tenant ?? DEFAULT_TENANT_ID;
		const known = ['production', 'stage', 'qa'].includes(s.env) && findTenant(tenantId) && envOf(s.env, tenantId);
		return s.v === 1 && typeof s.access_token === 'string' && known ? s : null;
	} catch {
		return null;
	}
}

/** How long before expiry a token is refreshed rather than used */
const REFRESH_MARGIN_MS = 60_000;
const LOCK_STALE_MS = 30_000;

async function withLock<T>(io: Io, name: string, fn: () => Promise<T>): Promise<T> {
	const dir = configDir(io);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const lock = join(dir, `${name}.lock`);
	const deadline = io.now() + LOCK_STALE_MS;
	for (;;) {
		try {
			await mkdir(lock);
			break;
		} catch {
			const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
			if (age > LOCK_STALE_MS || io.now() > deadline) {
				await rmdir(lock).catch(() => undefined);
				continue;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	try {
		return await fn();
	} finally {
		await rmdir(lock).catch(() => undefined);
	}
}

export interface SessionHandle {
	/** A current access token, refreshed when it is about to expire */
	token(): Promise<string>;
	session(): StoredSession;
}

/** The sign-in for `kind` of a profile (its profileKey), kept fresh. Throws SignInNeeded when there is none or it ended. */
export async function openSession(io: Io, store: CredentialStore, profile: string, kind: ResourceKind): Promise<SessionHandle> {
	const account = accountFor(profile, kind);
	let current = parseSession(await store.get(account));
	if (!current) throw new SignInNeeded('missing', kind);

	const refresh = async (): Promise<StoredSession> =>
		withLock(io, `refresh-${profile}-${kind}`, async () => {
			// Another aun process may have refreshed while this one waited
			const latest = parseSession(await store.get(account));
			if (!latest) throw new SignInNeeded('ended', kind);
			if (latest.expires_at - REFRESH_MARGIN_MS > io.now()) return latest;
			if (!latest.refresh_token) throw new SignInNeeded('ended', kind);
			let tokens: TokenResponse;
			try {
				tokens = await postToken(io, knownEnv(latest.env, latest.tenant).issuer, {
					grant_type: 'refresh_token',
					refresh_token: latest.refresh_token,
					client_id: CLI_CLIENT_ID,
					resource: latest.resource,
				});
			} catch (error) {
				if (error instanceof TokenEndpointError && (error.code === 'invalid_grant' || error.status === 401)) {
					await store.delete(account).catch(() => false);
					throw new SignInNeeded('ended', kind);
				}
				throw error;
			}
			const next = sessionFrom(latest.env, kind, tokens, io.now(), latest);
			await store.set(account, JSON.stringify(next));
			return next;
		});

	return {
		async token() {
			if (current!.expires_at - REFRESH_MARGIN_MS <= io.now()) current = await refresh();
			return current!.access_token;
		},
		session: () => current!,
	};
}
