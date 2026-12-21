/**
 * Reading a source's new items (wiki TOOLS-ADMIN TA-9, "Social import"). Each network through its
 * public API or feed, never a web page:
 *
 *   rss       the feed (RSS 2.0, Atom; podcast enclosures): a video enclosure → video; otherwise in
 *             summary_link mode an image enclosure → image else a summary + link card, and in full_post
 *             mode a full PostV2 article (markdown + re-hosted images) with a link back in importedFrom
 *   bluesky   app.bsky.feed.getAuthorFeed (posts without replies; reposts left out): images, link cards,
 *             videos (the blob from the account's server)
 *   mastodon  /api/v1/accounts/lookup, then the account's statuses without replies and boosts
 *   youtube   the channel's public feed: each new video waits for its file from the owner's Takeout
 *             export (the app matches it by video id, TA-13); YouTube's terms forbid downloading
 *   telegram  nothing to fetch: the bot's webhook records channel posts as they come (telegram.ts)
 *
 * Every URL fetched passes the link preview's public-address check (lib/link-preview.ts checkUrl).
 */
import { IMPORT_MAX_VIDEO_BYTES, POST_LIMITS, plainText, type ImportItemKind, type ImportItemNote, type ImportRssMode, type ImportSourceNetwork } from '@al-ummah/shared-types';
import { checkUrl, readLimited, safeFetch, PreviewError } from '../link-preview';
import { sourceErrorFromPreview } from './errors';
import { BSKY_RESOLVER } from '../social/adapters/bluesky';
import { SourceError } from './store';

/** Items read in one fetch at most (older ones on the first sync are left out). */
export const FETCH_LIMIT = 50;
const FEED_MAX_BYTES = 4 * 1024 * 1024;
const JSON_MAX_BYTES = 2 * 1024 * 1024;

export interface FetchedImage {
	url: string;
	alt?: string | null;
}

export interface FetchedVideo {
	url: string;
	bytes?: number | null;
	mimeType?: string | null;
}

export interface FetchedArticle {
	title: string;
	excerpt: string | null;
	/** Markdown with `[[AUN_IMG_N]]` placeholders for inline images to re-host before publishing. */
	markdown: string;
	inlineImages: FetchedImage[];
	coverImage: FetchedImage | null;
}

/** One item as read from the network, kept as the item's payload until it is posted. */
export interface FetchedItem {
	itemId: string;
	url: string | null;
	postedAt: number | null;
	title?: string | null;
	text: string;
	images: FetchedImage[];
	link: { url: string; title?: string | null; description?: string | null; image?: string | null } | null;
	video: FetchedVideo | null;
	article?: FetchedArticle | null;
	/** Not imported, and why */
	skip?: ImportItemNote;
	/** Waits for its file from the owner, and why */
	awaiting?: ImportItemNote;
}

export interface FetchResult {
	items: FetchedItem[];
	/** The newest point read, for the next fetch (null: unchanged) */
	cursor: string | null;
}

export function itemKind(item: FetchedItem): ImportItemKind | null {
	if (item.video) return 'video';
	if (item.article) return 'article';
	if (item.images.length) return 'image';
	if (item.link) return 'link';
	return item.text.trim() ? 'text' : null;
}

// --- text --------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] === '#') {
			const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
		}
		return ENTITIES[e.toLowerCase()] ?? m;
	});
}

/** Longest HTML read from one item (a post is far shorter), and the script/style passes over it. */
const HTML_MAX_CHARS = 200_000;
const SCRIPT_PASSES = 5;

/** One pass: the text with every whole <script>…</script> and <style>…</style> block cut out. */
function withoutBlocks(text: string): string {
	const block = /<(script|style)\b[\s\S]*?<\/\1\s*>/gi;
	let kept = '';
	let from = 0;
	for (let m = block.exec(text); m; m = block.exec(text)) {
		kept += text.slice(from, m.index);
		from = m.index + m[0].length;
	}
	return kept + text.slice(from);
}

/**
 * Every tag ("<…>") cut out in one walk, and a "<" with no ">" after it dropped: the result holds no "<" at all,
 * so nothing in it can open an element (only escaped ones, &lt;, become text later).
 */
function withoutTags(text: string): string {
	let kept = '';
	let from = 0;
	for (let open = text.indexOf('<'); open >= 0; open = text.indexOf('<', from)) {
		kept += text.slice(from, open);
		const close = text.indexOf('>', open + 1);
		from = close < 0 ? open + 1 : close + 1;
	}
	return kept + text.slice(from);
}

/** Drops HTML comments ("<!--…-->") in one linear walk; an unclosed comment drops to the end. */
function withoutComments(text: string): string {
	let kept = '';
	let from = 0;
	for (let open = text.indexOf('<!--'); open >= 0; open = text.indexOf('<!--', from)) {
		kept += text.slice(from, open);
		const close = text.indexOf('-->', open + 4);
		if (close < 0) return kept;
		from = close + 3;
	}
	return kept + text.slice(from);
}

/** Caps input, unwraps CDATA, drops comments, and strips <script>/<style> blocks across multiple passes. */
function stripUnsafeBlocks(html: string): string {
	let text = withoutComments(html.slice(0, HTML_MAX_CHARS).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
	// Repeated, so a block hidden inside another ("<scr<script>…</script>ipt>") goes too; a few passes at most, and
	// whatever still opens a block after them is dropped to the end
	for (let pass = 0, before = ''; before !== text; pass++) {
		if (pass === SCRIPT_PASSES) {
			const open = text.search(/<(script|style)\b/i);
			if (open >= 0) text = text.slice(0, open);
			break;
		}
		before = text;
		text = withoutBlocks(text);
	}
	return text;
}

/** HTML (a feed's description, a Mastodon status) as plain text: paragraphs and line breaks kept. */
export function htmlToText(html: string): string {
	const text = withoutTags(stripUnsafeBlocks(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|blockquote)\s*>/gi, '\n\n'));
	return decodeEntities(text)
		.replace(/[ \t\f\v\u00a0]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const IMG_PLACEHOLDER = /\[\[AUN_IMG_\d+\]\]/;
const SUMMARY_MAX_CHARS = 600;

function cutWord(s: string, max: number): string {
	if (s.length <= max) return s;
	const head = s.slice(0, max - 1);
	const space = head.lastIndexOf(' ');
	return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}\u2026`;
}

const HEADING_TAGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'figure', 'figcaption', 'tr', 'pre']);

/**
 * HTML (a blog post's content:encoded / content) as safe PostV2 Markdown matching PostMarkdown.tsx
 * (headings, paragraphs, lists, blockquotes, links, bold/italic, inline code, and `[[AUN_IMG_N]]`
 * placeholders for inline https images to be re-hosted before publishing).
 *
 * Uses a single linear walk over `<…>` tokens (no tag-matching regexes), decoding HTML entities once
 * per text run so escaped text like `&amp;lt;b&amp;gt;` stays literal and malformed tags cannot sneak through.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): { markdown: string; inlineImages: FetchedImage[] } {
	const input = stripUnsafeBlocks(html);
	const inlineImages: FetchedImage[] = [];
	const seen = new Map<string, number>();

	let out = '';
	const stack: Array<{ tag: string; buf: string; url?: string | null; level?: number }> = [];
	const listStack: Array<{ ordered: boolean; count: number }> = [];

	const emit = (chunk: string) => {
		if (stack.length) stack[stack.length - 1]!.buf += chunk;
		else out += chunk;
	};

	const closeInline = (entry: { tag: string; buf: string; url?: string | null; level?: number }) => {
		const raw = entry.buf;
		if (entry.tag === 'a') {
			if (IMG_PLACEHOLDER.test(raw)) {
				emit(raw);
				return;
			}
			const label = raw.replace(/[\r\n\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
			if (!label) return;
			if (!entry.url || /\s/.test(entry.url)) {
				emit(label);
				return;
			}
			const safeMdUrl = entry.url.replace(/\(/g, '%28').replace(/\)/g, '%29');
			emit(`[${label}](${safeMdUrl})`);
			return;
		}
		if (entry.tag === 'code') {
			const s = raw.replace(/[`\r\n]+/g, ' ').trim();
			if (s) emit(`\`${s}\``);
			return;
		}
		if (entry.tag === 'strong') {
			if (IMG_PLACEHOLDER.test(raw)) {
				emit(raw);
				return;
			}
			const s = raw.replace(/[*_\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
			if (s) emit(`**${s}**`);
			return;
		}
		if (entry.tag === 'em') {
			if (IMG_PLACEHOLDER.test(raw)) {
				emit(raw);
				return;
			}
			const s = raw.replace(/[*_\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
			if (s) emit(`*${s}*`);
			return;
		}
		if (entry.tag === 'heading') {
			const s = raw.replace(/\s+/g, ' ').trim();
			if (s) emit(`\n\n${'#'.repeat(entry.level ?? 2)} ${s}\n\n`);
			return;
		}
		if (entry.tag === 'blockquote') {
			const lines = raw
				.split('\n')
				.map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
				.filter(Boolean);
			if (lines.length) emit(`\n\n${lines.map((l) => `> ${l}`).join('\n')}\n\n`);
			return;
		}
		if (entry.tag === 'li') {
			const s = raw.replace(/\s+/g, ' ').trim();
			if (s) {
				const top = listStack[listStack.length - 1];
				const prefix = top?.ordered ? `${++top.count}. ` : '- ';
				emit(`${prefix}${s}\n`);
			}
		}
	};

	const popTag = (tag: string) => {
		for (let i = stack.length - 1; i >= 0; i--) {
			if (stack[i]!.tag === tag) {
				while (stack.length > i) closeInline(stack.pop()!);
				return;
			}
		}
	};

	let pos = 0;
	while (pos < input.length) {
		const open = input.indexOf('<', pos);
		if (open < 0) {
			emit(decodeEntities(input.slice(pos)));
			break;
		}
		if (open > pos) emit(decodeEntities(input.slice(pos, open)));
		const close = input.indexOf('>', open + 1);
		if (close < 0) break;
		const token = input.slice(open + 1, close).trim();
		pos = close + 1;
		if (!token || token.startsWith('!')) continue;

		const closing = token.startsWith('/');
		const bodyToken = closing ? token.slice(1).trim() : token;
		const nameMatch = /^[a-z0-9:-]+/i.exec(bodyToken);
		if (!nameMatch) continue;
		const name = nameMatch[0].toLowerCase();

		if (name === 'br') {
			emit('\n');
			continue;
		}
		if (!closing && name === 'img') {
			const a = attrs(`<${token}>`);
			const url = safeUrl(a.src, baseUrl);
			if (!url || !/^https:\/\//i.test(url)) continue;
			let idx = seen.get(url);
			if (idx === undefined) {
				if (inlineImages.length >= POST_LIMITS.images) continue;
				idx = inlineImages.length;
				seen.set(url, idx);
				const alt = (a.alt ?? '').replace(/[\r\n\[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, POST_LIMITS.alt) || null;
				inlineImages.push({ url, alt });
			}
			emit(`\n\n[[AUN_IMG_${idx}]]\n\n`);
			continue;
		}
		if (name in HEADING_TAGS) {
			if (!closing) stack.push({ tag: 'heading', buf: '', level: HEADING_TAGS[name] });
			else popTag('heading');
			continue;
		}
		if (name === 'blockquote') {
			if (!closing) stack.push({ tag: 'blockquote', buf: '' });
			else popTag('blockquote');
			continue;
		}
		if (name === 'ol' || name === 'ul') {
			if (!closing) {
				emit('\n\n');
				listStack.push({ ordered: name === 'ol', count: 0 });
			} else {
				popTag('li');
				if (listStack.length) listStack.pop();
				emit('\n\n');
			}
			continue;
		}
		if (name === 'li') {
			if (!closing) {
				popTag('li');
				stack.push({ tag: 'li', buf: '' });
			} else {
				popTag('li');
			}
			continue;
		}
		if (name === 'a') {
			if (!closing) {
				const a = attrs(`<${token}>`);
				stack.push({ tag: 'a', buf: '', url: safeUrl(a.href, baseUrl) });
			} else {
				popTag('a');
			}
			continue;
		}
		if (name === 'code') {
			if (!closing) stack.push({ tag: 'code', buf: '' });
			else popTag('code');
			continue;
		}
		if (name === 'strong' || name === 'b') {
			if (!closing) stack.push({ tag: 'strong', buf: '' });
			else popTag('strong');
			continue;
		}
		if (name === 'em' || name === 'i') {
			if (!closing) stack.push({ tag: 'em', buf: '' });
			else popTag('em');
			continue;
		}
		if (closing && BLOCK_TAGS.has(name)) {
			emit(stack.some((s) => s.tag === 'blockquote') ? '\n' : '\n\n');
		}
	}

	while (stack.length) closeInline(stack.pop()!);

	const markdown = out
		.replace(/[ \t\f\v\u00a0]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
		.slice(0, POST_LIMITS.articleBody);

	return { markdown, inlineImages };
}

/** First public https <img src> inside an HTML snippet, for summary link-card thumbnails when media:thumbnail is absent. */
function firstHtmlImage(html: string, baseUrl?: string): string | null {
	const input = stripUnsafeBlocks(html);
	let pos = 0;
	while (pos < input.length) {
		const open = input.indexOf('<', pos);
		if (open < 0) break;
		const close = input.indexOf('>', open + 1);
		if (close < 0) break;
		const token = input.slice(open + 1, close).trim();
		pos = close + 1;
		if (/^img(?:\s|$|\/)/i.test(token)) {
			const url = safeUrl(attrs(`<${token}>`).src, baseUrl);
			if (url && /^https:\/\//i.test(url)) return url;
		}
	}
	return null;
}

const toMs = (value: string | null | undefined): number | null => {
	if (!value) return null;
	const t = Date.parse(value);
	return Number.isFinite(t) ? t : null;
};

const safeUrl = (raw: string | null | undefined, base?: string): string | null => {
	if (!raw) return null;
	try {
		return checkUrl(base ? new URL(raw, base).toString() : raw).toString();
	} catch {
		return null;
	}
};

async function getText(url: string, accept: string, max: number, f: typeof fetch): Promise<string> {
	try {
		const res = await safeFetch(url, accept, f);
		return new TextDecoder().decode(await readLimited(res, max, true));
	} catch (error) {
		if (error instanceof PreviewError) throw sourceErrorFromPreview(error);
		throw error;
	}
}

async function getJson<T>(url: string, f: typeof fetch): Promise<T> {
	const text = await getText(url, 'application/json', JSON_MAX_BYTES, f);
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new SourceError(502, 'source_bad_response', 'The source answered with something that is not JSON');
	}
}

// --- RSS and Atom -----------------------------------------------------------------------------

const tag = (xml: string, name: string): string | null => {
	const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
	return m ? m[1]!.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1').trim() : null;
};

const attrs = (tagText: string): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const m of tagText.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]!.toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? '');
	return out;
};

const selfClosing = (xml: string, name: string): Array<Record<string, string>> => [...xml.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map((m) => attrs(m[0]));

/** Parses an RSS 2.0 or Atom feed (no namespaces needed beyond media: and the podcast enclosure). */
export function parseFeed(xml: string, feedUrl: string, mode: ImportRssMode = 'summary_link'): FetchedItem[] {
	const atom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
	const blocks = [...xml.matchAll(atom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi)].map((m) => m[0]);
	const items: FetchedItem[] = [];
	for (const block of blocks) {
		const title = htmlToText(tag(block, 'title') ?? '');
		let link: string | null;
		if (atom) {
			const links = selfClosing(block, 'link');
			link = safeUrl((links.find((l) => !l.rel || l.rel === 'alternate') ?? links[0])?.href, feedUrl);
		} else {
			link = safeUrl(decodeEntities(tag(block, 'link') ?? ''), feedUrl);
		}
		const id = decodeEntities(tag(block, atom ? 'id' : 'guid') ?? '') || link || '';
		if (!id) continue;
		const rawFull = tag(block, 'content:encoded') ?? tag(block, 'content');
		const rawSummary = tag(block, 'description') ?? tag(block, 'summary');
		const postedAt = toMs(tag(block, 'pubDate') ?? tag(block, 'published') ?? tag(block, 'updated') ?? tag(block, 'dc:date'));
		// Enclosures (RSS, podcasts), Atom enclosure links and Media RSS
		const media = [
			...selfClosing(block, 'enclosure').map((e) => ({ url: e.url, type: e.type, length: e.length })),
			...selfClosing(block, 'link').filter((l) => l.rel === 'enclosure').map((l) => ({ url: l.href, type: l.type, length: l.length })),
			...selfClosing(block, 'media:content').map((m) => ({ url: m.url, type: m.type ?? (m.medium === 'video' ? 'video/mp4' : m.medium === 'image' ? 'image/jpeg' : ''), length: m.filesize })),
		].filter((m) => !!m.url);
		const videoEnc = media.find((m) => (m.type ?? '').startsWith('video/'));
		const images = media.filter((m) => (m.type ?? '').startsWith('image/')).map((m) => safeUrl(m.url, feedUrl)).filter((u): u is string => !!u);
		const thumb = safeUrl(selfClosing(block, 'media:thumbnail')[0]?.url, feedUrl);
		const videoUrl = videoEnc ? safeUrl(videoEnc.url, feedUrl) : null;
		const bytes = videoEnc?.length ? Number(videoEnc.length) || null : null;

		if (mode === 'full_post' && !videoUrl) {
			const rawHtml = rawFull ?? rawSummary ?? '';
			const { markdown, inlineImages } = htmlToMarkdown(rawHtml, link ?? feedUrl);
			const coverUrl = thumb ?? images[0] ?? null;
			if (markdown) {
				const bodyPlain = plainText(markdown.replace(/\[\[AUN_IMG_\d+\]\]/g, ''));
				const fallbackTitle = bodyPlain.split('\n').find((l) => l.trim()) ?? (link ? new URL(link).hostname.replace(/^www\./, '') : '');
				const articleTitle = cutWord((title || fallbackTitle || 'Article').trim(), POST_LIMITS.title);
				const summaryPlain = rawFull && rawSummary ? htmlToText(rawSummary) : bodyPlain;
				const excerpt = summaryPlain ? cutWord(summaryPlain.replace(/\s+/g, ' ').trim(), POST_LIMITS.excerpt) : null;
				const item: FetchedItem = {
					itemId: id.slice(0, 500),
					url: link,
					postedAt,
					title: articleTitle,
					text: articleTitle,
					images: [],
					link: null,
					video: null,
					article: {
						title: articleTitle,
						excerpt,
						markdown,
						inlineImages,
						coverImage: coverUrl ? { url: coverUrl, alt: articleTitle } : null,
					},
				};
				if (!itemKind(item)) item.skip = 'empty';
				items.push(item);
				continue;
			}
		}

		// summary_link mode (or video / photo-only / link-only fallback in full_post mode)
		const body = htmlToText((mode === 'summary_link' ? (rawSummary ?? rawFull) : (rawFull ?? rawSummary)) ?? '');
		// A link post shows the title on its card, so the text is the summary alone (never the title twice)
		const linkCard = !videoUrl && !images.length && !!link;
		const summaryText = linkCard ? cutWord(body, SUMMARY_MAX_CHARS) : [title, body].filter(Boolean).join('\n\n').slice(0, 5000);
		const linkImage = linkCard ? (thumb ?? firstHtmlImage(rawSummary ?? rawFull ?? '', link ?? feedUrl)) : null;
		const item: FetchedItem = {
			itemId: id.slice(0, 500),
			url: link,
			postedAt,
			title: title || null,
			text: summaryText,
			images: videoUrl ? [] : [...new Set(images)].slice(0, 10).map((url) => ({ url })),
			link: linkCard ? { url: link, title: title || null, description: null, image: linkImage } : null,
			video: videoUrl ? { url: videoUrl, bytes, mimeType: videoEnc!.type ?? null } : null,
		};
		if (item.video?.bytes && item.video.bytes > IMPORT_MAX_VIDEO_BYTES) item.awaiting = 'too_large';
		if (!itemKind(item)) item.skip = 'empty';
		items.push(item);
	}
	return items.sort((a, b) => (b.postedAt ?? 0) - (a.postedAt ?? 0)).slice(0, FETCH_LIMIT);
}

async function fetchRss(address: string, f: typeof fetch, mode: ImportRssMode = 'summary_link'): Promise<FetchResult> {
	const xml = await getText(address, 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8', FEED_MAX_BYTES, f);
	if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new SourceError(502, 'source_not_a_feed', 'The address is not an RSS or Atom feed');
	const items = parseFeed(xml, address, mode);
	return { items, cursor: items[0]?.postedAt ? String(items[0].postedAt) : null };
}

// --- Bluesky ------------------------------------------------------------------------------------

interface BskyImage {
	fullsize?: string;
	alt?: string;
}
interface BskyEmbedView {
	$type?: string;
	images?: BskyImage[];
	external?: { uri?: string; title?: string; description?: string; thumb?: string };
	cid?: string;
	playlist?: string;
	media?: BskyEmbedView;
}
interface BskyFeedItem {
	post: { uri: string; cid: string; author: { did: string; handle: string }; record: { text?: string; createdAt?: string; embed?: { video?: { ref?: { $link?: string }; size?: number; mimeType?: string }; media?: { video?: { ref?: { $link?: string }; size?: number; mimeType?: string } } } }; embed?: BskyEmbedView; indexedAt?: string };
	reason?: { $type?: string };
	reply?: unknown;
}

/** The account's server, from its DID document (video blobs are read there). */
async function blueskyPds(did: string, f: typeof fetch): Promise<string | null> {
	try {
		const doc = did.startsWith('did:plc:')
			? await getJson<{ service?: Array<{ id: string; serviceEndpoint: string }> }>(`https://plc.directory/${encodeURIComponent(did)}`, f)
			: await getJson<{ service?: Array<{ id: string; serviceEndpoint: string }> }>(`https://${did.slice(8)}/.well-known/did.json`, f);
		const s = (doc.service ?? []).find((x) => x.id.endsWith('#atproto_pds'));
		return s ? safeUrl(s.serviceEndpoint)?.replace(/\/$/, '') ?? null : null;
	} catch {
		return null;
	}
}

/** A handle as its DID (the stored address is the DID, so a renamed handle keeps importing). */
export async function resolveBlueskyAddress(address: string, f: typeof fetch): Promise<string> {
	if (address.startsWith('did:')) return address;
	const out = await getJson<{ did?: string }>(`${BSKY_RESOLVER}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(address)}`, f);
	if (!out.did) throw new SourceError(422, 'source_not_found', 'No Bluesky account has that handle');
	return out.did;
}

export function blueskyPostUrl(handle: string, uri: string): string {
	return `https://bsky.app/profile/${handle}/post/${uri.split('/').pop()}`;
}

async function fetchBluesky(address: string, cursor: string | null, f: typeof fetch): Promise<FetchResult> {
	const did = await resolveBlueskyAddress(address, f);
	const feed = await getJson<{ feed?: BskyFeedItem[] }>(`${BSKY_RESOLVER}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(did)}&filter=posts_no_replies&limit=${FETCH_LIMIT}`, f);
	const since = cursor ? Number(cursor) : 0;
	let pds: string | null | undefined;
	const items: FetchedItem[] = [];
	for (const entry of feed.feed ?? []) {
		const p = entry.post;
		const postedAt = toMs(p.record?.createdAt) ?? toMs(p.indexedAt);
		if (since && postedAt && postedAt <= since) continue;
		const item: FetchedItem = { itemId: p.uri, url: blueskyPostUrl(p.author.handle, p.uri), postedAt, text: (p.record?.text ?? '').slice(0, 5000), images: [], link: null, video: null };
		// Reposts are someone else's post; replies are left out by the filter
		if (entry.reason?.$type?.includes('reasonRepost') || p.author.did !== did) {
			item.skip = 'reply_or_repost';
			items.push(item);
			continue;
		}
		const view = p.embed?.media ?? p.embed;
		// Every URL from the network is checked like a feed's (public http(s) only), never trusted as given
		if (view?.images?.length) item.images = view.images.map((i) => ({ url: safeUrl(i.fullsize), alt: i.alt ?? null })).filter((i): i is { url: string; alt: string | null } => !!i.url).slice(0, 10);
		const external = safeUrl(view?.external?.uri);
		if (external) item.link = { url: external, title: view!.external!.title ?? null, description: view!.external!.description ?? null, image: safeUrl(view!.external!.thumb) };
		const blob = p.record?.embed?.video ?? p.record?.embed?.media?.video;
		if (blob?.ref?.$link) {
			if (pds === undefined) pds = await blueskyPds(did, f);
			if (pds) item.video = { url: `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(blob.ref.$link)}`, bytes: blob.size ?? null, mimeType: blob.mimeType ?? 'video/mp4' };
			else item.skip = 'media_unavailable';
		}
		if (item.video) item.link = null;
		if (!item.skip && !itemKind(item)) item.skip = 'empty';
		items.push(item);
	}
	const newest = items.reduce((m, i) => Math.max(m, i.postedAt ?? 0), since);
	return { items, cursor: newest ? String(newest) : null };
}

// --- Mastodon -----------------------------------------------------------------------------------

interface MastoStatus {
	id: string;
	url?: string;
	uri?: string;
	created_at?: string;
	content?: string;
	spoiler_text?: string;
	in_reply_to_id?: string | null;
	reblog?: unknown;
	visibility?: string;
	media_attachments?: Array<{ type: string; url?: string; remote_url?: string | null; description?: string | null; meta?: { original?: { size?: string } } }>;
	card?: { url?: string; title?: string; description?: string; image?: string | null } | null;
}

async function fetchMastodon(address: string, cursor: string | null, f: typeof fetch): Promise<FetchResult> {
	const [user, instance] = address.split('@');
	const origin = safeUrl(`https://${instance}`);
	if (!user || !origin) throw new SourceError(400, 'invalid_address');
	const base = origin.replace(/\/$/, '');
	// The cursor keeps the account's id with the newest status seen («accountId:sinceId»), so a sync looks
	// the account up only the first time
	const [cachedId, since] = mastodonCursor(cursor);
	let accountId = cachedId;
	if (!accountId) {
		const account = await getJson<{ id?: string }>(`${base}/api/v1/accounts/lookup?acct=${encodeURIComponent(user)}`, f);
		if (!account.id) throw new SourceError(422, 'source_not_found', 'No account with that name on that server');
		accountId = String(account.id);
	}
	const statuses = await getJson<MastoStatus[]>(
		`${base}/api/v1/accounts/${encodeURIComponent(accountId)}/statuses?exclude_replies=true&exclude_reblogs=true&limit=40${since ? `&since_id=${encodeURIComponent(since)}` : ''}`,
		f,
	);
	const items: FetchedItem[] = [];
	for (const s of Array.isArray(statuses) ? statuses : []) {
		const text = [s.spoiler_text ? htmlToText(s.spoiler_text) : '', htmlToText(s.content ?? '')].filter(Boolean).join('\n\n').slice(0, 5000);
		const item: FetchedItem = { itemId: s.id, url: safeUrl(s.url ?? s.uri ?? null), postedAt: toMs(s.created_at), text, images: [], link: null, video: null };
		// Only what everyone may see: public and unlisted posts
		if (s.reblog || s.in_reply_to_id || (s.visibility && !['public', 'unlisted'].includes(s.visibility))) {
			item.skip = 'reply_or_repost';
			items.push(item);
			continue;
		}
		const media = s.media_attachments ?? [];
		const video = media.find((m) => m.type === 'video' || m.type === 'gifv');
		const videoUrl = safeUrl(video?.url);
		if (videoUrl) item.video = { url: videoUrl, bytes: null, mimeType: 'video/mp4' };
		else {
			item.images = media.filter((m) => m.type === 'image').map((m) => ({ url: safeUrl(m.url), alt: m.description ?? null })).filter((i): i is { url: string; alt: string | null } => !!i.url).slice(0, 10);
			const card = safeUrl(s.card?.url);
			if (!item.images.length && card) item.link = { url: card, title: s.card!.title ?? null, description: s.card!.description ?? null, image: safeUrl(s.card!.image) };
		}
		if (media.some((m) => m.type === 'audio' || m.type === 'unknown') && !itemKind(item)) item.skip = 'unsupported_media';
		if (!item.skip && !itemKind(item)) item.skip = 'empty';
		items.push(item);
	}
	// Status ids grow with time: the largest is the newest
	const newest = items.map((i) => i.itemId).sort((a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0)).pop() ?? since;
	return { items, cursor: `${accountId}:${newest ?? ''}` };
}

/** A Mastodon cursor «accountId:sinceId» (either part may be empty); an id alone is an old since-id. */
export function mastodonCursor(cursor: string | null): [accountId: string | null, since: string | null] {
	if (!cursor) return [null, null];
	const at = cursor.indexOf(':');
	if (at < 0) return [null, cursor];
	return [cursor.slice(0, at) || null, cursor.slice(at + 1) || null];
}

// --- YouTube ------------------------------------------------------------------------------------

async function fetchYoutube(address: string, f: typeof fetch): Promise<FetchResult> {
	const xml = await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(address)}`, 'application/atom+xml', FEED_MAX_BYTES, f);
	const items: FetchedItem[] = [];
	for (const block of [...xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)].map((m) => m[0])) {
		const videoId = tag(block, 'yt:videoId');
		if (!videoId) continue;
		items.push({
			itemId: videoId,
			url: `https://www.youtube.com/watch?v=${videoId}`,
			postedAt: toMs(tag(block, 'published')),
			title: htmlToText(tag(block, 'title') ?? ''),
			text: htmlToText(tag(block, 'media:description') ?? ''),
			images: [],
			link: null,
			video: null,
			// YouTube's terms forbid downloading: the file comes from the owner's Takeout export (TA-13)
			awaiting: 'takeout_file',
		});
	}
	return { items, cursor: null };
}

/** Reads the source's new items. Telegram items come by webhook, so it has nothing to fetch. */
export async function fetchSource(network: ImportSourceNetwork, address: string, cursor: string | null, f: typeof fetch, importMode?: ImportRssMode): Promise<FetchResult> {
	switch (network) {
		case 'rss':
			return fetchRss(address, f, importMode ?? 'summary_link');
		case 'bluesky':
			return fetchBluesky(address, cursor, f);
		case 'mastodon':
			return fetchMastodon(address, cursor, f);
		case 'youtube':
			return fetchYoutube(address, f);
		case 'telegram':
			return { items: [], cursor: null };
	}
}
