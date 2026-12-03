/**
 * The connect relay (wiki AUN-AGENTS §5.4 "URL-mode phishing protection"): a tool that needs the
 * person to sign in somewhere else (Google for a YouTube import, a social network) never hands the
 * agent that site's raw authorize link. It gets `https://mcp…/connect?e=<nonce>` instead:
 *
 *   GET  /connect?e=<nonce>   a page naming where the browser is going, with a Continue button
 *   POST /connect             { e } → 303 to the stored link; the nonce is used up
 *
 * The nonce is random, single-use and lives 10 minutes in IDEMPOTENCY_KV, bound to the person who
 * asked for it. GET changes nothing, so a chat app unfurling the link does not use it up. Whoever
 * opens the link, the account is linked only for the signed-in person who started the flow: Studio's
 * confirm step (social) and oauth/finish (YouTube import) refuse anyone else.
 */
import { logger } from './logger';
import { originOf, type Env } from './env';
import type { Lang } from './tools/types';

export const CONNECT_TTL_S = 600;
const NONCE = /^[A-Za-z0-9_-]{32}$/;

interface ConnectRecord {
	sub: string;
	url: string;
	lang: Lang;
	/** What the person is connecting, shown on the page (e.g. "YouTube", "X") */
	label: string;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Keeps `url` behind a one-use relay link for `sub`; null when the store is not bound. */
export async function createConnectLink(env: Env, record: ConnectRecord): Promise<string | null> {
	if (!env.IDEMPOTENCY_KV) return null;
	const target = new URL(record.url);
	if (target.protocol !== 'https:') throw new Error('connect links must be https');
	const nonce = b64url(crypto.getRandomValues(new Uint8Array(24)));
	await env.IDEMPOTENCY_KV.put(`connect:${nonce}`, JSON.stringify(record), { expirationTtl: CONNECT_TTL_S });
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
} as const;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function fill(text: string, values: Record<string, string>): string {
	return text.replace(/\{([a-z]+)\}/g, (whole, name: string) => (values[name] === undefined ? whole : escape(values[name])));
}

function page(lang: Lang, title: string, body: string, form = ''): string {
	return `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>
:root{color-scheme:light dark;--bg:#f7f5f0;--fg:#1d1b18;--muted:#5c574f;--card:#fff;--accent:#0f5c4c;--on-accent:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#121412;--fg:#ece8e0;--muted:#b3ada3;--card:#1c1f1c;--accent:#6fcbb3;--on-accent:#0b1a16}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:28rem;width:100%;background:var(--card);border-radius:16px;padding:24px;box-shadow:0 1px 3px rgb(0 0 0/.12)}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0 0 1rem;color:var(--muted)}
button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:.65rem 1.25rem;background:var(--accent);color:var(--on-accent);cursor:pointer}
button:focus-visible{outline:3px solid var(--fg);outline-offset:2px}
</style></head><body><main><h1>${title}</h1><p>${body}</p>${form}</main></body></html>`;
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

function langOf(request: Request): Lang {
	return /^ar\b/i.test(request.headers.get('Accept-Language') ?? '') ? 'ar' : 'en';
}

function gone(lang: Lang): Response {
	return htmlResponse(page(lang, PAGE_COPY.gone_title[lang], PAGE_COPY.gone_body[lang]), 410);
}

async function nonceOf(request: Request, url: URL): Promise<string | null> {
	if (request.method === 'GET' || request.method === 'HEAD') return url.searchParams.get('e');
	const form = await request.formData().catch(() => null);
	const value = form?.get('e');
	return typeof value === 'string' ? value : null;
}

export async function handleConnect(request: Request, env: Env): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
	const url = new URL(request.url);
	const nonce = await nonceOf(request, url);
	if (!nonce || !NONCE.test(nonce) || !env.IDEMPOTENCY_KV) return gone(langOf(request));
	const key = `connect:${nonce}`;
	const record = await env.IDEMPOTENCY_KV.get<ConnectRecord>(key, { type: 'json' });
	if (!record) return gone(langOf(request));
	const lang = record.lang;
	if (request.method !== 'POST') {
		const values = { label: record.label, host: new URL(record.url).host };
		const form = `<form method="post" action="/connect"><input type="hidden" name="e" value="${escape(nonce)}"><button type="submit">${PAGE_COPY.button[lang]}</button></form>`;
		return htmlResponse(page(lang, fill(PAGE_COPY.title[lang], values), fill(PAGE_COPY.body[lang], values), form), 200);
	}
	await env.IDEMPOTENCY_KV.delete(key);
	logger.debug('[MCP] Connect link used', { userId: record.sub, host: new URL(record.url).host });
	return new Response(null, { status: 303, headers: { Location: record.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
