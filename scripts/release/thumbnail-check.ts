/**
 * Release check: no surface serves a thumbnail that is expired, about to expire
 * while still cached, or that carries a token it must not (2026-11-12 incident:
 * stored signed Bunny URLs turned into 403s; 2026-11-13 audit: www JSON-LD gave
 * crawlers signed URLs).
 *
 *   node --experimental-strip-types --no-warnings scripts/release/thumbnail-check.ts --env stage|production [--strict-stored]
 *
 * Anonymous GETs only. Image URLs are read from structured places (JSON bodies,
 * meta tags, JSON-LD, src/poster attributes), never by scanning page scripts,
 * so a URL split across streamed chunks can't produce a false failure.
 *
 * Fails on:
 *   - expired: any thumbnail whose token `expires` (Bunny) or /priv/<expires> (R2) is in the past;
 *   - playback token on an image: a path-form directory token (bcdn_token) on an image URL;
 *   - signed share image: og:image, twitter:image, oEmbed thumbnail_url, embed posters or
 *     JSON-LD thumbnailUrl that carry a token (crawlers cache them for days);
 *   - share image not a stable share URL: a watch page's og:image / twitter:image is not the web
 *     origin's own unsigned /og/v|c|i/<x>.jpg card (#1442) or /thumb/<id>.jpg;
 *   - share card broken: that card, fetched as a link-preview crawler, is not 200 image/jpeg 1200x630;
 *   - stable share image broken: /thumb/<id>.jpg of a public video is not an image, or an
 *     unknown id is not 404;
 *   - unreachable: a sampled thumbnail answers 403/404;
 *   - signed URL in server-rendered HTML (#1209): the HTML of home, a watch page, a channel (Home
 *     and Videos tabs) and a playlist, RSC payload included, carries a Bunny token or an R2 /priv/
 *     link (server-rendered lists use /thumb), or that HTML may be kept by a shared cache.
 * Signed thumbnails that www or the CMS store (KV feed, D1 snapshots) fail with --strict-stored
 * (or THUMB_CHECK_STRICT_STORED=1), which the release uses; without it they are warnings.
 */
import { pathToFileURL } from 'node:url';
import { withClosedBodies } from './closed-bodies.ts';

export type CheckEnv = 'stage' | 'production';
type Level = 'fail' | 'warn';
export interface Finding {
	level: Level;
	rule: string;
	surface: string;
	detail: string;
}

export function hosts(env: CheckEnv) {
	const s = env === 'production' ? '' : `.${env}`;
	return {
		api: `https://videos.api${s}.alummahnow.net`,
		web: `https://videos${s}.alummahnow.net`,
		www: `https://www${s}.alummahnow.net`,
		cms: `https://cms${s}.alummahnow.net/api/public/v1`,
	};
}

const IMAGE_FILE = /\.(?:jpe?g|png|webp|gif|avif)(?:$|[?#])/i;

/** Token form and expiry (unix seconds) of an image URL; null form when unsigned. */
export function tokenOf(url: string): { form: 'bunny-directory' | 'bunny-file' | 'r2-private' | null; expires: number | null } {
	if (url.includes('bcdn_token=')) {
		const m = /[&?]expires=(\d+)/.exec(url);
		return { form: 'bunny-directory', expires: m ? Number(m[1]) : null };
	}
	try {
		const u = new URL(url);
		if (u.searchParams.has('token') && u.searchParams.has('expires')) return { form: 'bunny-file', expires: Number(u.searchParams.get('expires')) || null };
		const priv = /^\/priv\/(\d{9,})\./.exec(u.pathname);
		if (priv && /(^|\.)media(\.[a-z]+)?\.alummahnow\.net$/.test(u.hostname)) return { form: 'r2-private', expires: Number(priv[1]) };
	} catch {
		/* not a URL */
	}
	return { form: null, expires: null };
}

const IMAGE_KEY = /(thumb|poster|image|preview|cover)/i;

/**
 * Image-looking URLs in a JSON value, by key: only string fields whose key names an image,
 * or that sit under one (thumbnailSizes.hd).
 */
export function jsonImageUrls(node: unknown, out: string[] = [], key = ''): string[] {
	if (typeof node === 'string') {
		if (/^https?:\/\//.test(node) && IMAGE_KEY.test(key)) out.push(node);
	} else if (Array.isArray(node)) {
		for (const v of node) jsonImageUrls(v, out, key);
	} else if (node && typeof node === 'object') {
		// cover: { videoId, thumbnailUrl } keeps its own key; thumbnailSizes: { hd } inherits the parent's
		for (const [k, v] of Object.entries(node)) jsonImageUrls(v, out, IMAGE_KEY.test(k) || !IMAGE_KEY.test(key) ? k : key);
	}
	return out;
}

// &amp; last, so "&amp;lt;" stays "&lt;" (decoded once)
const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** og:image / twitter:image values */
export function metaImages(html: string): string[] {
	const out: string[] = [];
	for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
		if (!/(property|name)=["'](og:image(:secure_url)?|twitter:image)["']/i.test(tag)) continue;
		const m = /content=["']([^"']+)["']/i.exec(tag);
		if (m) out.push(unescapeHtml(m[1]));
	}
	return out;
}

/** thumbnailUrl / image values inside JSON-LD blocks */
export function jsonLdImages(html: string): string[] {
	const out: string[] = [];
	for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
		try {
			const walk = (n: unknown, k = ''): void => {
				if (typeof n === 'string') {
					if (/^(thumbnailUrl|image|contentUrl|thumbnail)$/i.test(k) && /^https?:\/\//.test(n)) out.push(n);
				} else if (Array.isArray(n)) n.forEach((v) => walk(v, k));
				else if (n && typeof n === 'object') for (const [kk, v] of Object.entries(n)) walk(v, kk);
			};
			walk(JSON.parse(m[1]));
		} catch {
			/* not JSON */
		}
	}
	return out;
}

/** <img src>, <video poster>, srcset entries */
export function htmlImages(html: string): string[] {
	const out: string[] = [];
	for (const m of html.matchAll(/\b(?:src|poster)=["']([^"']+)["']/gi)) {
		const u = unescapeHtml(m[1]);
		if (/^https?:\/\//.test(u) && IMAGE_FILE.test(u.split('?')[0] + (u.includes('?') ? '?' : ''))) out.push(u);
		else if (/^https?:\/\//.test(u) && tokenOf(u).form) out.push(u);
	}
	for (const m of html.matchAll(/\bsrcset=["']([^"']+)["']/gi)) {
		for (const part of unescapeHtml(m[1]).split(',')) {
			const u = part.trim().split(/\s+/)[0];
			if (/^https?:\/\//.test(u)) out.push(u);
		}
	}
	return out;
}

/**
 * Judge the image URLs one surface serves.
 * kind: 'api' (fresh per response), 'share' (cached by crawlers), 'stored' (www/CMS store them).
 */
export function judge(surface: string, kind: 'api' | 'share' | 'stored', urls: string[], nowSec: number, strictStored: boolean): Finding[] {
	const findings: Finding[] = [];
	for (const url of new Set(urls)) {
		const { form, expires } = tokenOf(url);
		if (!form) continue;
		const short = url.replace(/(bcdn_token=|token=)[^&]+/g, '$1…').slice(0, 140);
		if (expires !== null && expires <= nowSec) findings.push({ level: 'fail', rule: 'expired', surface, detail: `expired ${Math.round((nowSec - expires) / 60)} min ago: ${short}` });
		if (form === 'bunny-directory' && IMAGE_FILE.test(url)) findings.push({ level: 'fail', rule: 'playback token on an image', surface, detail: short });
		if (kind === 'share') findings.push({ level: 'fail', rule: 'signed share image', surface, detail: short });
		if (kind === 'stored') findings.push({ level: strictStored ? 'fail' : 'warn', rule: 'signed URL stored by www/CMS', surface, detail: short });
	}
	return findings;
}

/**
 * Signed media URLs anywhere in a server-rendered page: markup and the RSC payload (JSON escaped in
 * scripts), so the whole body is scanned. Returned shortened, token values hidden.
 */
const SIGNED_IN_HTML = /(?:https?:\/\/|\/\/)[^"'\s<>\\]*?(?:bcdn_token=[^"'\s<>\\&]*|[?&](?:amp;|\\u0026)?token=[^&"'\\\s]+(?:&|&amp;|\\u0026)expires=\d+|\/priv\/\d{9,}\.[^/"'\s]*)/g;
/** Width and height of a JPEG (its first SOF marker), or null */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
	let i = 2;
	while (i + 9 < bytes.length) {
		if (bytes[i] !== 0xff) { i++; continue; }
		const marker = bytes[i + 1];
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
		const len = (bytes[i + 2] << 8) | bytes[i + 3];
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
		}
		i += 2 + len;
	}
	return null;
}

/**
 * The card version a share card URL may carry (`?v=`): the web's CARD_VERSION
 * (apps/web/src/lib/share-card/layout.ts), an unsigned hash of the pictures the card is made from.
 * It changes the URL when they change, so link previewers fetch the new card (#2561). A test
 * checks that this stays the web's pattern.
 */
export const CARD_VERSION = /^[0-9a-z]{1,13}$/;

/**
 * A stable share image of a watch page (#1442, 2026-11-15): the 1200x630 card `/og/v|c|i/<x>.jpg`
 * or the older `/thumb/<id>.jpg`, both on the web origin itself and unsigned. A card may carry only
 * a version (`v`, video and channel cards) and `lang=ar`, each at most once; nothing else (no
 * token, expiry or other parameter). Returns the kind, or null for anything else (another host,
 * a CDN URL, a signed URL).
 */
export function stableShareKind(url: string, web: string): 'card' | 'thumb' | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.origin !== new URL(web).origin || tokenOf(url).form) return null;
	if (u.search === '' && /^\/thumb\/[A-Za-z0-9_-]+\.jpg$/.test(u.pathname)) return 'thumb';
	const card = /^\/og\/([vci])\/[A-Za-z0-9_-]+\.jpg$/.exec(u.pathname);
	if (!card) return null;
	const keys = [...u.searchParams.keys()];
	if (new Set(keys).size !== keys.length) return null;
	for (const [key, value] of u.searchParams) {
		if (key === 'lang' && value === 'ar') continue;
		if (key === 'v' && card[1] !== 'i' && CARD_VERSION.test(value)) continue;
		return null;
	}
	return 'card';
}

/** The User-Agent the share-card fetch uses: a real link-preview crawler, as WhatsApp/Facebook fetch it */
export const CRAWLER_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

export function signedUrlsInHtml(html: string): string[] {
	return [...new Set([...html.matchAll(SIGNED_IN_HTML)].map((m) => m[0].replace(/(bcdn_token=|token=)[^&\\]+/g, '$1…').replace(/\/priv\/(\d+)\.[^/]*/, '/priv/$1.…').slice(0, 140)))];
}

/** A server-rendered page may only be kept by the browser that asked (its data is per viewer and signed links expire) */
export function sharedCacheable(cacheControl: string | null): boolean {
	const cc = (cacheControl ?? '').toLowerCase();
	if (/\bno-store\b|\bprivate\b/.test(cc)) return false;
	return /\bpublic\b|s-maxage=\d*[1-9]|max-age=\d*[1-9]/.test(cc);
}

interface Deps {
	fetch: typeof fetch;
	now: () => number;
}

async function text(deps: Deps, url: string, accept: string): Promise<{ status: number; body: string; type: string; cacheControl: string | null }> {
	for (let attempt = 1; ; attempt++) {
		try {
			const res = await deps.fetch(url, { headers: { Accept: accept, 'User-Agent': 'aun-release-thumbnail-check' }, redirect: 'follow' });
			if (res.status >= 500 && attempt < 3) continue;
			return { status: res.status, body: await res.text(), type: res.headers.get('content-type') ?? '', cacheControl: res.headers.get('cache-control') };
		} catch (error) {
			if (attempt >= 3) return { status: 0, body: String(error), type: '', cacheControl: null };
		}
	}
}

function itemsOf(d: unknown): Record<string, unknown>[] {
	if (Array.isArray(d)) return d as Record<string, unknown>[];
	if (d && typeof d === 'object') {
		for (const k of ['data', 'result', 'videos', 'items', 'results', 'videoItems']) {
			const v = (d as Record<string, unknown>)[k];
			const r = itemsOf(v);
			if (r.length) return r;
		}
	}
	return [];
}

export async function thumbnailCheck(env: CheckEnv, deps: Deps, opts: { strictStored: boolean }): Promise<{ findings: Finding[]; checked: string[] }> {
	return withClosedBodies(deps.fetch, (fetch) => checkSurfaces(env, { ...deps, fetch }, opts));
}

async function checkSurfaces(env: CheckEnv, deps: Deps, opts: { strictStored: boolean }): Promise<{ findings: Finding[]; checked: string[] }> {
	const h = hosts(env);
	const findings: Finding[] = [];
	const checked: string[] = [];
	const now = () => Math.floor(deps.now() / 1000);
	const apiUrls: string[] = [];

	const json = async (surface: string, url: string, kind: 'api' | 'stored') => {
		const r = await text(deps, url, 'application/json');
		checked.push(surface);
		if (r.status !== 200) {
			findings.push({ level: kind === 'stored' ? 'warn' : 'fail', rule: 'surface unavailable', surface, detail: `HTTP ${r.status}` });
			return null;
		}
		let body: unknown;
		try {
			body = JSON.parse(r.body);
		} catch {
			findings.push({ level: 'fail', rule: 'surface unavailable', surface, detail: 'not JSON' });
			return null;
		}
		const urls = jsonImageUrls(body);
		if (kind === 'api') apiUrls.push(...urls);
		findings.push(...judge(surface, kind, urls, now(), opts.strictStored));
		return body;
	};

	// Videos API (signed per response)
	const list = await json('api /api/videos', `${h.api}/api/videos?limit=50`, 'api');
	const videos = itemsOf(list).filter((v) => typeof v.id === 'string' && v.isPublic !== false);
	const ids = videos.map((v) => v.id as string).slice(0, 4);
	for (const id of ids) await json(`api /api/videos/${id.slice(0, 8)}`, `${h.api}/api/videos/${id}`, 'api');
	for (const p of ['/api/videos/sections/recent', '/api/shorts', '/api/trending', '/api/search?q=a']) await json(`api ${p}`, `${h.api}${p}`, 'api');
	const playlists = itemsOf(await json('api /api/playlists', `${h.api}/api/playlists?limit=5`, 'api'));
	const playlistId = playlists.find((p) => typeof p.id === 'string')?.id as string | undefined;
	if (playlistId) await json('api playlist', `${h.api}/api/playlists/${playlistId}?includeVideos=true`, 'api');

	// Share surfaces on the videos web app
	const cardsChecked = new Set<string>();
	for (const id of ids.slice(0, 2)) {
		const watch = await text(deps, `${h.web}/en/video/${id}`, 'text/html');
		checked.push(`web watch ${id.slice(0, 8)}`);
		const meta = metaImages(watch.body);
		findings.push(...judge(`web watch ${id.slice(0, 8)} meta`, 'share', meta, now(), opts.strictStored));
		for (const m of meta) {
			const kind = stableShareKind(m, h.web);
			if (!kind) {
				findings.push({ level: 'fail', rule: 'share image not a stable share URL', surface: `web watch ${id.slice(0, 8)}`, detail: m.slice(0, 120) });
				continue;
			}
			if (kind !== 'card' || cardsChecked.has(m)) continue;
			cardsChecked.add(m);
			// The card must really be what crawlers get: 200, a JPEG, 1200x630
			const card = await deps.fetch(m, { headers: { 'User-Agent': CRAWLER_UA } }).catch(() => null);
			checked.push(`share card ${new URL(m).pathname.slice(0, 24)}`);
			const ctype = card?.headers.get('content-type') ?? '';
			const size = card && card.status === 200 ? jpegSize(new Uint8Array(await card.arrayBuffer())) : null;
			if (!card || card.status !== 200 || !ctype.startsWith('image/jpeg') || !size || size.width !== 1200 || size.height !== 630) {
				findings.push({ level: 'fail', rule: 'share card broken', surface: `web watch ${id.slice(0, 8)}`, detail: `${m.slice(0, 100)}: HTTP ${card?.status ?? 0} ${ctype} ${size ? `${size.width}x${size.height}` : 'not a JPEG'}` });
			}
		}
		const oembed = await json(`oembed ${id.slice(0, 8)}`, `${h.web}/oembed?url=${encodeURIComponent(`${h.web}/en/video/${id}`)}`, 'api');
		const tu = (oembed as { thumbnail_url?: string } | null)?.thumbnail_url;
		if (tu) findings.push(...judge(`oembed ${id.slice(0, 8)}`, 'share', [tu], now(), opts.strictStored));
		const embed = await text(deps, `${h.web}/embed/v/${id}`, 'text/html');
		checked.push(`embed ${id.slice(0, 8)}`);
		findings.push(...judge(`embed ${id.slice(0, 8)} poster`, 'share', htmlImages(embed.body), now(), opts.strictStored));
		const thumb = await deps.fetch(`${h.web}/thumb/${id}.jpg`, { headers: { 'User-Agent': 'aun-release-thumbnail-check' } }).catch(() => null);
		checked.push(`thumb ${id.slice(0, 8)}`);
		const type = thumb?.headers.get('content-type') ?? '';
		if (!thumb || thumb.status !== 200 || !type.startsWith('image/')) findings.push({ level: 'fail', rule: 'stable share image broken', surface: `/thumb/${id.slice(0, 8)}`, detail: `HTTP ${thumb?.status ?? 0} ${type}` });
	}
	const unknown = await deps.fetch(`${h.web}/thumb/00000000-0000-4000-8000-000000000000.jpg`, { headers: { 'User-Agent': 'aun-release-thumbnail-check' } }).catch(() => null);
	checked.push('thumb unknown id');
	if (unknown?.status !== 404) findings.push({ level: 'fail', rule: 'stable share image leaks or errors', surface: '/thumb unknown id', detail: `HTTP ${unknown?.status ?? 0} (want 404)` });

	// Server-rendered pages (AUN-SEO phase 4, #1209): no signed media URL in the HTML or its RSC payload,
	// and never kept by a shared cache. A public video, its channel and a public playlist from the API above.
	const channelId = videos.find((v) => typeof v.channelId === 'string' && v.channelId)?.channelId as string | undefined;
	const ssrPages = [
		'/en',
		'/ar',
		...ids.slice(0, 1).map((id) => `/en/video/${id}`),
		...(channelId ? [`/en/channels/${channelId}`, `/en/channels/${channelId}?tab=videos`] : []),
		...(playlistId ? [`/en/playlist/${playlistId}`] : []),
	];
	for (const path of ssrPages) {
		const page = await text(deps, `${h.web}${path}`, 'text/html');
		const surface = `web SSR ${path.replace(/[0-9a-f-]{36}/, (m) => m.slice(0, 8))}`;
		checked.push(surface);
		if (page.status !== 200) {
			findings.push({ level: 'fail', rule: 'surface unavailable', surface, detail: `HTTP ${page.status}` });
			continue;
		}
		for (const u of signedUrlsInHtml(page.body)) findings.push({ level: 'fail', rule: 'signed URL in server-rendered HTML', surface, detail: u });
		if (sharedCacheable(page.cacheControl)) findings.push({ level: 'fail', rule: 'server-rendered HTML cacheable by shared caches', surface, detail: `Cache-Control: ${page.cacheControl}` });
	}

	// www and the CMS store and cache what the API returned
	for (const path of ['/en', '/en/videos', '/ar/videos']) {
		const page = await text(deps, `${h.www}${path}`, 'text/html');
		checked.push(`www ${path}`);
		if (page.status !== 200) {
			findings.push({ level: 'warn', rule: 'surface unavailable', surface: `www ${path}`, detail: `HTTP ${page.status}` });
			continue;
		}
		findings.push(...judge(`www ${path} JSON-LD`, 'share', jsonLdImages(page.body), now(), opts.strictStored).map((f) => (opts.strictStored || f.rule !== 'signed share image' ? f : { ...f, level: 'warn' as Level })));
		findings.push(...judge(`www ${path} meta`, 'share', metaImages(page.body), now(), opts.strictStored));
		findings.push(...judge(`www ${path} images`, 'stored', htmlImages(page.body), now(), opts.strictStored));
	}
	for (const path of ['/timeline?locale=en', '/home?locale=en']) await json(`cms ${path.split('?')[0]}`, `${h.cms}${path}`, 'stored');

	// A sample of thumbnails must load (Bunny 403 on a fresh token would be a real bug)
	const hostOf = (u: string) => {
		try {
			return new URL(u).hostname;
		} catch {
			return '';
		}
	};
	const ourImageHost = (host: string) => host.endsWith('.b-cdn.net') || /^(media|images)(\.[a-z]+)?\.alummahnow\.net$/.test(host);
	const sample = [...new Set(apiUrls)].filter((u) => tokenOf(u).form || ourImageHost(hostOf(u))).slice(0, 10);
	for (const u of sample) {
		const r = await deps.fetch(u, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'aun-release-thumbnail-check' } }).catch(() => null);
		if (!r || r.status === 403 || r.status === 404) findings.push({ level: 'fail', rule: 'thumbnail unreachable', surface: 'api sample', detail: `HTTP ${r?.status ?? 0}: ${u.replace(/(bcdn_token=|token=)[^&]+/g, '$1…').slice(0, 120)}` });
	}
	checked.push(`${sample.length} sampled thumbnails`);
	return { findings, checked };
}

async function main(argv: string[]): Promise<void> {
	const env = argv[argv.indexOf('--env') + 1] as CheckEnv;
	if (env !== 'stage' && env !== 'production') {
		process.stderr.write('usage: thumbnail-check.ts --env stage|production [--strict-stored]\n');
		process.exit(2);
	}
	const strictStored = argv.includes('--strict-stored') || process.env.THUMB_CHECK_STRICT_STORED === '1';
	const { findings, checked } = await thumbnailCheck(env, { fetch, now: () => Date.now() }, { strictStored });
	const fails = findings.filter((f) => f.level === 'fail');
	const warns = findings.filter((f) => f.level === 'warn');
	const lines = [`### Thumbnail check (${env}): ${fails.length ? 'FAILED' : 'passed'}`, `${checked.length} surfaces checked; ${fails.length} failures, ${warns.length} warnings.`, ''];
	for (const f of [...fails, ...warns]) lines.push(`- **${f.level}** ${f.rule} — ${f.surface}: ${f.detail}`);
	const out = lines.join('\n');
	process.stdout.write(out + '\n');
	if (process.env.GITHUB_STEP_SUMMARY) {
		const { appendFileSync } = await import('node:fs');
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + '\n');
	}
	if (fails.length) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	main(process.argv.slice(2)).catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
