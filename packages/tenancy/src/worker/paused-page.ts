/**
 * What a paused brand's site and admin answer: a small "back soon" page in the brand's look, with a 503. It loads
 * nothing: the mark is inline and only installed fonts are used. Its APIs and files get the bare 503.
 */
import { brandName } from '../brand.ts';
import { normalizeHost } from '../hosts.ts';
import type { BrandLook, Tenant } from '../types.ts';

const COPY = {
  en: { title: 'Back soon', body: '{brand} is paused for now. Please come back later.', other: 'العربية' },
  ar: { title: 'سنعود قريبًا', body: 'موقع {brand} متوقف مؤقتًا. عُد إلينا لاحقًا.', other: 'English' },
} as const;

type Locale = keyof typeof COPY;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The address's language, else the first of English and Arabic the browser asks for. */
function localeOf(request: Request): Locale {
  const inPath = /^\/(en|ar)(?:\/|$)/.exec(new URL(request.url).pathname)?.[1];
  if (inPath) return inPath as Locale;
  const asked = (request.headers.get('Accept-Language') ?? '').toLowerCase().split(',').map((l) => l.trim().slice(0, 2));
  return asked.find((l): l is Locale => l === 'en' || l === 'ar') ?? 'en';
}

/** Without a look of its own: plain black and white. */
const PLAIN: BrandLook = {
  colors: { light: { background: '#ffffff', text: '#1b1b1b', accent: '#1b1b1b' }, dark: { background: '#121212', text: '#f1f1f1', accent: '#f1f1f1' } },
};

/** Registry values go into CSS: only what they should be gets through. */
const COLOR = /^#[0-9a-f]{3,8}$/i;
const FONT = /^[\w\s',-]{1,120}$/;
const MARK = /^data:image\/(?:webp|png|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

function style(look: BrandLook, locale: Locale): string {
  const vars = (mode: 'light' | 'dark') => {
    const c = look.colors[mode];
    const fallback = PLAIN.colors[mode];
    const pick = (key: keyof typeof c) => (COLOR.test(c[key]) ? c[key] : fallback[key]);
    return `--bg:${pick('background')};--text:${pick('text')};--accent:${pick('accent')}`;
  };
  const font = look.font && FONT.test(look.font[locale]) ? `${look.font[locale]},` : '';
  return `:root{color-scheme:light;${vars('light')}}@media (prefers-color-scheme:dark){:root{color-scheme:dark;${vars('dark')}}}` +
    `*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px;font:16px/1.6 ${font}system-ui,sans-serif;color:var(--text);background:var(--bg)}` +
    `main{max-width:30rem;text-align:center}img{display:block;margin:0 auto 24px;width:72px;height:72px;object-fit:contain}` +
    `.name{margin:0 0 24px;font-size:1.25rem;font-weight:700;color:var(--accent)}h1{margin:0 0 12px;font-size:2rem;line-height:1.3}` +
    `h1::after{content:"";display:block;width:48px;height:4px;margin:16px auto 0;border-radius:2px;background:var(--accent)}p{margin:0 0 24px}` +
    `a{display:inline-block;padding:10px 20px;border:2px solid var(--accent);border-radius:999px;color:var(--accent);text-decoration:none;font-weight:600}` +
    `a:hover{background:var(--accent);color:var(--bg)}a:focus-visible{outline:3px solid var(--accent);outline-offset:3px}`;
}

function page(tenant: Tenant, locale: Locale): string {
  const copy = COPY[locale];
  const other: Locale = locale === 'en' ? 'ar' : 'en';
  const look = tenant.brand.look ?? PLAIN;
  const brand = escapeHtml(brandName(tenant.brand, locale));
  const mark = look.inlineMark && MARK.test(look.inlineMark) ? `<img src="${look.inlineMark}" alt="${brand}" width="72" height="72">` : `<p class="name">${brand}</p>`;
  return `<!doctype html><html lang="${locale}" dir="${locale === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${copy.title} | ${brand}</title><style>${style(look, locale)}</style></head><body><main>${mark}<h1>${copy.title}</h1><p>${copy.body.replace('{brand}', brand)}</p><a href="/${other}" lang="${other}" hreflang="${other}">${copy.other}</a></main></body></html>`;
}

export function pausedResponse(request: Request, tenant: Tenant): Response {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Retry-After': '3600' });
  const host = normalizeHost(new URL(request.url).hostname);
  const site = Object.values(tenant.brand.domains).some((hosts) => hosts.web === host || hosts.admin === host);
  const reads = request.method === 'GET' || request.method === 'HEAD';
  if (!site || !reads || !(request.headers.get('Accept') ?? '').includes('text/html')) return new Response('Service Unavailable', { status: 503, headers });
  const locale = localeOf(request);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Content-Language', locale);
  headers.set('Vary', 'Accept, Accept-Language');
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'");
  return new Response(request.method === 'HEAD' ? null : page(tenant, locale), { status: 503, headers });
}
