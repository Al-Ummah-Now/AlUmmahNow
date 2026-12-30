import { mediaFrameUrl, mediaTokenExpiry, shownR2, THUMBNAIL_CHOICE_COUNT, THUMBNAIL_CHOICE_FILE } from '@al-ummah/shared-types';
import { bunnyFileToken, tokenExpiry } from '../bunny-signing';
import { signingLibraryForVideo, type BunnyLibrariesEnv } from '../bunny/libraries';
import { getSecret } from '../env-helpers';
import { bunnyProvider } from './providers/bunny';
import { storedRef, type ProviderVideo } from './providers/types';
import type { MediaEnv } from './r2-delivery';

const R2_CHOICE_PATH = /^\/(pub|priv\/[^/]+)\/([^/]+)\/([a-z0-9]{8,32})\/(choice_([1-5])\.jpg)$/;

async function pinnedChoiceRev(rev: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rev)));
	return 'cs' + Array.from(digest.slice(0, 15), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Match a pinned selection to the corresponding choice while that rendition is still shown. */
export async function selectedThumbnailChoice(video: ProviderVideo): Promise<number | undefined> {
	const saved = video.thumbnailUrl;
	const rendition = shownR2(video);
	if (!saved || !rendition?.result?.thumbnailChoices?.length || video.thumbnailSource !== 'selected') return undefined;
	const path = URL.canParse(saved) ? new URL(saved).pathname : '';
	const match = R2_CHOICE_PATH.exec(path);
	if (!match || match[2] !== video.id || !match[3]?.startsWith('cs') || match[3] !== await pinnedChoiceRev(rendition.rev)) return undefined;
	return Number(match[5]);
}

type Env = BunnyLibrariesEnv & Pick<MediaEnv, 'MEDIA_PUBLIC_HOST' | 'MEDIA_SIGN_KEY'>;

/**
 * How many Bunny frames (thumbnail_1..N.jpg) the picker may offer: Bunny's own thumbnailCount when
 * a sync stored it (never more than THUMBNAIL_CHOICE_COUNT), else null (a record synced before the
 * count was kept): the caller then offers R2's choices, or only thumbnail_1, which every ready
 * Bunny video has. Never a frame Bunny may not have made (a 20 s short has 2).
 */
export function bunnyChoiceCount(video: ProviderVideo): number | null {
	const count = storedRef(video, 'bunny')?.thumbnailCount;
	return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? Math.min(THUMBNAIL_CHOICE_COUNT, count) : null;
}

/**
 * Available after the video read's visibility check. Never issue folder tokens for stills. `askCount` is for a job that
 * can wait: it asks Bunny how many there are when neither the record nor R2 says.
 */
export async function thumbnailChoicesFor(env: Env, video: ProviderVideo, nowSeconds?: number, askCount?: () => Promise<number>): Promise<string[]> {
	const r2Choices = () => r2ThumbnailChoices(env, video, nowSeconds);
	const bunny = bunnyProvider.record(video);
	if (bunny?.status === 'ready') {
		const library = await signingLibraryForVideo(env, { ...video, bunnyLibraryId: storedRef(video, 'bunny')?.libraryId ?? video.bunnyLibraryId });
		let count = bunnyChoiceCount(video);
		if (count === null) {
			// Count unknown: R2's own choices are files we know exist; else the one frame Bunny always makes
			const fromR2 = await r2Choices();
			if (fromR2.length) return fromR2;
			count = askCount ? Math.min(THUMBNAIL_CHOICE_COUNT, Math.max(1, await askCount())) : 1;
		}
		if (library.host && count > 0) {
			const expires = tokenExpiry(nowSeconds);
			return Promise.all(Array.from({ length: count }, async (_, i) => {
				const path = `/${bunny.ref}/thumbnail_${i + 1}.jpg`;
				const url = `https://${library.host}${path}`;
				if (env.BUNNY_SIGN_URLS !== 'true' || !library.tokenKey) return url;
				return `${url}?token=${await bunnyFileToken(library.tokenKey, path, expires)}&expires=${expires}`;
			}));
		}
	}
	return r2Choices();
}

async function r2ThumbnailChoices(env: Env, video: ProviderVideo, nowSeconds?: number): Promise<string[]> {
	const rendition = shownR2(video);
	const host = env.MEDIA_PUBLIC_HOST;
	const files = rendition?.result?.thumbnailChoices?.filter((file) => THUMBNAIL_CHOICE_FILE.test(file));
	if (!rendition || !host || !files?.length) return [];
	const rev = rendition.result?.thumbnailChoicesRev ?? rendition.rev;
	if (!rendition.result?.thumbnailChoicesRev && rendition.access === 'pub') return files.map((file) => `https://${host}/pub/${video.id}/${rev}/${file}`);
	const key = await getSecret(env.MEDIA_SIGN_KEY, 'MEDIA_SIGN_KEY');
	return key ? Promise.all(files.map((file) => mediaFrameUrl(host, video.id, rev, key, mediaTokenExpiry(nowSeconds), file))) : [];
}

/**
 * Pin a selected R2 choice in the private bucket so a visibility move or a
 * replacement encode cannot remove it. Whole-video erasure clears the prefix.
 * Undefined means this is a different kind of thumbnail; null is a stale choice.
 */
export async function pinThumbnailChoice(
	env: Pick<MediaEnv, 'MEDIA' | 'MEDIA_PRIVATE' | 'MEDIA_PUBLIC_HOST'>,
	video: ProviderVideo,
	value: string,
): Promise<string | null | undefined> {
	let url: URL;
	try { url = new URL(value); } catch { return undefined; }
	if (url.host !== env.MEDIA_PUBLIC_HOST) return undefined;
	const match = R2_CHOICE_PATH.exec(url.pathname);
	if (!match) return undefined;
	if (url.protocol !== 'https:') return null;
	const [, accessPath, owner, rev, file] = match;
	const unsigned = `https://${url.host}/priv/-/${owner}/${rev}/${file}`;
	if (accessPath?.startsWith('priv/') && video.thumbnailUrl === unsigned) return unsigned;
	const rendition = shownR2(video);
	const result = rendition?.result;
	if (owner !== video.id || !rendition || !file || !result?.thumbnailChoices?.includes(file)) return null;
	const access = result.thumbnailChoicesRev ? 'priv' : rendition.access;
	const expectedRev = result.thumbnailChoicesRev ?? rendition.rev;
	if (!rev || rev !== expectedRev || (accessPath === 'pub') !== (access === 'pub')) return null;
	if (result.thumbnailChoicesRev) return unsigned;

	const source = access === 'pub' ? env.MEDIA : env.MEDIA_PRIVATE;
	if (!source || !env.MEDIA_PRIVATE) return null;
	const image = await source.get(`${access}/${owner}/${rev}/${file}`);
	if (!image) return null;
	const pinnedRev = await pinnedChoiceRev(rev);
	const stored = await env.MEDIA_PRIVATE.put(`priv/${owner}/${pinnedRev}/${file}`, await image.arrayBuffer(), { httpMetadata: image.httpMetadata });
	if (!stored) return null;
	return `https://${url.host}/priv/-/${owner}/${pinnedRev}/${file}`;
}
