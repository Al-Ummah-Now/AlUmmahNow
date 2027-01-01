/**
 * A library as the site has it: channels and videos written through the same bindings as in production, so the
 * search index and its side tables hold real rows. Small for the round-trip guard; large to look at query plans.
 */
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

export const BUNNY_HOST = 'vz-test.b-cdn.net';
const LEGACY_HOST = 'vz-old.b-cdn.net';
/** The id of a video's copy at Bunny: never our own id, as for every new video */
export const copyOf = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const secret = (value: string) => ({ get: async () => value });

export async function libraryEnv(size: { videos: number; channels: number; shorts?: boolean }) {
	const search = new SqliteD1();
	const buckets = { videos: new MemoryBucket(), channels: new MemoryBucket() };
	const env: Record<string, any> = {
		...buckets, SEARCH_DB: search, queue: new MemoryQueue(),
		...Object.fromEntries(['global_settings', 'subtitles', 'channel_tabs', 'profiles', 'playlists', 'APP_CONFIG', 'TOKEN_REVOCATIONS'].map((name) => [name, new MemoryBucket()])),
		'bunny-stream-key': secret('api'), bunny_stream_library_id: secret('1'), BUNNY_TOKEN_KEY: secret('token'), bunny_hostname: BUNNY_HOST,
		BUNNY_LEGACY_LIBRARY_ID: '2', BUNNY_LEGACY_STREAM_KEY: secret('old-api'), BUNNY_LEGACY_TOKEN_KEY: secret('old-token'), BUNNY_LEGACY_HOSTNAME: LEGACY_HOST,
		BUNNY_SIGN_URLS: 'true', MEDIA_SIGN_KEY: secret('media'), MEDIA_PUBLIC_HOST: 'media.test',
		INTERNAL_API_KEY: 'k'.repeat(40), ENVIRONMENT: 'qa', CORS_ORIGINS: '', LOG_LEVEL: 'error', Issuer: 'https://auth.test', ClientId: 'videos',
	};
	const later: Promise<unknown>[] = [];
	const indexed = withSearchSync({ ...env } as never, { waitUntil: (p: Promise<unknown>) => void later.push(p) } as never) as typeof env;
	const settle = async () => { while (later.length) await later.shift(); };
	const now = Date.now();
	for (let i = 0; i < size.channels; i++) {
		const at = new Date(now - 90 * 86_400_000).toISOString();
		await indexed.channels.put(`c${i}`, JSON.stringify({ id: `c${i}`, name: `Channel ${i}`, userId: `owner${i}`, members: [], isPublic: true, dateCreated: at, dateModified: at }));
	}
	for (let i = 0; i < size.videos; i++) {
		const at = new Date(now - (i + 1) * 3_600_000).toISOString();
		await indexed.videos.put(`v${i}`, JSON.stringify(videoFixture({
			id: `v${i}`, title: `Lesson ${i}`, channelId: `c${i % size.channels}`, userId: `owner${i % size.channels}`, uploadStatus: 'ready',
			...(size.shorts ? { duration: 30, width: 1080, height: 1920 } : { duration: 300, width: 1920, height: 1080 }), views: (i * 37) % 991, dateCreated: at, dateModified: at, publishedAt: at, language: i % 3 ? 'ar' : 'en',
			playUrl: `https://${BUNNY_HOST}/${copyOf(i)}/playlist.m3u8`, thumbnailUrl: `https://${BUNNY_HOST}/${copyOf(i)}/thumbnail.jpg`,
			subtitles: [{ language: 'ar', label: 'Arabic', url: 'x', isDefault: true, status: 'published' }],
		})));
		await search.prepare("INSERT INTO media_provider_refs (provider, ref, video_id, created_at) VALUES ('bunny', ?, ?, 1)").bind(copyOf(i), `v${i}`).run();
		if (later.length > 50) await settle();
	}
	await settle();
	await search.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES ('ownership:complete:v2:video','1',1), ('ownership:complete:v2:channel','1',1)").run();
	return { env, search };
}
