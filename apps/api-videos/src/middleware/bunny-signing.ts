import type { MiddlewareHandler } from 'hono';
import { signBunnyUrlsInText, unsignedBunnyUrl, VIDEO_ID } from '../lib/bunny-signing';
import { absoluteImageUrlsInText } from '../lib/image-urls';
import { namesBunnyHost, signingLibraries, type BunnyLibrariesEnv } from '../lib/bunny/libraries';
import { logger } from '../lib/logger';
import { videoIdsForRefs } from '../lib/media/refs';
import { signMediaFramesInText } from '../lib/media/frame-signing';
import { getSecret } from '../lib/env-helpers';
import { tenantMap } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';

/**
 * A new video's Bunny GUID → our id (lib/media/refs.ts). A mapping never changes once written, so
 * hits stay for the isolate's life; misses (legacy GUIDs are their own id) expire, in case the
 * row lands after a first lookup. Bounded: the oldest entry goes first.
 */
const OWNER_CACHE_MAX = 5000;
const MISS_TTL_MS = 5 * 60 * 1000;
const ownerCache = tenantMap<string, { id: string | null; at: number }>();

/** An id without an answer is a legacy one, no copy of a video, or could not be read. */
export function bunnyOwnerResolver(env: { SEARCH_DB?: D1Database }): ((guids: string[]) => Promise<ReadonlyMap<string, string>>) | undefined {
	if (!env.SEARCH_DB) return undefined;
	return async (guids) => {
		const owners = new Map<string, string>();
		const asked: string[] = [];
		for (const guid of guids) {
			const hit = ownerCache.get(guid);
			if (!hit || (!hit.id && Date.now() - hit.at >= MISS_TTL_MS)) asked.push(guid);
			else if (hit.id) owners.set(guid, hit.id);
		}
		if (!asked.length) return owners;
		// A lookup that fails keeps nothing: only the owners known already are answered
		const found = await videoIdsForRefs(env, 'bunny', asked).catch(() => null);
		if (!found) return owners;
		for (const guid of asked) {
			const id = found.get(guid);
			if (ownerCache.size >= OWNER_CACHE_MAX) ownerCache.delete(ownerCache.keys().next().value!);
			ownerCache.set(guid, { id: id && id !== guid ? id : null, at: Date.now() });
			if (id) owners.set(guid, id);
		}
		return owners;
	};
}

/**
 * For a route that knows which video it will answer with: looks up whose copy its URLs name beside the route's own
 * reads. The signing below decides as always; it only finds the answer kept. Never throws: a stored URL that can't be
 * read must not cost the route its answer.
 */
export async function readCopyOwnersAhead(env: unknown, video: { id?: string; playUrl?: string | null; thumbnailUrl?: string | null }): Promise<void> {
	const e = env as BunnyLibrariesEnv & { SEARCH_DB?: D1Database };
	if (e.BUNNY_SIGN_URLS !== 'true') return;
	try {
		const guids = [video.playUrl, video.thumbnailUrl].flatMap((url) => {
			const guid = url && namesBunnyHost(e, url) ? new RegExp(`^https://[^/]+/(${VIDEO_ID})/`).exec(unsignedBunnyUrl(url))?.[1] : undefined;
			return guid && guid !== video.id ? [guid] : [];
		});
		if (guids.length) await bunnyOwnerResolver(e)?.([...new Set(guids)]);
	} catch (error) {
		logger.warn('[bunnySigning] Copy owners not looked up ahead', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
	}
}

/** For tests */
export function clearOwnerCache(): void {
	ownerCache.clear();
}

type SigningEnv = BunnyLibrariesEnv & { SEARCH_DB?: D1Database; MEDIA_PUBLIC_HOST?: string; MEDIA_SIGN_KEY?: unknown };

/** The stored addresses in a JSON text as they load, for a short time. `ahead`: the libraries, when they are being read already. */
export async function signAddressesInText(env: SigningEnv, original: string, ahead?: ReturnType<typeof signingLibraries>): Promise<string> {
	// Legacy scheme-less image URLs become loadable https:// URLs (lib/image-urls.ts), with or without signing
	let text = absoluteImageUrlsInText(original, brandOfEnv(env));
	const libraries = env.BUNNY_SIGN_URLS === 'true' && namesBunnyHost(env, text) ? (await (ahead ?? signingLibraries(env))).filter((l) => l.host) : [];
	const resolveOwners = bunnyOwnerResolver(env);
	for (const library of libraries) {
		if (!library.tokenKey) {
			if (library.primary) logger.warn('[bunnySigning] BUNNY_SIGN_URLS is on but the token key is missing', { libraryId: library.libraryId });
			continue;
		}
		text = await signBunnyUrlsInText(text, library.host!, library.tokenKey, undefined, resolveOwners);
	}
	// Private R2 frames of videos whose only copy is on R2 (lib/media/frame-signing.ts)
	if (env.MEDIA_PUBLIC_HOST && text.includes(`${env.MEDIA_PUBLIC_HOST}/priv/`)) {
		const key = await getSecret(env.MEDIA_SIGN_KEY as never, 'MEDIA_SIGN_KEY').catch(() => '');
		if (key) text = await signMediaFramesInText(text, env.MEDIA_PUBLIC_HOST, key);
	}
	return text;
}

/**
 * Signs Bunny Stream URLs (playUrl, thumbnails, previews) in JSON responses so
 * they work with Bunny CDN token authentication. Stored records keep plain
 * URLs; tokens are short-lived and added per response.
 *
 * Every configured library is signed with its own token key (lib/bunny/libraries.ts):
 * production signs the primary library 498994 and the legacy library 400189,
 * each only on its own CDN host.
 *
 * Off unless BUNNY_SIGN_URLS === "true": signed path URLs return 404 while
 * token authentication is disabled on the library. Fails open: on any error
 * the original response is returned.
 */
export const bunnySigningMiddleware: MiddlewareHandler = async (c, next) => {
	const env = c.env as SigningEnv;
	const sign = env.BUNNY_SIGN_URLS === 'true';
	// A read almost always answers with URLs to sign: its keys are read beside it, once per isolate and five minutes
	const ahead = sign && c.req.method === 'GET' ? signingLibraries(env) : undefined;
	ahead?.catch(() => undefined);
	await next();

	const response = c.res;
	const contentType = response.headers.get('content-type') || '';
	if (!response.ok || !contentType.includes('application/json')) return;

	try {
		const original = await response.clone().text();
		const text = await signAddressesInText(env, original, ahead);
		if (text === original) return;

		const headers = new Headers(response.headers);
		headers.delete('content-length');
		c.res = new Response(text, { status: response.status, statusText: response.statusText, headers });
	} catch (error) {
		logger.error('[bunnySigning] Failed to sign Bunny URLs; returning unsigned response', { error });
	}
};
