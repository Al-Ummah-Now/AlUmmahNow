/**
 * Mastodon (spec §5.5, §6.3): an app registered per instance on first use, OAuth with PKCE, tokens that don't
 * expire. Statuses carry an Idempotency-Key (the delivery id), so a retried post is not doubled. Video goes
 * through /api/v2/media (processed asynchronously; we wait for it). A post with images (a cards post's cards) attaches
 * them with their descriptions (alt text), as many to a status as the instance allows (usually 4); more continue as
 * replies in a thread, in order, each with its own Idempotency-Key.
 */
import { SOCIAL_NETWORK_RULES, planSocialImages } from '@al-ummah/shared-types';
import { altText, call, download, downloadImage, failure, imageFileName, NetworkError, publishParts, type Adapter, type AdapterContext, type PostRequest, type PostResult, type PublishedPart, type TokenSet } from './types';
import { brandName, isBrandSiteHost, type Brand } from '@al-ummah/tenancy';

export const MASTODON_SCOPES = 'read:accounts write:statuses write:media';

/** An instance host the person typed: a public DNS name, no scheme, path, port or IP. */
export function normalizeInstance(input: string, brand: Brand): string | null {
	let host = input.trim().toLowerCase();
	host = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
	if (host.startsWith('@')) host = host.split('@').pop() ?? '';
	if (host.includes('@')) host = host.split('@').pop() ?? '';
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return null;
	if (/^\d+(\.\d+){3}$/.test(host) || /\.(local|localhost|internal|lan|arpa)$/.test(host)) return null;
	if (isBrandSiteHost(brand, host)) return null;
	return host;
}

export async function mastodonRegisterApp(f: typeof fetch, instance: string, redirectUri: string, website: string, brand: Brand): Promise<{ clientId: string; clientSecret: string }> {
	const res = await call(
		f,
		`https://${instance}/api/v1/apps`,
		{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: brandName(brand, 'en'), redirect_uris: redirectUri, scopes: MASTODON_SCOPES, website }) },
		'Mastodon',
		'app registration',
	);
	if (!res.ok) throw await failure('Mastodon', res, 'app registration');
	const j = (await res.json()) as { client_id: string; client_secret: string };
	return { clientId: j.client_id, clientSecret: j.client_secret };
}

export function mastodonAuthorizeUrl(instance: string, clientId: string, redirectUri: string, state: string, challenge: string): string {
	const u = new URL(`https://${instance}/oauth/authorize`);
	u.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: MASTODON_SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
	return u.toString();
}

export async function mastodonExchange(f: typeof fetch, instance: string, app: { clientId: string; clientSecret: string }, code: string, verifier: string, redirectUri: string): Promise<TokenSet> {
	const res = await call(
		f,
		`https://${instance}/oauth/token`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: redirectUri, code_verifier: verifier, scope: MASTODON_SCOPES }).toString(),
		},
		'Mastodon',
		'token',
	);
	if (!res.ok) throw await failure('Mastodon', res, 'token');
	const j = (await res.json()) as { access_token: string; scope?: string };
	return { accessToken: j.access_token, scope: j.scope, instance, expiresAt: null };
}

export async function mastodonVerify(f: typeof fetch, instance: string, token: string): Promise<{ id: string; username: string; acct: string; display_name: string }> {
	const res = await call(f, `https://${instance}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${token}` } }, 'Mastodon', 'verify credentials');
	if (!res.ok) throw await failure('Mastodon', res, 'verify credentials');
	return (await res.json()) as { id: string; username: string; acct: string; display_name: string };
}

export interface MastodonInstanceLimits {
	maxChars: number | null;
	videoBytes: number;
	/** Media attachments a status takes */
	maxMedia: number;
	imageBytes: number;
	/** Longest media description (alt text) */
	altChars: number;
}

/** The instance's own limits (GET /api/v2/instance); maxChars is null when the instance doesn't say or can't be read. */
export async function mastodonInstanceLimits(f: typeof fetch, instance: string): Promise<MastodonInstanceLimits> {
	const rules = SOCIAL_NETWORK_RULES.mastodon;
	const fallback: MastodonInstanceLimits = { maxChars: null, videoBytes: rules.maxVideoBytes, maxMedia: rules.maxImages, imageBytes: rules.maxImageBytes, altChars: rules.maxAltText ?? 1500 };
	const positive = (v: unknown, d: number) => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
	};
	try {
		const res = await f(`https://${instance}/api/v2/instance`, { headers: { Accept: 'application/json' } });
		if (!res.ok) return fallback;
		const j = (await res.json()) as {
			configuration?: {
				statuses?: { max_characters?: number; max_media_attachments?: number };
				media_attachments?: { video_size_limit?: number; image_size_limit?: number; description_limit?: number };
			};
		};
		const max = Number(j.configuration?.statuses?.max_characters);
		const media = j.configuration?.media_attachments;
		return {
			maxChars: Number.isFinite(max) && max > 0 ? Math.floor(max) : null,
			videoBytes: media?.video_size_limit || fallback.videoBytes,
			maxMedia: positive(j.configuration?.statuses?.max_media_attachments, fallback.maxMedia),
			imageBytes: positive(media?.image_size_limit, fallback.imageBytes),
			altChars: positive(media?.description_limit, fallback.altChars),
		};
	} catch {
		return fallback;
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Uploads one file (/api/v2/media) and waits until the instance has processed it. */
async function uploadMedia(ctx: AdapterContext, instance: string, auth: Record<string, string>, file: Blob, name: string, description?: string): Promise<string> {
	const form = new FormData();
	form.append('file', file, name);
	if (description) form.append('description', description);
	const up = await call(ctx.fetch, `https://${instance}/api/v2/media`, { method: 'POST', headers: auth, body: form }, 'Mastodon', 'media upload');
	if (!up.ok) throw await failure('Mastodon', up, 'media upload');
	let media = (await up.json()) as { id: string; url: string | null };
	const deadline = Date.now() + 5 * 60_000;
	while (up.status === 202 && !media.url) {
		if (Date.now() > deadline) throw new NetworkError('Mastodon media processing took too long', 'retry', 120);
		await sleep(3000);
		const st = await call(ctx.fetch, `https://${instance}/api/v1/media/${encodeURIComponent(media.id)}`, { headers: auth }, 'Mastodon', 'media status');
		if (st.status === 206) continue;
		if (!st.ok) throw await failure('Mastodon', st, 'media status');
		media = (await st.json()) as typeof media;
	}
	return media.id;
}

async function createStatus(ctx: AdapterContext, instance: string, auth: Record<string, string>, idempotencyKey: string, body: Record<string, unknown>): Promise<PublishedPart> {
	const res = await call(
		ctx.fetch,
		`https://${instance}/api/v1/statuses`,
		{ method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify({ visibility: 'public', ...body }) },
		'Mastodon',
		'post',
	);
	if (!res.ok) throw await failure('Mastodon', res, 'post');
	const j = (await res.json()) as { id: string; url?: string };
	return { id: j.id, ...(j.url ? { url: j.url } : {}) };
}

/** The post's images as many to a status as the instance allows, with descriptions; the rest reply in a thread. */
async function publishImages(ctx: AdapterContext, instance: string, auth: Record<string, string>, post: PostRequest): Promise<PostResult> {
	const limits = await mastodonInstanceLimits(ctx.fetch, instance);
	const images = post.images ?? [];
	const text = post.text.trim();
	const plan = planSocialImages('mastodon', images.length, { textLength: text.length, maxImages: limits.maxMedia });
	const steps = plan.parts.map((p, n) => async (done: PublishedPart[]) => {
		const mediaIds: string[] = [];
		for (let i = p.first; i < p.first + p.count; i++) {
			const file = await downloadImage(ctx.fetch, images[i]!, i, limits.imageBytes, 'Mastodon');
			mediaIds.push(await uploadMedia(ctx, instance, auth, new Blob([file.bytes], { type: file.type }), imageFileName(i, file.type), altText(images[i]!.alt, limits.altChars)));
		}
		return createStatus(ctx, instance, auth, n === 0 ? post.idempotencyKey : `${post.idempotencyKey}:${n + 1}`, {
			...(p.withText ? { status: text } : {}),
			language: post.lang,
			media_ids: mediaIds,
			...(n > 0 ? { in_reply_to_id: done[n - 1]!.id } : {}),
		});
	});
	const parts = await publishParts(ctx, steps);
	return { remoteId: parts[0]!.id, ...(parts[0]!.url ? { url: parts[0]!.url } : {}) };
}

export const mastodonAdapter: Adapter = {
	network: 'mastodon',
	async publish(ctx, post): Promise<PostResult> {
		const instance = ctx.tokens.instance || ctx.account.instance;
		const token = ctx.tokens.accessToken;
		if (!instance || !token) throw new NetworkError('Mastodon: not connected', 'auth');
		const auth = { Authorization: `Bearer ${token}` };
		if (!post.video && post.images?.length) return publishImages(ctx, instance, auth, post);
		const mediaIds: string[] = [];
		if (post.video) {
			const limits = await mastodonInstanceLimits(ctx.fetch, instance);
			const file = await download(ctx.fetch, post.video.url, limits.videoBytes, 'Mastodon');
			mediaIds.push(await uploadMedia(ctx, instance, auth, new Blob([file.bytes], { type: 'video/mp4' }), 'video.mp4'));
		}
		const { id, url } = await createStatus(ctx, instance, auth, post.idempotencyKey, { status: post.text, language: post.lang, ...(mediaIds.length ? { media_ids: mediaIds } : {}) });
		return { remoteId: id, ...(url ? { url } : {}) };
	},
};

export async function mastodonRevoke(f: typeof fetch, instance: string, app: { clientId: string; clientSecret: string }, token: string): Promise<void> {
	await f(`https://${instance}/oauth/revoke`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, token }).toString(),
	});
}
