/**
 * The connect relay (wiki AUN-AGENTS §5.4 "URL-mode phishing protection"): a tool that needs the
 * person to sign in somewhere else (Google for a YouTube import, a social network) never hands the
 * agent that site's raw authorize link. It gets `https://mcp…/connect?e=<nonce>` instead:
 *
 *   GET  /connect?e=<nonce>     checks the browser's Al Ummah Now sign-in (below), then shows a page
 *                               naming where the browser is going, with a Continue button
 *   GET  /connect/callback      Auth's answer to that check
 *   POST /connect               { e } → 303 to the stored link; the nonce is used up
 *   POST /connect               { e, cancel: 1 } → the link ends, nothing is connected
 *   GET  /connect?e=…&signin=1  checks again with Auth's sign-in form (&switch=1: its account chooser)
 *   GET  /connect/notice        a notice page in the other language (the language button)
 *
 * The nonce is random, single-use and lives 10 minutes in IDEMPOTENCY_KV, bound to the person who
 * asked for it. GET uses nothing up, so a chat app unfurling the link does not end it.
 *
 * The sign-in check: before the page shows, the browser goes to Auth as the gateway's own client
 * (aun-mcp-gateway, openid only, PKCE and the client secret), silently when it is already signed
 * in. When the person Auth names is not the one who asked for the link, the page says so (403,
 * identity_mismatch) and this browser can't continue: someone who sends another person their link
 * gets nothing. "Sign in as someone else" opens Auth's account chooser; only the person who asked
 * can pass. When it is them, this browser (an HttpOnly cookie, its hash on the record) may continue.
 * The pages are the error/info card family (connect-page.ts). Studio's confirm
 * step (social) and oauth/finish (YouTube import) still refuse anyone but the person who started.
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { basicAuth } from './auth/exchange';
import { decodeClaims, verifiedUserId } from './auth/token';
import { logger } from './logger';
import { originOf, readSecret, type Env } from './env';
import type { Lang } from './tools/types';
import { connectCopy, CONNECT_NOTICES, CONNECT_PAGE_STATUS, renderConnectPage, siteLinks, type ConnectAction, type ConnectNotice } from './connect-page';

export const CONNECT_TTL_S = 600;
export const CALLBACK_PATH = '/connect/callback';
export const NOTICE_PATH = '/connect/notice';
export const BROWSER_COOKIE = '__Host-aun_connect';
const NONCE = /^[A-Za-z0-9_-]{32}$/;

interface ConnectRecord {
	sub: string;
	url: string;
	lang: Lang;
	/** What the person is connecting, shown on the page (e.g. "YouTube", "X") */
	label: string;
	/** When the link ends (ms) */
	exp?: number;
	/** SHA-256 of the browser cookie that passed the sign-in check */
	checked?: string;
}

/** One sign-in check in flight, keyed by its OAuth state. */
interface CheckState {
	e: string;
	verifier: string;
	browser: string;
	/** Already sent without prompt=none (the browser wasn't signed in, or the person chose to sign in) */
	interactive: boolean;
	/** The page language when the check started */
	lang?: Lang;
}

export interface ConnectDeps {
	/** Auth's /token (tests) */
	fetch?: (request: Request) => Promise<Response>;
	now?: () => number;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomId = () => b64url(crypto.getRandomValues(new Uint8Array(24)));
const sha256 = async (value: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));

/** Keeps `url` behind a one-use relay link for `sub`; null when the store is not bound. */
export async function createConnectLink(env: Env, record: Omit<ConnectRecord, 'exp' | 'checked'>, now = Date.now()): Promise<string | null> {
	if (!env.IDEMPOTENCY_KV) return null;
	const target = new URL(record.url);
	if (target.protocol !== 'https:') throw new Error('connect links must be https');
	const nonce = randomId();
	const stored: ConnectRecord = { ...record, exp: now + CONNECT_TTL_S * 1000 };
	await env.IDEMPOTENCY_KV.put(`connect:${nonce}`, JSON.stringify(stored), { expirationTtl: CONNECT_TTL_S });
	return `${originOf(env.MCP_RESOURCE)}/connect?e=${nonce}`;
}

function htmlResponse(html: string, status: number): Response {
	return new Response(html, {
		status,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
			'Referrer-Policy': 'no-referrer',
			'X-Robots-Tag': 'noindex',
			'X-Content-Type-Options': 'nosniff',
			// Styles, pictures and the one script are this host's files (public/); the forms post here, then the browser
			// follows the redirect to the other site. The street's distant lights are a data: picture in the theme.
			'Content-Security-Policy':
				"default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
		},
	});
}

interface PageContext {
	env: Env;
	lang: Lang;
	/** The link's nonce, when there is one to act on */
	nonce?: string;
	values?: Record<string, string>;
}

const withLang = (path: string, lang: Lang) => `${path}${path.includes('?') ? '&' : '?'}lang=${lang}`;
const otherLang = (lang: Lang): Lang => (lang === 'ar' ? 'en' : 'ar');

/** The way back: the videos site's home in the page language. */
function backAction(ctx: PageContext, primary: boolean): ConnectAction {
	return { label: connectCopy('back', ctx.lang, brandOfEnv(ctx.env)), icon: primary ? 'home' : undefined, href: siteLinks(ctx.env.OPENAUTH_ISSUER, ctx.lang, brandOfEnv(ctx.env)).videos, testId: 'connect-back' };
}

/** A notice page (gone, mismatch, signin, unavailable, cancelled) with its actions. */
function notice(kind: ConnectNotice, ctx: PageContext, status = CONNECT_PAGE_STATUS[kind].status): Response {
	const { lang, nonce } = ctx;
	const brand = brandOfEnv(ctx.env);
	// Acting on the link again (it still exists for these three): sign in, choose another account, try again
	const again = (extra: string) => withLang(`/connect?e=${nonce}${extra}`, lang);
	const next: Partial<Record<ConnectNotice, ConnectAction>> = nonce
		? {
				mismatch: { label: connectCopy('switch', lang, brand), icon: 'userSwitch', href: again('&switch=1'), testId: 'connect-switch' },
				signin: { label: connectCopy('signin', lang, brand), icon: 'session', href: again('&signin=1'), testId: 'connect-signin' },
				unavailable: { label: connectCopy('retry', lang, brand), icon: 'retry', href: again(''), testId: 'connect-retry' },
			}
		: {};
	const primary = next[kind] ?? null;
	const self = `/connect/notice?k=${kind}${nonce ? `&e=${nonce}` : ''}`;
	const html = renderConnectPage({
		brand,
		kind,
		lang,
		environment: ctx.env.ENVIRONMENT ?? '',
		issuer: ctx.env.OPENAUTH_ISSUER,
		docsUrl: ctx.env.DOCS_URL,
		otherLangHref: withLang(self, otherLang(lang)),
		values: ctx.values,
		primary: primary ?? backAction(ctx, true),
		secondary: primary ? [backAction(ctx, false)] : [],
	});
	return htmlResponse(html, status);
}

/** The page before the other site: Continue (POST, uses the link up) or Cancel (POST, ends it). */
function continuePage(ctx: PageContext & { nonce: string }): Response {
	const { lang, nonce } = ctx;
	const brand = brandOfEnv(ctx.env);
	const html = renderConnectPage({
		brand,
		kind: 'continue',
		lang,
		environment: ctx.env.ENVIRONMENT ?? '',
		issuer: ctx.env.OPENAUTH_ISSUER,
		docsUrl: ctx.env.DOCS_URL,
		otherLangHref: withLang(`/connect?e=${nonce}`, otherLang(lang)),
		values: ctx.values,
		primary: { label: connectCopy('continue', lang, brand), icon: 'external', post: { e: nonce }, testId: 'connect-continue' },
		secondary: [{ label: connectCopy('cancel', lang, brand), post: { e: nonce, cancel: '1', lang }, testId: 'connect-cancel' }],
	});
	return htmlResponse(html, 200);
}

const isLang = (v: unknown): v is Lang => v === 'en' || v === 'ar';

/** The page language: the language button's choice (?lang=), else the browser's. */
function langOf(request: Request, chosen?: string | null): Lang {
	if (isLang(chosen)) return chosen;
	return /^ar\b/i.test(request.headers.get('Accept-Language') ?? '') ? 'ar' : 'en';
}

function browserOf(request: Request): string | null {
	for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
		const [name, ...rest] = part.trim().split('=');
		if (name === BROWSER_COOKIE) {
			const value = rest.join('=');
			return NONCE.test(value) ? value : null;
		}
	}
	return null;
}

const redirect = (location: string, status: 302 | 303, cookie?: string) => {
	const headers = new Headers({ Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
	if (cookie) headers.append('Set-Cookie', `${BROWSER_COOKIE}=${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${CONNECT_TTL_S}`);
	return new Response(null, { status, headers });
};

/** The request's fields: the query of a GET, the form of a POST. */
async function fieldsOf(request: Request, url: URL): Promise<(name: string) => string | null> {
	if (request.method === 'GET' || request.method === 'HEAD') return (name) => url.searchParams.get(name);
	const form = await request.formData().catch(() => null);
	return (name) => {
		const value = form?.get(name);
		return typeof value === 'string' ? value : null;
	};
}

const callbackUrl = (env: Env) => `${originOf(env.MCP_RESOURCE)}${CALLBACK_PATH}`;
const connectUrl = (env: Env, nonce: string) => `${originOf(env.MCP_RESOURCE)}/connect?e=${nonce}`;

/**
 * Sends the browser to Auth to learn who is signed in: silently first (prompt=none); `sign-in` for the
 * sign-in form (Auth's own, or its account chooser when signed in); `switch` for the account chooser.
 */
type CheckMode = 'silent' | 'sign-in' | 'switch';
async function startCheck(env: Env, nonce: string, lang: Lang, browser: string | null, mode: CheckMode): Promise<Response> {
	const clientId = env.AGENT_MCP_CLIENT_ID?.trim();
	if (!clientId || !env.IDEMPOTENCY_KV) {
		logger.error('[MCP] The connect sign-in check is not configured (client id or store missing)');
		return notice('unavailable', { env, lang, nonce });
	}
	const interactive = mode !== 'silent';
	const cookie = browser ?? randomId();
	const state = randomId();
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const check: CheckState = { e: nonce, verifier, browser: await sha256(cookie), interactive, lang };
	await env.IDEMPOTENCY_KV.put(`connect-check:${state}`, JSON.stringify(check), { expirationTtl: CONNECT_TTL_S });
	const authorize = new URL('/authorize', env.OPENAUTH_ISSUER);
	authorize.search = new URLSearchParams({
		client_id: clientId,
		redirect_uri: callbackUrl(env),
		response_type: 'code',
		scope: 'openid',
		state,
		code_challenge: await sha256(verifier),
		code_challenge_method: 'S256',
		...(mode === 'silent' ? { prompt: 'none' } : mode === 'switch' ? { prompt: 'select_account' } : {}),
		...(lang === 'ar' ? { lang: 'ar' } : {}),
	}).toString();
	return redirect(authorize.toString(), 302, browser ? undefined : cookie);
}

/** The person a code from Auth names, or null when Auth or the token can't be used. */
async function personOfCode(env: Env, code: string, verifier: string, deps: ConnectDeps): Promise<string | null> {
	const clientId = env.AGENT_MCP_CLIENT_ID?.trim();
	const secret = await readSecret('AGENT_MCP_CLIENT_SECRET', env.AGENT_MCP_CLIENT_SECRET).catch(() => '');
	if (!clientId || !secret) {
		logger.error('[MCP] The connect sign-in check is not configured (client id or secret missing)');
		return null;
	}
	const request = new Request(new URL('/token', env.OPENAUTH_ISSUER).toString(), {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', Authorization: basicAuth(clientId, secret) },
		body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(env), code_verifier: verifier }),
	});
	let token: string;
	try {
		const response = await (deps.fetch ?? ((r: Request) => fetch(r)))(request);
		if (!response.ok) {
			logger.warn('[MCP] Auth refused the connect check code', { status: response.status });
			return null;
		}
		const body = (await response.json()) as { access_token?: unknown };
		if (typeof body.access_token !== 'string') return null;
		token = body.access_token;
	} catch (error) {
		logger.warn('[MCP] The connect check could not reach Auth', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
	const userId = await verifiedUserId(env, token);
	const claims = decodeClaims(token);
	const now = (deps.now?.() ?? Date.now()) / 1000;
	// Our own sign-in's token, still valid: nothing else names the person here
	if (!userId || claims.aud !== clientId || typeof claims.exp !== 'number' || claims.exp <= now) return null;
	return userId;
}

/** Errors that mean "not signed in yet" for prompt=none: sign in for real once. */
const SIGN_IN_NEEDED = new Set(['login_required', 'interaction_required', 'account_selection_required', 'consent_required']);

async function handleCallback(request: Request, env: Env, url: URL, deps: ConnectDeps): Promise<Response> {
	if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
	const state = url.searchParams.get('state') ?? '';
	const asked = { env, lang: langOf(request) };
	if (!NONCE.test(state) || !env.IDEMPOTENCY_KV) return notice('gone', asked);
	const checkKey = `connect-check:${state}`;
	const check = await env.IDEMPOTENCY_KV.get<CheckState>(checkKey, { type: 'json' });
	if (!check) return notice('gone', asked);
	await env.IDEMPOTENCY_KV.delete(checkKey);
	const browser = browserOf(request);
	// Only the browser that started this check may finish it
	if (!browser || (await sha256(browser)) !== check.browser) return notice('gone', { env, lang: check.lang ?? asked.lang }, 403);

	const key = `connect:${check.e}`;
	const record = await env.IDEMPOTENCY_KV.get<ConnectRecord>(key, { type: 'json' });
	const lang = check.lang ?? record?.lang ?? asked.lang;
	if (!record) return notice('gone', { env, lang });
	const ctx = { env, lang, nonce: check.e };

	const error = url.searchParams.get('error');
	if (error) {
		if (SIGN_IN_NEEDED.has(error) && !check.interactive) return startCheck(env, check.e, lang, browser, 'sign-in');
		return notice('signin', ctx);
	}
	const code = url.searchParams.get('code');
	if (!code) return notice('signin', ctx);
	const person = await personOfCode(env, code, check.verifier, deps);
	if (!person) return notice('unavailable', ctx);

	if (person !== record.sub) {
		// Someone else's link: this browser may not continue. The link stays for its own person, who can sign in
		// here as themselves ("Sign in as someone else": Auth's account chooser); nobody else can pass the check.
		logger.warn('[MCP] Connect link opened by another account', { userId: record.sub, host: new URL(record.url).host });
		return notice('mismatch', ctx);
	}
	const now = deps.now?.() ?? Date.now();
	const left = Math.ceil(((record.exp ?? now + CONNECT_TTL_S * 1000) - now) / 1000);
	if (left <= 0) return notice('gone', ctx);
	await env.IDEMPOTENCY_KV.put(key, JSON.stringify({ ...record, checked: check.browser } satisfies ConnectRecord), { expirationTtl: Math.max(60, left) });
	return redirect(withLang(connectUrl(env, check.e), lang), 303);
}

/** A notice in the other language (the language button on a notice): the same page, nothing changes. */
function handleNotice(request: Request, env: Env, url: URL): Response {
	if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
	const kind = url.searchParams.get('k');
	const nonce = url.searchParams.get('e');
	const ctx = { env, lang: langOf(request, url.searchParams.get('lang')), nonce: nonce && NONCE.test(nonce) ? nonce : undefined };
	return notice(CONNECT_NOTICES.includes(kind as ConnectNotice) ? (kind as ConnectNotice) : 'gone', ctx);
}

export async function handleConnect(request: Request, env: Env, deps: ConnectDeps = {}): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === CALLBACK_PATH) return handleCallback(request, env, url, deps);
	if (url.pathname === NOTICE_PATH) return handleNotice(request, env, url);
	if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
	const field = await fieldsOf(request, url);
	const nonce = field('e');
	const asked = langOf(request, field('lang'));
	if (!nonce || !NONCE.test(nonce) || !env.IDEMPOTENCY_KV) return notice('gone', { env, lang: asked });
	const key = `connect:${nonce}`;
	const record = await env.IDEMPOTENCY_KV.get<ConnectRecord>(key, { type: 'json' });
	if (!record) return notice('gone', { env, lang: asked });
	const lang = isLang(field('lang')) ? (field('lang') as Lang) : record.lang;
	const browser = browserOf(request);
	const checked = !!browser && !!record.checked && (await sha256(browser)) === record.checked;

	if (request.method !== 'POST') {
		// The sign-in check first; a HEAD (a link preview) starts nothing. "Sign in" / "Sign in as someone else" on a
		// notice check again with Auth's form or account chooser, even in a browser that already passed.
		if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
		if (field('switch') === '1') return startCheck(env, nonce, lang, browser, 'switch');
		if (field('signin') === '1') return startCheck(env, nonce, lang, browser, 'sign-in');
		if (!checked) return startCheck(env, nonce, lang, browser, 'silent');
		return continuePage({ env, lang, nonce, values: { label: record.label, host: new URL(record.url).host } });
	}
	// Continue or Cancel from a browser that didn't pass the check: check it first
	if (!checked) return redirect(withLang(connectUrl(env, nonce), lang), 303);
	await env.IDEMPOTENCY_KV.delete(key);
	if (field('cancel') === '1') {
		logger.debug('[MCP] Connect link cancelled', { userId: record.sub, host: new URL(record.url).host });
		return notice('cancelled', { env, lang });
	}
	logger.debug('[MCP] Connect link used', { userId: record.sub, host: new URL(record.url).host });
	return new Response(null, { status: 303, headers: { Location: record.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
