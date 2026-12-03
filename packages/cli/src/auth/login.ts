/**
 * `aun auth login`: OAuth 2.1 authorization code + PKCE (S256) in the system browser, with the code
 * returned to a loopback listener on 127.0.0.1 and any free port (RFC 8252 §7.3; the client
 * `aun-cli` is registered with http://127.0.0.1/callback). The authorization names one resource
 * (RFC 8707): the videos API, or with --mcp the agent connector. The person sees Al Ummah Now's
 * consent screen and can narrow the scopes there.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { t, type Lang } from '../copy';
import { CLI_CLIENT_ID, ENVS, resourceOf, type EnvName, type ResourceKind } from '../envs';
import type { Io } from '../io';
import { pkcePair, postToken, sessionFrom, type StoredSession } from './session';

/** What `aun` asks for unless --scope says otherwise: enough to list channels and upload. */
export const DEFAULT_SCOPES = 'videos:read videos:write channels:read';
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

export class LoginError extends Error {
	constructor(
		readonly kind: 'timeout' | 'refused' | 'state' | 'token',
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
): string {
	const url = new URL('/authorize', ENVS[env].issuer);
	url.search = new URLSearchParams({
		response_type: 'code',
		client_id: CLI_CLIENT_ID,
		redirect_uri: params.redirectUri,
		state: params.state,
		code_challenge: params.challenge,
		code_challenge_method: 'S256',
		scope: params.scope,
		resource: resourceOf(ENVS[env], kind),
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
		});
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

		const tokens = await postToken(io, ENVS[options.env].issuer, {
			grant_type: 'authorization_code',
			code: cb.code,
			redirect_uri: server.redirectUri,
			client_id: CLI_CLIENT_ID,
			code_verifier: verifier,
			resource: resourceOf(ENVS[options.env], options.kind),
		}).catch((error: Error) => {
			throw new LoginError('token', error.message);
		});
		return sessionFrom(options.env, options.kind, tokens, io.now());
	} finally {
		server.close();
	}
}
