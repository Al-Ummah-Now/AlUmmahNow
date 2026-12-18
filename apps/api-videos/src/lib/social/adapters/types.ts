/**
 * Network adapters (spec §10.4): one per network, the same shape, so planning, retries, the cap and errors are
 * written once. Adapters only talk to the network; storage stays in store.ts.
 */
import { checkUrl } from '../../link-preview';
import type { SocialLanguage, SocialNetwork } from '@al-ummah/shared-types';

/** Why a network call failed, so the queue knows whether to retry. */
export class NetworkError extends Error {
	constructor(
		message: string,
		readonly kind: 'retry' | 'auth' | 'fatal',
		readonly retryAfterSeconds?: number,
	) {
		super(message);
	}
}

export interface PostMedia {
	url: string;
	/** Known size, bytes; the adapter asks the server when absent */
	bytes?: number;
	durationSeconds?: number;
	width?: number | null;
	height?: number | null;
}

/** One image of a post (a card, a photo), in the post's order. */
export interface PostImage {
	url: string;
	width?: number | null;
	height?: number | null;
	/** Alt text (the card's text and source); networks without alt text ignore it */
	alt?: string | null;
}

export interface PostRequest {
	text: string;
	lang: SocialLanguage;
	/** The page the post points to (link cards, facets) */
	link?: string;
	/** Link card / photo */
	card?: { title: string; description?: string; imageUrl?: string };
	/**
	 * The picture of what the post points to, best first (SocialContent.coverUrls): Telegram sends it as the post's
	 * photo and Bluesky as its link card's thumb, trying the next when one cannot be used. Never sent with `images`.
	 */
	cover?: { urls: string[]; alt?: string };
	video?: PostMedia;
	/**
	 * The post's images (a cards post's cards, an image post's photos), in order. They go out as images, split as
	 * planSocialImages says: more albums on Telegram, replies in a thread elsewhere. Never sent with `video`.
	 */
	images?: PostImage[];
	/** Stable per delivery: the network drops a repeat where it supports it (Mastodon Idempotency-Key) */
	idempotencyKey: string;
}

export interface PostResult {
	remoteId: string;
	url?: string;
	/**
	 * Why the post went out in a lesser shape (e.g. `cover_not_sent: …`, the link preview instead of the cover photo).
	 * Kept on the sent delivery for troubleshooting; the channel's Studio list shows reasons for failures only.
	 */
	note?: string;
}

export interface TokenSet {
	accessToken?: string;
	refreshToken?: string;
	/** ms */
	expiresAt?: number | null;
	scope?: string;
	/** Bluesky: DPoP key (private JWK) and the auth server / PDS the session belongs to */
	dpopJwk?: JsonWebKey;
	authServer?: string;
	tokenEndpoint?: string;
	revocationEndpoint?: string;
	pds?: string;
	/** Mastodon: instance host */
	instance?: string;
	/** Telegram: chat id */
	chatId?: string;
}

export interface AdapterAccount {
	id: string;
	network: SocialNetwork;
	remoteId: string;
	handle: string;
	instance?: string | null;
}

/** A post already published by an earlier step of the same delivery (an album, a reply in a thread). */
export interface PublishedPart {
	id: string;
	/** Bluesky: the record's CID (a reply names its root and parent by URI and CID) */
	cid?: string;
	url?: string;
}

/**
 * How far a delivery that makes several posts got. Saved after each post, so a retry carries on after the last one
 * that went out instead of posting the first ones again.
 */
export interface PublishProgress {
	parts: PublishedPart[];
}

export interface AdapterContext {
	fetch: typeof fetch;
	account: AdapterAccount;
	tokens: TokenSet;
	/** Persist refreshed tokens (rotating refresh tokens must be saved before anything else) */
	saveTokens(tokens: TokenSet): Promise<void>;
	/** What earlier attempts of this delivery already posted (empty on the first) */
	progress?: PublishProgress;
	/** Records one more post as published, before the next one is sent */
	saveProgress?(progress: PublishProgress): Promise<void>;
}

/** Runs the steps of a multi-post delivery in order, skipping those an earlier attempt finished and saving each one. */
export async function publishParts(ctx: AdapterContext, steps: Array<(done: PublishedPart[]) => Promise<PublishedPart>>): Promise<PublishedPart[]> {
	const done = [...(ctx.progress?.parts ?? [])];
	for (let i = done.length; i < steps.length; i++) {
		done.push(await steps[i]!(done));
		await ctx.saveProgress?.({ parts: [...done] });
	}
	return done;
}

/** The alt text a network takes: trimmed and cut to its limit (none where the network has no alt text). */
export function altText(alt: string | null | undefined, max: number | null): string | undefined {
	const text = alt?.trim();
	if (!text || !max) return undefined;
	const chars = Array.from(text);
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/**
 * Downloads one image of a post for upload, refusing one bigger than the network takes. A missing image is retried
 * (a card's picture may still be being drawn); the queue's backoff bounds it.
 */
export async function downloadImage(f: typeof fetch, image: PostImage, index: number, maxBytes: number, network: string): Promise<{ bytes: Uint8Array; type: string }> {
	const tooBig = (bytes: number) => new NetworkError(`image_too_large: image ${index + 1} is ${mb(bytes)}; ${network} takes images up to ${mb(maxBytes)}`, 'fatal');
	const res = await call(f, image.url, { method: 'GET' }, network, `image ${index + 1} download`);
	if (!res.ok) {
		await res.body?.cancel().catch(() => undefined);
		const again = res.status >= 500 || res.status === 404 || res.status === 408 || res.status === 429;
		throw new NetworkError(`${network} image ${index + 1} download: HTTP ${res.status}`, again ? 'retry' : 'fatal');
	}
	const declared = Number(res.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel().catch(() => undefined);
		throw tooBig(declared);
	}
	const bytes = new Uint8Array(await res.arrayBuffer());
	if (bytes.byteLength > maxBytes) throw tooBig(bytes.byteLength);
	const declaredType = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
	return { bytes, type: /^image\/(png|jpeg|gif|webp)$/.test(declaredType) ? declaredType : 'image/png' };
}

/** File name of an uploaded image, from its type. */
export function imageFileName(index: number, type: string): string {
	const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'png';
	return `image-${index + 1}.${ext}`;
}

export interface Adapter {
	network: SocialNetwork;
	publish(ctx: AdapterContext, post: PostRequest): Promise<PostResult>;
	/** Best effort; a failure is logged, the connection is removed anyway */
	revoke?(ctx: AdapterContext): Promise<void>;
}

/** Retry-After as seconds (number or HTTP date), or x-rate-limit-reset (epoch seconds). */
export function retryAfter(res: Response): number | undefined {
	const ra = res.headers.get('retry-after');
	if (ra) {
		const n = Number(ra);
		if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
		const at = Date.parse(ra);
		if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - Date.now()) / 1000));
	}
	const reset = Number(res.headers.get('x-rate-limit-reset') ?? res.headers.get('x-ratelimit-reset'));
	if (Number.isFinite(reset) && reset > 0) {
		const s = reset > 1e9 ? reset - Date.now() / 1000 : reset;
		return Math.max(1, Math.ceil(s));
	}
	return undefined;
}

/** Turns a failed response into a NetworkError with the network's own reason (no tokens, no bodies of ours). */
export async function failure(network: string, res: Response, what: string): Promise<NetworkError> {
	let reason = '';
	try {
		const text = (await res.text()).slice(0, 2000);
		try {
			const j = JSON.parse(text) as Record<string, unknown>;
			const first = (Array.isArray(j.errors) ? (j.errors[0] as Record<string, unknown>) : null) ?? j;
			reason = String(first.detail ?? first.message ?? first.description ?? first.error_description ?? first.error ?? j.title ?? '').slice(0, 300);
		} catch {
			reason = text.replace(/\s+/g, ' ').slice(0, 200);
		}
	} catch {
		reason = '';
	}
	const message = `${network} ${what}: HTTP ${res.status}${reason ? ` ${reason}` : ''}`;
	if (res.status === 401) return new NetworkError(message, 'auth');
	if (res.status === 429 || res.status >= 500 || res.status === 408) return new NetworkError(message, 'retry', retryAfter(res));
	return new NetworkError(message, 'fatal');
}

/** A fetch that turns network-level failures (DNS, reset) into retryable errors. */
export async function call(f: typeof fetch, input: string, init: RequestInit, network: string, what: string): Promise<Response> {
	let url: URL;
	try {
		url = checkUrl(input);
		if (url.protocol !== 'https:' || url.port) throw new Error('Expected HTTPS');
	} catch {
		throw new NetworkError(`${network} ${what}: Invalid destination`, 'fatal');
	}
	try {
		const response = await f(url.href, { ...init, redirect: 'manual' });
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error('Unexpected upstream redirect');
		}
		return response;
	} catch (error) {
		throw new NetworkError(`${network} ${what}: ${error instanceof Error ? error.message : String(error)}`, 'retry');
	}
}

/** Downloads media we host (thumbnail, MP4), refusing anything bigger than `maxBytes`. */
export async function download(f: typeof fetch, url: string, maxBytes: number, network: string): Promise<{ bytes: Uint8Array; type: string }> {
	const res = await call(f, url, { method: 'GET' }, network, 'media download');
	if (!res.ok) throw new NetworkError(`${network} media download: HTTP ${res.status}`, res.status >= 500 ? 'retry' : 'fatal');
	const declared = Number(res.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > maxBytes) throw new NetworkError(`media is ${Math.round(declared / 1048576)} MB; ${network} takes up to ${Math.round(maxBytes / 1048576)} MB`, 'fatal');
	const buf = new Uint8Array(await res.arrayBuffer());
	if (buf.byteLength > maxBytes) throw new NetworkError(`media is ${Math.round(buf.byteLength / 1048576)} MB; ${network} takes up to ${Math.round(maxBytes / 1048576)} MB`, 'fatal');
	return { bytes: buf, type: res.headers.get('content-type')?.split(';')[0] || 'application/octet-stream' };
}

/** Size of hosted media without downloading it (HEAD, then a 1-byte range). */
export async function mediaSize(f: typeof fetch, url: string): Promise<number | null> {
	try {
		const head = await call(f, url, { method: 'HEAD' }, 'Social', 'media size');
		const n = Number(head.headers.get('content-length'));
		if (head.ok && Number.isFinite(n) && n > 0) return n;
		const range = await call(f, url, { method: 'GET', headers: { Range: 'bytes=0-0' } }, 'Social', 'media size');
		const total = /\/(\d+)$/.exec(range.headers.get('content-range') ?? '')?.[1];
		await range.body?.cancel();
		return total ? Number(total) : null;
	} catch {
		return null;
	}
}
