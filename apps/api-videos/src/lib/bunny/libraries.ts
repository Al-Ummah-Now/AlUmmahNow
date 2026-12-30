/**
 * Bunny Stream libraries this environment talks to.
 *
 * - The primary library (`bunny-stream-key`, `bunny_stream_library_id`,
 *   `bunny_hostname`, `BUNNY_TOKEN_KEY`) receives every new upload and live
 *   stream.
 * - An optional legacy library (`BUNNY_LEGACY_*`) only serves the videos that
 *   already live there: playback signing, thumbnails, the processing loop,
 *   deletes, title/collection updates and R2 transcode sources all use it for
 *   those videos. Production: 400189 (vz-215a1ffd) is legacy, 498994 primary.
 *
 * A video belongs to the library named by its record (`bunnyLibraryId`, set
 * on new uploads), else to the library whose CDN host serves its playUrl (or
 * thumbnail), else to the primary library.
 */

import { getCachedSecret, getSecret } from '../env-helpers';
import { BunnyStreamClient } from './stream';

export interface BunnyLibrariesEnv {
	'bunny-stream-key'?: unknown;
	bunny_stream_library_id?: unknown;
	bunny_hostname?: string;
	/** "true" once CDN token authentication is on: URLs of every library with a token key are signed */
	BUNNY_SIGN_URLS?: string;
	BUNNY_TOKEN_KEY?: unknown;
	/** Legacy library (old videos only): id, CDN host, API key, CDN token key */
	BUNNY_LEGACY_LIBRARY_ID?: string;
	BUNNY_LEGACY_HOSTNAME?: string;
	BUNNY_LEGACY_STREAM_KEY?: unknown;
	BUNNY_LEGACY_TOKEN_KEY?: unknown;
}

export interface BunnyLibrary {
	libraryId: number;
	/** CDN host, e.g. vz-25839d05-80d.b-cdn.net (undefined when not configured) */
	host?: string;
	apiKey: string;
	/** CDN token authentication key; empty when this library's URLs are not signed */
	tokenKey: string;
	primary: boolean;
}

/** Fields of a video record that tell its library */
export interface LibraryHints {
	bunnyLibraryId?: number | string | null;
	playUrl?: string | null;
	thumbnailUrl?: string | null;
}

// tenant-safe: kept by env, and each tenant has its own
const cache = new WeakMap<object, BunnyLibrary[]>();

async function load(env: BunnyLibrariesEnv): Promise<BunnyLibrary[]> {
	const sign = env.BUNNY_SIGN_URLS === 'true';
	const libraries: BunnyLibrary[] = [];
	// Missing secrets do not throw here (signing only needs hosts and token
	// keys); Bunny API callers go through bunnyApi(), which does.
	const legacyId = parseInt(env.BUNNY_LEGACY_LIBRARY_ID || '', 10);
	const hasLegacy = Number.isFinite(legacyId);
	const [id, apiKey, tokenKey, legacyApiKey, legacyTokenKey] = await Promise.all([
		getSecret(env.bunny_stream_library_id, 'bunny_stream_library_id'),
		getSecret(env['bunny-stream-key'], 'bunny-stream-key'),
		sign ? getSecret(env.BUNNY_TOKEN_KEY, 'BUNNY_TOKEN_KEY') : '',
		hasLegacy ? getSecret(env.BUNNY_LEGACY_STREAM_KEY, 'BUNNY_LEGACY_STREAM_KEY') : '',
		hasLegacy && sign ? getSecret(env.BUNNY_LEGACY_TOKEN_KEY, 'BUNNY_LEGACY_TOKEN_KEY') : '',
	]);
	const primaryId = parseInt(id, 10);
	libraries.push({ libraryId: primaryId, host: env.bunny_hostname || undefined, apiKey, tokenKey, primary: true });
	if (hasLegacy && legacyId !== primaryId) {
		libraries.push({ libraryId: legacyId, host: env.BUNNY_LEGACY_HOSTNAME || undefined, apiKey: legacyApiKey, tokenKey: legacyTokenKey, primary: false });
	}
	return libraries;
}

/** What signing a URL needs of a library: never its API key. */
export type SigningLibrary = Omit<BunnyLibrary, 'apiKey'>;

/**
 * Every configured library as the read paths need it, primary first. The API builds a new env for each request, so a
 * copy kept by env is never found again there: each value is kept by its own binding instead (getCachedSecret, at
 * most five minutes; one that is missing or can't be read is asked for again next time). These keys only sign URLs
 * that Bunny checks. The API key stays out of it: calls to Bunny read it anew (bunnyLibraries).
 */
export async function signingLibraries(env: BunnyLibrariesEnv): Promise<SigningLibrary[]> {
	const sign = env.BUNNY_SIGN_URLS === 'true';
	const legacyId = parseInt(env.BUNNY_LEGACY_LIBRARY_ID || '', 10);
	const hasLegacy = Number.isFinite(legacyId);
	const [id, tokenKey, legacyTokenKey] = await Promise.all([
		getCachedSecret(env.bunny_stream_library_id, 'bunny_stream_library_id'),
		sign ? getCachedSecret(env.BUNNY_TOKEN_KEY, 'BUNNY_TOKEN_KEY') : '',
		hasLegacy && sign ? getCachedSecret(env.BUNNY_LEGACY_TOKEN_KEY, 'BUNNY_LEGACY_TOKEN_KEY') : '',
	]);
	const libraryId = parseInt(id, 10);
	const libraries: SigningLibrary[] = [{ libraryId, host: env.bunny_hostname || undefined, tokenKey, primary: true }];
	if (hasLegacy && legacyId !== libraryId) libraries.push({ libraryId: legacyId, host: env.BUNNY_LEGACY_HOSTNAME || undefined, tokenKey: legacyTokenKey, primary: false });
	return libraries;
}

/** Whether a text holds a URL of a configured library: without one there is nothing to sign and no key to read. */
export function namesBunnyHost(env: BunnyLibrariesEnv, text: string): boolean {
	return [env.bunny_hostname, env.BUNNY_LEGACY_HOSTNAME].some((host) => !!host && text.includes(host));
}

/** The library a video plays from, for signing (see bunnyLibraryForVideo). */
export async function signingLibraryForVideo(env: BunnyLibrariesEnv, video: LibraryHints | null | undefined): Promise<SigningLibrary> {
	const libraries = await signingLibraries(env);
	return pickLibrary(libraries, video) ?? libraries[0];
}

/** Every configured library, primary first. Cached per env object. */
export async function bunnyLibraries(env: BunnyLibrariesEnv): Promise<BunnyLibrary[]> {
	const cached = cache.get(env);
	if (cached) return cached;
	const libraries = await load(env);
	cache.set(env, libraries);
	return libraries;
}

/** The library new uploads and live streams go to */
export async function primaryBunnyLibrary(env: BunnyLibrariesEnv): Promise<BunnyLibrary> {
	return (await bunnyLibraries(env))[0];
}

/** Host of a Bunny Stream CDN URL (https://vz-….b-cdn.net/…), else undefined */
export function bunnyHostOf(url: string | null | undefined): string | undefined {
	if (!url) return undefined;
	const match = /^https:\/\/([a-z0-9-]+\.b-cdn\.net)\//i.exec(url);
	return match ? match[1].toLowerCase() : undefined;
}

/** Library of a video by its record alone; undefined when the record names an unknown library */
export function pickLibrary<L extends SigningLibrary>(libraries: L[], video: LibraryHints | null | undefined): L | undefined {
	const id = video?.bunnyLibraryId != null ? Number(video.bunnyLibraryId) : NaN;
	if (Number.isFinite(id)) return libraries.find((l) => l.libraryId === id);
	for (const url of [video?.playUrl, video?.thumbnailUrl]) {
		const host = bunnyHostOf(url);
		if (!host) continue;
		const byHost = libraries.find((l) => l.host?.toLowerCase() === host);
		if (byHost) return byHost;
	}
	return libraries[0];
}

/**
 * The library a video lives in. Falls back to the primary library when the
 * record names a library this environment does not know (logged by callers
 * that care), so a misconfiguration fails like before rather than throwing.
 */
export async function bunnyLibraryForVideo(env: BunnyLibrariesEnv, video: LibraryHints | null | undefined): Promise<BunnyLibrary> {
	const libraries = await bunnyLibraries(env);
	return pickLibrary(libraries, video) ?? libraries[0];
}

/** Library serving a CDN host, if any */
export async function bunnyLibraryForHost(env: BunnyLibrariesEnv, host: string | null | undefined): Promise<BunnyLibrary | undefined> {
	if (!host) return undefined;
	const lower = host.toLowerCase();
	return (await bunnyLibraries(env)).find((l) => l.host?.toLowerCase() === lower);
}

/** CDN hosts of every configured library (primary first) */
export async function bunnyHosts(env: BunnyLibrariesEnv): Promise<string[]> {
	return (await bunnyLibraries(env)).map((l) => l.host).filter((h): h is string => !!h);
}

/** Library id and API key for Bunny Stream API calls; throws when either is missing */
export function bunnyApi(library: BunnyLibrary): { libraryId: number; apiKey: string } {
	if (!Number.isFinite(library.libraryId)) throw new Error('Missing required secret: bunny_stream_library_id');
	if (!library.apiKey) throw new Error(library.primary ? 'Missing required secret: bunny-stream-key' : `Missing API key of Bunny library ${library.libraryId}`);
	return { libraryId: library.libraryId, apiKey: library.apiKey };
}

/** A Stream API client (with the env's name prefix) for one library */
export function bunnyClient(env: unknown, library: BunnyLibrary): { client: BunnyStreamClient; libraryId: number; library: BunnyLibrary } {
	const { libraryId, apiKey } = bunnyApi(library);
	return { client: new BunnyStreamClient(apiKey).forEnv(env), libraryId, library };
}

/** A Stream API client for the library `video` lives in */
export async function bunnyClientForVideo(env: BunnyLibrariesEnv, video: LibraryHints | null | undefined) {
	return bunnyClient(env, await bunnyLibraryForVideo(env, video));
}

/** A Stream API client for the primary library (new uploads, live streams) */
export async function primaryBunnyClient(env: BunnyLibrariesEnv) {
	return bunnyClient(env, await primaryBunnyLibrary(env));
}
