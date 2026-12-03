/**
 * The connect relay (wiki AUN-AGENTS §5.4 "URL-mode phishing protection"): a tool that needs the
 * person to sign in somewhere else (Google for a YouTube import, a social network) never hands the
 * agent that site's raw authorize link. It gets `https://mcp…/connect?e=<nonce>` instead:
 *
 *   GET  /connect?e=<nonce>     checks the browser's Al Ummah Now sign-in (below), then shows a page
 *                               naming where the browser is going, with a Continue button
 *   GET  /connect/callback      Auth's answer to that check
 *   POST /connect               { e } → 303 to the stored link; the nonce is used up
 *
 * The nonce is random, single-use and lives 10 minutes in IDEMPOTENCY_KV, bound to the person who
 * asked for it. GET uses nothing up, so a chat app unfurling the link does not end it.
 *
 * The sign-in check: before the page shows, the browser goes to Auth as the gateway's own client
 * (aun-mcp-gateway, openid only, PKCE and the client secret), silently when it is already signed
 * in. When the person Auth names is not the one who asked for the link, the link ends and the page
 * says so (403, identity_mismatch): someone who sends another person their link gets nothing. When
 * it is, this browser (an HttpOnly cookie, its hash on the record) may continue. Studio's confirm
 * step (social) and oauth/finish (YouTube import) still refuse anyone but the person who started.
 */
import { basicAuth } from './auth/exchange';
import { decodeClaims, verifiedUserId } from './auth/token';
import { logger } from './logger';
import { originOf, readSecret, type Env } from './env';
import type { Lang } from './tools/types';

export const CONNECT_TTL_S = 600;
export const CALLBACK_PATH = '/connect/callback';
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
	/** Already sent without prompt=none (the browser wasn't signed in) */
	interactive: boolean;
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

const PAGE_COPY = {
	title: { en: 'Continue to {label}', ar: 'المتابعة إلى {label}' },
	body: {
		en: 'Your assistant asked to connect {label} to your Al Ummah Now channel. Continue only if you asked for this. You will sign in at {host}.',
		ar: 'طلب مساعدك ربط {label} بقناتك على الأمة الآن. تابع فقط إذا كنت قد طلبت ذلك. ستسجّل الدخول في {host}.',
	},
	button: { en: 'Continue', ar: 'متابعة' },
	gone_title: { en: 'This link has ended', ar: 'انتهت صلاحية هذا الرابط' },
	gone_body: {
		en: 'It was already used or is more than 10 minutes old. Ask your assistant for a new one.',
		ar: 'استُخدم من قبل أو مضى عليه أكثر من ١٠ دقائق. اطلب من مساعدك رابطًا جديدًا.',
	},
	mismatch_title: { en: 'Signed in as someone else', ar: 'أنت مسجّل الدخول بحساب آخر' },
	mismatch_body: {
		en: 'This link was made for another Al Ummah Now account, so it has ended. Sign in to your own account, then ask your assistant for a new link.',
		ar: 'هذا الرابط مخصّص لحساب آخر على الأمة الآن، لذلك انتهت صلاحيته. سجّل الدخول بحسابك، ثم اطلب من مساعدك رابطًا جديدًا.',
	},
	signin_title: { en: 'Sign-in didn’t finish', ar: 'لم يكتمل تسجيل الدخول' },
	signin_body: {
		en: 'Sign in to Al Ummah Now as the person who asked your assistant, then open the link again.',
		ar: 'سجّل الدخول إلى الأمة الآن بالحساب الذي طلب من مساعدك، ثم افتح الرابط مرة أخرى.',
	},
	unavailable_title: { en: 'Try again in a moment', ar: 'حاول مرة أخرى بعد قليل' },
	unavailable_body: {
		en: 'We couldn’t check who is signed in. Open the link again in a moment.',
		ar: 'تعذّر التحقق من الحساب المسجّل الدخول. افتح الرابط مرة أخرى بعد قليل.',
	},
} as const;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function fill(text: string, values: Record<string, string>): string {
	return text.replace(/\{([a-z]+)\}/g, (whole, name: string) => (values[name] === undefined ? whole : escape(values[name])));
}

function page(lang: Lang, title: string, body: string, form = '', error = ''): string {
	return `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>
:root{color-scheme:light dark;--bg:#f7f5f0;--fg:#1d1b18;--muted:#5c574f;--card:#fff;--accent:#0f5c4c;--on-accent:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#121412;--fg:#ece8e0;--muted:#b3ada3;--card:#1c1f1c;--accent:#6fcbb3;--on-accent:#0b1a16}}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:28rem;width:100%;min-width:0;overflow-wrap:anywhere;background:var(--card);border-radius:16px;padding:24px;box-shadow:0 1px 3px rgb(0 0 0/.12)}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0 0 1rem;color:var(--muted)}
button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:.65rem 1.25rem;background:var(--accent);color:var(--on-accent);cursor:pointer}
button:focus-visible{outline:3px solid var(--fg);outline-offset:2px}
</style></head><body><main${error ? ` data-error="${error}"` : ''}><h1>${title}</h1><p>${body}</p>${form}</main></body></html>`;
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
			// The form posts here, then the browser follows the redirect to the other site
			'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
		},
	});
}

type Notice = 'gone' | 'mismatch' | 'signin' | 'unavailable';
const NOTICE: Record<Notice, { status: number; error?: string }> = {
	gone: { status: 410 },
	mismatch: { status: 403, error: 'identity_mismatch' },
	signin: { status: 403, error: 'login_required' },
	unavailable: { status: 503 },
};

function notice(kind: Notice, lang: Lang, status = NOTICE[kind].status): Response {
	return htmlResponse(page(lang, PAGE_COPY[`${kind}_title`][lang], PAGE_COPY[`${kind}_body`][lang], '', NOTICE[kind].error), status);
}

function langOf(request: Request): Lang {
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

async function nonceOf(request: Request, url: URL): Promise<string | null> {
	if (request.method === 'GET' || request.method === 'HEAD') return url.searchParams.get('e');
	const form = await request.formData().catch(() => null);
	const value = form?.get('e');
	return typeof value === 'string' ? value : null;
}

const callbackUrl = (env: Env) => `${originOf(env.MCP_RESOURCE)}${CALLBACK_PATH}`;
const connectUrl = (env: Env, nonce: string) => `${originOf(env.MCP_RESOURCE)}/connect?e=${nonce}`;

/** Sends the browser to Auth to learn who is signed in (silently first). */
async function startCheck(env: Env, nonce: string, lang: Lang, browser: string | null, interactive: boolean): Promise<Response> {
	const clientId = env.AGENT_MCP_CLIENT_ID?.trim();
	if (!clientId || !env.IDEMPOTENCY_KV) {
		logger.error('[MCP] The connect sign-in check is not configured (client id or store missing)');
		return notice('unavailable', lang);
	}
	const cookie = browser ?? randomId();
	const state = randomId();
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const check: CheckState = { e: nonce, verifier, browser: await sha256(cookie), interactive };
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
		...(interactive ? {} : { prompt: 'none' }),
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
	const lang = langOf(request);
	const state = url.searchParams.get('state') ?? '';
	if (!NONCE.test(state) || !env.IDEMPOTENCY_KV) return notice('gone', lang);
	const checkKey = `connect-check:${state}`;
	const check = await env.IDEMPOTENCY_KV.get<CheckState>(checkKey, { type: 'json' });
	if (!check) return notice('gone', lang);
	await env.IDEMPOTENCY_KV.delete(checkKey);
	const browser = browserOf(request);
	// Only the browser that started this check may finish it
	if (!browser || (await sha256(browser)) !== check.browser) return notice('gone', lang, 403);

	const key = `connect:${check.e}`;
	const record = await env.IDEMPOTENCY_KV.get<ConnectRecord>(key, { type: 'json' });
	if (!record) return notice('gone', lang);

	const error = url.searchParams.get('error');
	if (error) {
		if (SIGN_IN_NEEDED.has(error) && !check.interactive) return startCheck(env, check.e, record.lang, browser, true);
		return notice('signin', record.lang);
	}
	const code = url.searchParams.get('code');
	if (!code) return notice('signin', record.lang);
	const person = await personOfCode(env, code, check.verifier, deps);
	if (!person) return notice('unavailable', record.lang);

	if (person !== record.sub) {
		// Someone else's link: it ends here, so whoever sent it gets nothing
		await env.IDEMPOTENCY_KV.delete(key);
		logger.warn('[MCP] Connect link opened by another account', { userId: record.sub, host: new URL(record.url).host });
		return notice('mismatch', record.lang);
	}
	const now = deps.now?.() ?? Date.now();
	const left = Math.ceil(((record.exp ?? now + CONNECT_TTL_S * 1000) - now) / 1000);
	if (left <= 0) return notice('gone', record.lang);
	await env.IDEMPOTENCY_KV.put(key, JSON.stringify({ ...record, checked: check.browser } satisfies ConnectRecord), { expirationTtl: Math.max(60, left) });
	return redirect(connectUrl(env, check.e), 303);
}

export async function handleConnect(request: Request, env: Env, deps: ConnectDeps = {}): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === CALLBACK_PATH) return handleCallback(request, env, url, deps);
	if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
	const nonce = await nonceOf(request, url);
	if (!nonce || !NONCE.test(nonce) || !env.IDEMPOTENCY_KV) return notice('gone', langOf(request));
	const key = `connect:${nonce}`;
	const record = await env.IDEMPOTENCY_KV.get<ConnectRecord>(key, { type: 'json' });
	if (!record) return notice('gone', langOf(request));
	const lang = record.lang;
	const browser = browserOf(request);
	const checked = !!browser && !!record.checked && (await sha256(browser)) === record.checked;

	if (request.method !== 'POST') {
		// The sign-in check first; a HEAD (a link preview) starts nothing
		if (!checked) return request.method === 'HEAD' ? new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } }) : startCheck(env, nonce, lang, browser, false);
		const values = { label: record.label, host: new URL(record.url).host };
		const form = `<form method="post" action="/connect"><input type="hidden" name="e" value="${escape(nonce)}"><button type="submit">${PAGE_COPY.button[lang]}</button></form>`;
		return htmlResponse(page(lang, fill(PAGE_COPY.title[lang], values), fill(PAGE_COPY.body[lang], values), form), 200);
	}
	// Continue from a browser that didn't pass the check: check it first
	if (!checked) return redirect(connectUrl(env, nonce), 303);
	await env.IDEMPOTENCY_KV.delete(key);
	logger.debug('[MCP] Connect link used', { userId: record.sub, host: new URL(record.url).host });
	return new Response(null, { status: 303, headers: { Location: record.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
