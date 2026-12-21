/**
 * The /connect relay's pages (connect.ts): the Al Ummah Now error/info card family
 * (packages/fanous-tokens/errors/aun-error-page.css, wiki guides/error-pages.md) on the Fawanees theme
 * with its lantern street, under the shared header (packages/fanous-tokens/nav: logo, language, Light/Dark).
 *
 * The styles and pictures are byte copies served from apps/mcp/public (test/connect-page.test.ts
 * checks they still equal their sources). The pages need no script but public/connect-mode.js, which
 * picks light or dark before the first paint and runs the Light/Dark button.
 */
import { brandHtml, envBadgeHtml, langButtonHtml, modeButtonHtml } from '../../../packages/fanous-tokens/nav/header.js';
import { modeIconSvg, modeToggleLabel } from '../../../packages/fanous-tokens/nav/mode-toggle.js';
import { brandName, brandText, type Brand } from '@al-ummah/tenancy';
import type { Lang } from './tools/types';

export type ConnectPageKind = 'continue' | 'gone' | 'mismatch' | 'signin' | 'unavailable' | 'cancelled';
export type ConnectNotice = Exclude<ConnectPageKind, 'continue'>;
export const CONNECT_NOTICES: readonly ConnectNotice[] = ['gone', 'mismatch', 'signin', 'unavailable', 'cancelled'];

/** Bumped with the files in public/ so a browser never keeps an old copy. */
export const CONNECT_ASSET_VERSION = '1';

type Copy = Record<Lang, string>;

export const CONNECT_COPY = {
	app: { en: 'Assistants', ar: 'المساعدون' },
	continue_title: { en: 'Continue to {label}', ar: 'المتابعة إلى {label}' },
	continue_body: {
		en: 'Your assistant asked to connect {label} to your {brand} channel. Continue only if you asked for this. You will sign in at {host}.',
		ar: 'طلب مساعدك ربط {label} بقناتك على {brand}. تابع فقط إذا كنت قد طلبت ذلك. ستسجّل الدخول في {host}.',
	},
	continue: { en: 'Continue', ar: 'متابعة' },
	cancel: { en: 'Cancel', ar: 'إلغاء' },
	gone_title: { en: 'This link has ended', ar: 'انتهت صلاحية هذا الرابط' },
	gone_body: {
		en: 'It was already used or is more than 10 minutes old. Ask your assistant for a new one.',
		ar: 'استُخدم من قبل أو مضى عليه أكثر من ١٠ دقائق. اطلب من مساعدك رابطًا جديدًا.',
	},
	mismatch_title: { en: 'Signed in as someone else', ar: 'أنت مسجّل الدخول بحساب آخر' },
	mismatch_body: {
		en: 'This link is for a different {brand} account. Sign in as the person who asked your assistant, or ask again from your own account.',
		ar: 'هذا الرابط لحساب آخر على {brand}. سجّل الدخول بالحساب الذي طلب من مساعدك، أو اطلب من جديد من حسابك.',
	},
	switch: { en: 'Sign in as someone else', ar: 'تسجيل الدخول بحساب آخر' },
	signin_title: { en: 'Sign-in didn’t finish', ar: 'لم يكتمل تسجيل الدخول' },
	signin_body: {
		en: 'Sign in to {brand} as the person who asked your assistant, then continue.',
		ar: 'سجّل الدخول إلى {brand} بالحساب الذي طلب من مساعدك، ثم تابع.',
	},
	signin: { en: 'Sign in', ar: 'تسجيل الدخول' },
	unavailable_title: { en: 'Try again in a moment', ar: 'حاول مرة أخرى بعد قليل' },
	unavailable_body: {
		en: 'We couldn’t check who is signed in. Try again in a moment.',
		ar: 'تعذّر التحقق من الحساب المسجّل الدخول. حاول مرة أخرى بعد قليل.',
	},
	retry: { en: 'Try again', ar: 'حاول مرة أخرى' },
	cancelled_title: { en: 'Nothing was connected', ar: 'لم يُربط أي شيء' },
	cancelled_body: {
		en: 'You cancelled, and this link has ended. Ask your assistant again whenever you’re ready.',
		ar: 'ألغيت الطلب وانتهت صلاحية هذا الرابط. اطلب من مساعدك من جديد متى شئت.',
	},
	back: { en: 'Back to {brand}', ar: 'العودة إلى {brand}' },
	help: { en: 'How assistants connect to {brand}', ar: 'كيف يتصل المساعدون {bBrand}' },
	apps: { en: '{brand} apps', ar: 'تطبيقات {brand}' },
	www: { en: 'Website', ar: 'الموقع' },
	videos: { en: 'Videos', ar: 'المرئيات' },
} as const satisfies Record<string, Copy>;

/** One text in the page language, naming this brand. */
export const connectCopy = (key: keyof typeof CONNECT_COPY, lang: Lang, brand: Brand): string => brandText(CONNECT_COPY[key][lang], brand, lang);

/** The HTTP status and data-error of each page (data-error is what tests and support look for). */
export const CONNECT_PAGE_STATUS: Record<ConnectPageKind, { status: number; error?: string }> = {
	continue: { status: 200 },
	gone: { status: 410 },
	mismatch: { status: 403, error: 'identity_mismatch' },
	signin: { status: 403, error: 'login_required' },
	unavailable: { status: 503 },
	cancelled: { status: 200 },
};

/** Lucide 0.487 icons (ISC), as the error family draws them (shared-types ERROR_PAGE_ICONS). */
const ICONS = {
	external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
	gone: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="m14.5 12.5-5 5"/><path d="m9.5 12.5 5 5"/>',
	alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
	session: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>',
	userSwitch: '<path d="M2 21a8 8 0 0 1 13.292-6"/><circle cx="10" cy="8" r="5"/><path d="m16 19 2 2 4-4"/>',
	offline: '<path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>',
	retry: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
	home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
	check: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
	x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
} as const;
type Icon = keyof typeof ICONS;

const BADGE: Record<ConnectPageKind, Icon> = {
	continue: 'external',
	gone: 'gone',
	mismatch: 'alert',
	signin: 'session',
	unavailable: 'offline',
	cancelled: 'check',
};

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function fill(text: string, values: Record<string, string>): string {
	return escapeHtml(text).replace(/\{([a-z]+)\}/g, (whole, name: string) => (values[name] === undefined ? whole : `<bdi>${escapeHtml(values[name])}</bdi>`));
}

/** The same text for <title>: values filled in, everything escaped, no markup. */
function fillPlain(text: string, values: Record<string, string>): string {
	return escapeHtml(text.replace(/\{([a-z]+)\}/g, (whole, name: string) => values[name] ?? whole));
}

const icon = (name: Icon) =>
	`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-icon="${name}">${ICONS[name]}</svg>`;

/** A body's sentences as whole blocks (.ep-s), so a line never ends on the next sentence's first word. */
const sentences = (html: string) =>
	html
		.split(/(?<=[.!?؟])\s+/)
		.map((s) => `<span class="ep-s">${s}</span>`)
		.join(' ');

/** The other sites, on this environment's hosts (as shared-types appUrlsFromIssuer): `auth.<domain>` → `www.<domain>`, `videos.<domain>`. */
export function siteLinks(issuer: string, lang: Lang, brand: Brand): { www: string; videos: string } {
	let base = brand.site;
	try {
		const host = new URL(issuer).host;
		if (host.startsWith('auth.')) base = host.slice('auth.'.length);
	} catch {
		// the brand's production hosts
	}
	return { www: `https://www.${base}/${lang}/`, videos: `https://videos.${base}/${lang}` };
}

export interface ConnectAction {
	label: string;
	icon?: Icon;
	/** A link (GET) */
	href?: string;
	/** A form field set POSTed to /connect */
	post?: Record<string, string>;
	testId: string;
}

export interface ConnectPageOptions {
	brand: Brand;
	kind: ConnectPageKind;
	lang: Lang;
	environment: string;
	issuer: string;
	docsUrl?: string;
	/** This page in the other language */
	otherLangHref: string;
	/** {label} and {host} in the copy */
	values?: Record<string, string>;
	/** The main action, last and filled; the others outlined before it */
	primary: ConnectAction;
	secondary?: ConnectAction[];
}

function actionHtml(a: ConnectAction, variant: 'primary' | 'secondary'): string {
	const cls = `ep-btn ${variant === 'primary' ? 'ep-btn-primary' : 'ep-btn-secondary'}`;
	const inner = `${a.icon ? icon(a.icon) : ''}<span>${escapeHtml(a.label)}</span>`;
	if (a.post) {
		const fields = Object.entries(a.post)
			.map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
			.join('');
		return `<form method="post" action="/connect" class="cn-form">${fields}<button type="submit" class="${cls}" data-testid="${a.testId}">${inner}</button></form>`;
	}
	return `<a href="${escapeHtml(a.href ?? '/')}" class="${cls}" data-testid="${a.testId}">${inner}</a>`;
}

/** The Light/Dark button with both icons; connect-mode.js names it and shows it (it needs script). */
function modeToggle(lang: Lang): string {
	return modeButtonHtml({ lang, dark: false })
		.replace(' aria-label=', ` data-label-dark="${escapeHtml(modeToggleLabel(lang, false))}" data-label-light="${escapeHtml(modeToggleLabel(lang, true))}" hidden aria-label=`)
		.replace('</button>', `${modeIconSvg('sun')}</button>`);
}

export function renderConnectPage(o: ConnectPageOptions): string {
	const { lang, kind, brand } = o;
	const c = (key: keyof typeof CONNECT_COPY) => connectCopy(key, lang, brand);
	const values = o.values ?? {};
	const titleKey = `${kind}_title` as keyof typeof CONNECT_COPY;
	const title = fill(c(titleKey), values);
	const body = fill(c(`${kind}_body` as keyof typeof CONNECT_COPY), values);
	const plainTitle = fillPlain(c(titleKey), values);
	const sites = siteLinks(o.issuer, lang, brand);
	const v = CONNECT_ASSET_VERSION;
	const meta = CONNECT_PAGE_STATUS[kind];
	const actions = [...(o.secondary ?? []).map((a) => actionHtml(a, 'secondary')), actionHtml(o.primary, 'primary')].join('');
	const help = o.docsUrl ? `<p class="ep-help"><a href="${escapeHtml(o.docsUrl)}" data-testid="connect-help">${escapeHtml(c('help'))}</a></p>` : '';
	const apps = (['www', 'videos'] as const)
		.map((id) => `<a href="${escapeHtml(sites[id])}"><img src="/aun-nav/icons/${id}.webp" alt="" width="20" height="20">${escapeHtml(c(id))}</a>`)
		.join('');
	return `<!doctype html>
<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}" data-theme="fawanees" class="fanous-street">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${plainTitle} | ${escapeHtml(brandName(brand, lang))}</title>
<script src="/connect-mode.js?v=${v}"></script>
<link rel="stylesheet" href="/fanous/fawanees.css?v=${v}">
<link rel="stylesheet" href="/fanous/fanous-street.css?v=${v}">
<link rel="stylesheet" href="/aun-nav/aun-nav.css?v=${v}">
<link rel="stylesheet" href="/errors/aun-error-page.css?v=${v}">
<link rel="stylesheet" href="/connect.css?v=${v}">
<link rel="icon" href="${escapeHtml(brand.icons.favicon)}" sizes="any">
</head>
<body>
<header class="aun-header">
  <div class="aun-header-row">
    ${brandHtml({ lang, href: sites.videos, app: c('app'), name: brandName(brand, lang), logoSrc: brand.logo.mark })}
    ${envBadgeHtml(o.environment, lang)}
    <div class="aun-header-primary"></div>
    <div class="aun-header-tools">
      ${langButtonHtml({ lang, href: o.otherLangHref })}
      ${modeToggle(lang)}
    </div>
  </div>
</header>
<main id="main" class="ep" dir="${lang === 'ar' ? 'rtl' : 'ltr'}" lang="${lang}" data-kind="${kind}"${meta.error ? ` data-error="${meta.error}"` : ''}>
  <section class="ep-card" aria-labelledby="ep-title">
    <div class="ep-head">
      <span class="ep-badge" aria-hidden="true">${icon(BADGE[kind])}</span>
      <div class="ep-heading"><h1 class="ep-title" id="ep-title">${title}</h1></div>
      <p class="ep-body">${sentences(body)}</p>
    </div>
    <footer class="ep-foot">
      ${help}
      <div class="ep-actions">${actions}</div>
    </footer>
  </section>
</main>
<footer class="cn-foot">
  <nav class="cn-apps" aria-label="${escapeHtml(c('apps'))}">${apps}</nav>
</footer>
</body>
</html>`;
}
