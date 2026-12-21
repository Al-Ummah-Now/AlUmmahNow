/**
 * `aun auth login`:
 * - Browser sign-in (default): OAuth 2.1 authorization code + PKCE (S256) in the system browser,
 *   returning to a loopback listener on 127.0.0.1 and any free port (RFC 8252 §7.3; `aun-cli` is
 *   registered with http://127.0.0.1/callback).
 * - Device sign-in (`--device`): RFC 8628 device authorization for headless machines (SSH, CI),
 *   printing the code and verification link to stderr and polling /token until approved.
 *
 * Both flows name one resource (RFC 8707): the videos API, or with --mcp the agent connector.
 * The person sees the brand's consent screen and can narrow the scopes there.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { t, type Lang } from '../copy';
import type { TenantId } from '@al-ummah/tenancy';
import { CLI_CLIENT_ID, knownEnv, resourceOf, type EnvName, type ResourceKind } from '../envs';
import type { Io } from '../io';
import { pkcePair, postToken, sessionFrom, type StoredSession, type TokenResponse } from './session';

/** What `aun` asks for unless --scope says otherwise: enough to list channels and upload. */
export const DEFAULT_SCOPES = 'videos:read videos:write channels:read';
export const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const DEFAULT_DEVICE_INTERVAL_SEC = 5;
const SLOW_DOWN_INCREMENT_SEC = 5;

export class LoginError extends Error {
	constructor(
		readonly kind: 'timeout' | 'refused' | 'state' | 'token' | 'unsupported' | 'expired' | 'denied' | 'cancelled' | 'network',
		readonly detail = '',
	) {
		super(`sign-in ${kind}${detail ? `: ${detail}` : ''}`);
		this.name = 'LoginError';
	}
}

export function authorizeUrl(
	env: EnvName,
	kind: ResourceKind,
	params: { redirectUri: string; state: string; challenge: string; scope: string; lang: Lang },
	tenantId?: TenantId,
): string {
	const url = new URL('/authorize', knownEnv(env, tenantId).issuer);
	url.search = new URLSearchParams({
		response_type: 'code',
		client_id: CLI_CLIENT_ID,
		redirect_uri: params.redirectUri,
		state: params.state,
		code_challenge: params.challenge,
		code_challenge_method: 'S256',
		scope: params.scope,
		resource: resourceOf(knownEnv(env, tenantId), kind),
		ui_locales: params.lang,
	}).toString();
	return url.toString();
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The small page the browser shows when it comes back to `aun`. */
export function resultPage(lang: Lang, ok: boolean): string {
	const title = escapeHtml(t(lang, ok ? 'browser_done_title' : 'browser_failed_title'));
	const body = escapeHtml(t(lang, ok ? 'browser_done_body' : 'browser_failed_body'));
	return `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;padding:16px}main{max-width:28rem;text-align:center}h1{font-size:1.25rem}</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

interface Callback {
	code?: string;
	state?: string;
	error?: string;
	errorDescription?: string;
}

/** A loopback listener that resolves with the first /callback it receives. */
async function listen(lang: Lang): Promise<{ redirectUri: string; next: Promise<Callback>; close: () => void }> {
	let deliver!: (cb: Callback) => void;
	const next = new Promise<Callback>((resolve) => (deliver = resolve));
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		if (req.method !== 'GET' || url.pathname !== '/callback') {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end();
			return;
		}
		const cb: Callback = {
			code: url.searchParams.get('code') ?? undefined,
			state: url.searchParams.get('state') ?? undefined,
			error: url.searchParams.get('error') ?? undefined,
			errorDescription: url.searchParams.get('error_description') ?? undefined,
		};
		res
			.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
			.end(resultPage(lang, !!cb.code && !cb.error));
		deliver(cb);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	return {
		redirectUri: `http://127.0.0.1:${port}/callback`,
		next,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

export interface LoginOptions {
	/** The brand; none: Al Ummah Now */
	tenantId?: TenantId;
	env: EnvName;
	kind: ResourceKind;
	scope?: string;
	lang: Lang;
	timeoutMs?: number;
}

export async function browserLogin(io: Io, options: LoginOptions): Promise<StoredSession> {
	const { verifier, challenge } = pkcePair();
	const state = randomBytes(16).toString('base64url');
	const server = await listen(options.lang);
	try {
		const url = authorizeUrl(options.env, options.kind, {
			redirectUri: server.redirectUri,
			state,
			challenge,
			scope: options.scope?.trim() || DEFAULT_SCOPES,
			lang: options.lang,
		}, options.tenantId);
		// The URL is printed as well: the browser may not open (SSH session, no desktop)
		io.err(t(options.lang, 'open_browser', { url }));
		await io.openUrl(url);
		io.err(t(options.lang, 'waiting_sign_in'));

		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new LoginError('timeout')), options.timeoutMs ?? LOGIN_TIMEOUT_MS);
		});
		const cb = await Promise.race([server.next, timeout]).finally(() => clearTimeout(timer));
		if (cb.state !== state) throw new LoginError('state');
		if (cb.error || !cb.code) throw new LoginError('refused', cb.errorDescription || cb.error || '');

		const tokens = await postToken(io, knownEnv(options.env, options.tenantId).issuer, {
			grant_type: 'authorization_code',
			code: cb.code,
			redirect_uri: server.redirectUri,
			client_id: CLI_CLIENT_ID,
			code_verifier: verifier,
			resource: resourceOf(knownEnv(options.env, options.tenantId), options.kind),
		}).catch((error: Error) => {
			throw new LoginError('token', error.message);
		});
		return sessionFrom(options.env, options.kind, tokens, io.now(), undefined, options.tenantId);
	} finally {
		server.close();
	}
}

export interface DiscoveredDeviceEndpoints {
	deviceAuthorizationEndpoint: string;
	tokenEndpoint: string;
}

export interface DeviceLoginOptions extends LoginOptions {
	signal?: AbortSignal;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Overrides the environment's issuer (used by tests talking to a local mock server). */
	issuer?: string;
}

interface DeviceAuthorizationResponse {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete?: string;
	expires_in: number;
	interval?: number;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function validEndpointUrl(raw: unknown, issuer: string): string | null {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	try {
		const url = new URL(raw);
		const iss = new URL(issuer);
		if (url.origin !== iss.origin) return null;
		if (url.protocol === 'https:') return url.toString();
		if (url.protocol === 'http:' && iss.protocol === 'http:') return url.toString();
		return null;
	} catch {
		return null;
	}
}

function validVerificationUri(raw: unknown, issuer: string): string | null {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	try {
		const url = new URL(raw);
		const iss = new URL(issuer);
		if (url.protocol === 'https:') return url.toString();
		if (url.protocol === 'http:' && iss.protocol === 'http:') return url.toString();
		return null;
	} catch {
		return null;
	}
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new LoginError('cancelled'));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new LoginError('cancelled'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Discovers the RFC 8628 device authorization and token endpoints from the issuer's OAuth 2.0
 * authorization server metadata (RFC 8414), falling back to OIDC discovery on 404.
 */
export async function discoverDeviceEndpoints(
	io: Pick<Io, 'fetch'>,
	issuer: string,
	signal?: AbortSignal,
): Promise<DiscoveredDeviceEndpoints> {
	const fetchMetadata = async (path: string): Promise<Response> => {
		if (signal?.aborted) throw new LoginError('cancelled');
		try {
			return await io.fetch(new URL(path, issuer), {
				method: 'GET',
				headers: { Accept: 'application/json' },
				signal,
			});
		} catch (error) {
			if (signal?.aborted || isAbortError(error)) throw new LoginError('cancelled');
			throw new LoginError('network');
		}
	};

	let res = await fetchMetadata('/.well-known/oauth-authorization-server');
	if (res.status === 404) res = await fetchMetadata('/.well-known/openid-configuration');
	if (res.status === 404) throw new LoginError('unsupported');
	if (!res.ok) throw new LoginError('token', `discovery HTTP ${res.status}`);

	const meta = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	if (signal?.aborted) throw new LoginError('cancelled');
	if (!meta || typeof meta !== 'object') throw new LoginError('unsupported');
	if (typeof meta.issuer === 'string' && meta.issuer.trim()) {
		try {
			if (new URL(meta.issuer).origin !== new URL(issuer).origin) throw new LoginError('unsupported');
		} catch (error) {
			if (error instanceof LoginError) throw error;
			throw new LoginError('unsupported');
		}
	}

	const deviceAuthorizationEndpoint = validEndpointUrl(meta.device_authorization_endpoint, issuer);
	if (!deviceAuthorizationEndpoint) throw new LoginError('unsupported');

	const tokenEndpoint = validEndpointUrl(meta.token_endpoint, issuer) ?? new URL('/token', issuer).toString();
	return { deviceAuthorizationEndpoint, tokenEndpoint };
}

/**
 * RFC 8628 device authorization flow carrying the RFC 8707 `resource` on both
 * `/device_authorization` and `/token`. Instructions go strictly to stderr so stdout stays clean
 * for `--json` callers.
 */
export async function deviceLogin(io: Io, options: DeviceLoginOptions): Promise<StoredSession> {
	if (options.signal?.aborted) throw new LoginError('cancelled');

	const issuer = options.issuer ?? knownEnv(options.env, options.tenantId).issuer;
	const resource = resourceOf(knownEnv(options.env, options.tenantId), options.kind);
	const scope = options.scope?.trim() || DEFAULT_SCOPES;
	const endpoints = await discoverDeviceEndpoints(io, issuer, options.signal);

	let authRes: Response;
	try {
		authRes = await io.fetch(endpoints.deviceAuthorizationEndpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
			body: new URLSearchParams({
				client_id: CLI_CLIENT_ID,
				resource,
				scope,
			}).toString(),
			signal: options.signal,
		});
	} catch (error) {
		if (options.signal?.aborted || isAbortError(error)) throw new LoginError('cancelled');
		throw new LoginError('network');
	}

	const authBody = (await authRes.json().catch(() => null)) as
		| (Partial<DeviceAuthorizationResponse> & { error?: string; error_description?: string })
		| null;
	if (options.signal?.aborted) throw new LoginError('cancelled');
	if (!authRes.ok) {
		throw new LoginError('refused', authBody?.error_description || authBody?.error || `HTTP ${authRes.status}`);
	}
	const verificationUri = validVerificationUri(authBody?.verification_uri, issuer);
	if (
		!authBody ||
		typeof authBody.device_code !== 'string' ||
		!authBody.device_code ||
		typeof authBody.user_code !== 'string' ||
		!authBody.user_code ||
		!verificationUri ||
		typeof authBody.expires_in !== 'number' ||
		!Number.isFinite(authBody.expires_in) ||
		authBody.expires_in <= 0
	) {
		throw new LoginError('token', 'invalid_device_authorization_response');
	}

	const complete = validVerificationUri(authBody.verification_uri_complete, issuer) ?? undefined;
	io.err(
		complete
			? t(options.lang, 'device_prompt_complete', { uri: verificationUri, code: authBody.user_code, complete })
			: t(options.lang, 'device_prompt', { uri: verificationUri, code: authBody.user_code }),
	);
	io.err(t(options.lang, 'waiting_sign_in'));

	const now0 = io.now();
	const expiresAt = now0 + authBody.expires_in * 1000;
	const deadline = options.timeoutMs !== undefined ? Math.min(expiresAt, now0 + options.timeoutMs) : expiresAt;
	let intervalSec =
		typeof authBody.interval === 'number' && Number.isFinite(authBody.interval) && authBody.interval > 0
			? authBody.interval
			: DEFAULT_DEVICE_INTERVAL_SEC;
	const sleep = options.sleep ?? io.sleep ?? abortableSleep;
	const pollBody = new URLSearchParams({
		grant_type: DEVICE_CODE_GRANT,
		device_code: authBody.device_code,
		client_id: CLI_CLIENT_ID,
		resource,
	}).toString();

	for (;;) {
		if (options.signal?.aborted) throw new LoginError('cancelled');
		const remainingMs = deadline - io.now();
		if (remainingMs <= 0) throw new LoginError('expired');
		const waitMs = Math.min(intervalSec * 1000, remainingMs);
		try {
			await sleep(waitMs, options.signal);
		} catch (error) {
			if (error instanceof LoginError) throw error;
			if (options.signal?.aborted || isAbortError(error)) throw new LoginError('cancelled');
			throw error;
		}
		if (options.signal?.aborted) throw new LoginError('cancelled');
		if (io.now() >= deadline) throw new LoginError('expired');

		let pollRes: Response;
		try {
			pollRes = await io.fetch(endpoints.tokenEndpoint, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
				body: pollBody,
				signal: options.signal,
			});
		} catch (error) {
			if (options.signal?.aborted || isAbortError(error)) throw new LoginError('cancelled');
			// Keep polling on transient network hiccups until the device code expires
			continue;
		}

		const pollJson = (await pollRes.json().catch(() => ({}))) as Partial<TokenResponse> & {
			error?: string;
			error_description?: string;
			interval?: number;
		};
		if (options.signal?.aborted) throw new LoginError('cancelled');

		if (pollRes.ok && typeof pollJson.access_token === 'string') {
			return sessionFrom(options.env, options.kind, pollJson as TokenResponse, io.now(), undefined, options.tenantId);
		}
		if (pollJson.error === 'authorization_pending') continue;
		if (pollJson.error === 'slow_down') {
			const returned = typeof pollJson.interval === 'number' && Number.isFinite(pollJson.interval) ? pollJson.interval : 0;
			intervalSec = Math.max(intervalSec + SLOW_DOWN_INCREMENT_SEC, returned);
			continue;
		}
		if (pollJson.error === 'expired_token') throw new LoginError('expired');
		if (pollJson.error === 'access_denied') throw new LoginError('denied', pollJson.error_description || '');
		if (pollRes.status === 429 || pollRes.status >= 500) continue;
		throw new LoginError('token', pollJson.error_description || pollJson.error || `HTTP ${pollRes.status}`);
	}
}
