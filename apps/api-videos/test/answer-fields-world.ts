/**
 * The real Worker (src/index.ts) with one of everything a viewer may open. Each stored record names other people by
 * `mark()` ids, in every field that holds a person and in one that no code knows, so a test sees which fields go out.
 */
import { after, before, beforeEach } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { DEFAULT_CHANNEL_DESIGN, DEFAULT_CHANNEL_TABS, FEATURE_KEYS, captionDraftKey, channelDesignKeys, forgetFeatureSwitches, ownershipCompleteKey, pendingSubtitleKey, syncLiveMetadata, syncOwnership, syncSearchDocument } from '@al-ummah/shared-types';
import worker from '../src/index';
import { recordCreatorTermsAcceptance } from '../src/lib/creatorTerms';
import { assignTier } from '../src/lib/creatorTiers';
import { insertSource } from '../src/lib/importSources/store';
import { createSeason } from '../src/lib/islamic-seasons';
import { OWNER_DELETE_REASON } from '../src/lib/videoTrashMarks';
import { createPage, updatePage } from '../src/lib/sites/pages';
import { adminUpdateSite, grantSite } from '../src/lib/sites/service';
import { __resetClientForTests } from '../src/lib/openauth-client';
import { clearRevocationCache } from '../src/lib/token-revocation';
import { MemoryBucket, MemoryQueue, commentFixture, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const ISSUER = 'https://auth.test.example';
const AT = '2026-12-01T00:00:00.000Z';
export const WATCH_LATER = 'watch-later-viewer';
type Json = Record<string, any>;

export const MARK = 'person-not-yours';
/** A person id that no answer may hold; `field` says where it was stored. */
export const mark = (field: string) => `${MARK}:${field}`;

/** An admin of the channel whose own id is such a mark too: what they save must not say who did it. */
export const TEAM_ADMIN = `${MARK}-team-admin`;

/** Each stored record comes with one more field, that no code knows: a handler that returns what it read sends it. */
class RecordBucket extends MemoryBucket {
	constructor(private name: string, initial: Record<string, unknown> = {}) {
		super(initial);
	}
	override async get(key: string) {
		const object = await super.get(key);
		if (!object) return null;
		let record: unknown;
		try { record = await object.json(); } catch { return object; }
		if (!record || typeof record !== 'object' || Array.isArray(record)) return object;
		const marked = JSON.stringify({ ...record, notInTheCode: mark(`${this.name}/${key}`) });
		return { ...object, json: async () => JSON.parse(marked), text: async () => marked, arrayBuffer: async () => new Response(marked).arrayBuffer() };
	}
}

const reaction = (kind: string, entityId: string, n: number) => ({ id: `${kind}-${n}`, userId: mark(`${kind}.userId`), channelId: mark(`${kind}.channelId`), entityId, dateCreated: AT });
export const ownLike = (entityId: string, channelId = 'viewer') => ({ id: 'own', userId: 'viewer', channelId, entityId, dateCreated: AT });

/** What a stored record of any kind may say about people, used or not */
const people = (kind: string): Json => ({
	uploadedBy: mark(`${kind}.uploadedBy`),
	createdBy: mark(`${kind}.createdBy`),
	updatedBy: mark(`${kind}.updatedBy`),
	lastModifiedBy: mark(`${kind}.lastModifiedBy`),
	publishedBy: mark(`${kind}.publishedBy`),
	verifiedByUserId: mark(`${kind}.verifiedByUserId`),
	scheduledBy: mark(`${kind}.scheduledBy`),
	replacedBy: mark(`${kind}.replacedBy`),
	cancelledBy: mark(`${kind}.cancelledBy`),
	deletedBy: mark(`${kind}.deletedBy`),
	hiddenByUserId: mark(`${kind}.hiddenByUserId`),
	reviewerId: mark(`${kind}.reviewerId`),
	actorId: mark(`${kind}.actorId`),
	authorId: mark(`${kind}.authorId`),
	formatSetBy: { by: 'admin', userId: mark(`${kind}.formatSetBy`), at: AT },
	laterField: { userId: mark(`${kind}.laterField`) },
});

const comment = (id: string, extra: Json = {}) => commentFixture(id, {
	userId: 'writer', channelId: 'writer-ch', videoId: 'v1', status: 'published', ...people('comment'),
	likes: [reaction('comment.likes', id, 1), ownLike(id)], dislikes: [reaction('comment.dislikes', id, 1)],
	removedByUserId: mark('comment.removedByUserId'), heldBy: undefined, ...extra,
});

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
export const POST = ID(1);
export const COMMENT = ID(2);
export const REPLY = ID(3);
export const POST_COMMENT = ID(4);
export const POST_REPLY = ID(5);

export function videoRecord(id: string, extra: Json = {}): Json {
	return videoFixture({
		chapters: { source: 'manual', parsedAt: AT, version: 1, chapters: [{ id: 'c1', startTime: 0, endTime: 60, title: 'Opening', editedBy: mark('chapter.editedBy') }, { id: 'c2', startTime: 60, endTime: 300, title: 'Patience' }], setBy: mark('chapters.setBy') },
		id, title: `Lesson ${id}`, description: 'About patience', channelId: 'ch', userId: 'owner', uploadStatus: 'ready', dateCreated: AT, dateModified: AT, duration: 300, width: 1920, height: 1080, category: 'hadith_studies', tags: ['patience'], views: 7, allowDownloads: true,
		thumbnailUrl: 'https://cdn.test/t.jpg', videoUrl: 'https://cdn.test/v.m3u8', ...people('video'),
		likes: [reaction('video.likes', id, 1), ownLike(id), reaction('video.likes', id, 2)], dislikes: [reaction('video.dislikes', id, 1)],
		comments: [comment(COMMENT, { replies: [comment(REPLY, { parentCommentId: COMMENT })] })],
		subtitles: [{ id: 'sub', language: 'en', label: 'English', kind: 'subtitles', isDefault: true, uploadedBy: mark('subtitle.uploadedBy'), uploadedAt: AT, fileSize: 10, format: 'vtt', url: 'https://cdn.test/en.vtt', status: 'ready' }],
		...extra,
	}) as Json;
}

const channelRecord = (id: string, userId: string, extra: Json = {}): Json => ({
	id, userId, name: `Channel ${id}`, handle: id, description: 'Lessons', isMain: true, dateCreated: AT, dateModified: AT, videos: ['v1'], playlists: ['pl'], ...people('channel'),
	subscriptions: [reaction('channel.subscriptions', id, 1)], subscribers: [reaction('channel.subscribers', id, 1)], likes: [reaction('channel.likes', id, 1)],
	members: [{ userId: mark('channel.members'), role: 'editor', addedBy: mark('channel.members.addedBy'), addedAt: AT }, ...(id === 'ch' ? [{ userId: 'moderator', role: 'moderator', addedBy: 'owner', addedAt: AT }, { userId: TEAM_ADMIN, role: 'admin', addedBy: 'owner', addedAt: AT }] : [])], memberChangedAt: { [mark('channel.memberChangedAt')]: AT },
	...extra,
});

const designRecord = (): Json => ({ ...DEFAULT_CHANNEL_DESIGN, accent: '#1f8a70', version: 1, publishedAt: AT, derivedFor: 'fawanees@1.3.0', vars: {}, varsMore: {}, tokens: {}, checks: {}, clamped: [], ...people('design') });

const postRecord = (id: string): Json => ({
	id, channelId: 'ch', userId: 'owner', type: 'poll', content: 'Which lesson is next, on patience?', poll: { question: 'Next?', options: [{ id: 'a', text: 'A', votes: 1 }, { id: 'b', text: 'B', votes: 0 }], totalVotes: 1, multipleChoice: false, showResults: true },
	likes: 1, comments: 1, shares: 0, views: 1, createdAt: AT, pinned: false, status: 'published', visibility: 'public', commentsEnabled: true, channelName: 'Channel ch', channelVerified: false, ...people('post'),
});
const postComment = (id: string, extra: Json = {}): Json => ({
	id, postId: POST, userId: 'writer', channelId: 'writer-ch', content: 'Thank you', userDisplayName: 'Writer', likes: 1, repliesCount: 1, createdAt: AT, isPinned: false, isEdited: false, isHeartedByCreator: false, ...people('postComment'), removedByUserId: mark('postComment.removedByUserId'), ...extra,
});

let sign: (userId: string) => Promise<string>;

/** Call once at the top of a spec. */
export function useWorker(): void {
	const realFetch = globalThis.fetch;
	before(async () => {
		const { publicKey, privateKey } = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (userId) =>
			new SignJWT({ mode: 'access', type: 'user', properties: { id: userId, email: `${userId}@test.example` } })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience('client-1').setSubject(`user:${userId}`).setIssuedAt().setExpirationTime('15m').sign(privateKey);
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const { hostname, pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			if (pathname === '/.well-known/oauth-authorization-server') return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
			if (pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
			if (hostname === 'storage.bunnycdn.com' && init?.method === 'PUT') return new Response(null, { status: 201 });
			if (pathname === '/broadcast') {
				const sent = JSON.parse(String(init?.body));
				broadcasts.push(...(sent.items ?? [sent]));
				return Response.json({ success: true });
			}
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
	});
	after(() => {
		globalThis.fetch = realFetch;
	});
	beforeEach(() => {
		__resetClientForTests();
		clearRevocationCache();
		broadcasts.length = 0;
	});
}

/** What was sent to the realtime server */
export const broadcasts: { channel: string; message: Json }[] = [];

export async function answerWorld() {
	forgetFeatureSwitches();
	const search = new SqliteD1();
	const notifications = createSqliteD1();
	const turn = search.db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES (?, 1, 1, 'admin', 'now')");
	for (const key of FEATURE_KEYS) turn.run(key);
	const videos: Record<string, Json> = {
		v1: videoRecord('v1'),
		v2: videoRecord('v2', { comments: [] }),
		s1: videoRecord('s1', { duration: 40, width: 1080, height: 1920, comments: [] }),
		mine: videoRecord('mine', { channelId: 'viewer-ch', userId: 'viewer', comments: [] }),
	};
	const streams: Record<string, Json> = {
		ls1: { id: 'ls1', title: 'Evening lesson', userId: 'owner', channelId: 'ch', status: 'live', isPublic: true, actualStartTime: AT, dateCreated: AT, dateModified: AT, scheduledStartTime: AT, playbackUrl: 'https://cdn.test/live.m3u8', ...people('stream'), likes: [reaction('stream.likes', 'ls1', 1)], dislikes: [reaction('stream.dislikes', 'ls1', 1)], comments: [comment('c9')] },
	};
	const channels: Record<string, Json> = { ch: channelRecord('ch', 'owner', { design: designRecord() }), 'viewer-ch': channelRecord('viewer-ch', 'viewer', { videos: ['mine'], playlists: [] }), 'writer-ch': channelRecord('writer-ch', 'writer', { videos: [], playlists: [] }) };
	const playlists: Record<string, Json> = { pl: { id: 'pl', title: 'Patience series', userId: 'owner', channelId: 'ch', videos: ['v1', 'v2', 's1'], isPublic: true, dateCreated: AT, dateModified: AT, ...people('playlist') } };
	playlists[WATCH_LATER] = { id: WATCH_LATER, title: 'Watch later', userId: 'viewer', channelId: '', videos: ['v1', 's1'], isPublic: false, systemType: 'watch_later', dateCreated: AT, dateModified: AT, ...people('playlist') };
	const profile = (id: string): Json => ({ id, email: `${id}@test.example`, displayName: `Name ${id}`, handle: id, channels: [], subscribedTo: ['ch'], watchHistory: [], dateCreated: AT, dateModified: AT, publicProfile: { showSubscriptions: true, showPlaylists: true }, ...people('profile') });
	const section = (id: string, type: string, extra: Json = {}): Json => ({ id, channelId: 'ch', userId: 'owner', type, title: type, position: 0, style: 'horizontal_row', itemCount: 12, showTimestamp: true, showChannelName: true, dateCreated: AT, dateModified: AT, ...people('section'), ...extra });
	const pendingArabic = { id: 'import-1', language: 'ar', format: 'srt' as const, fileSize: 60, cues: 1, hash: 'h', addedAt: AT, addedBy: mark('pending.addedBy') };
	const env: Json = {
		SEARCH_DB: search, NOTIFICATIONS_DB: notifications,
		videos: new RecordBucket('videos', { ...videos, ...Object.fromEntries(Object.entries(streams).map(([id, s]) => [`livestream:${id}`, s])) }),
		channels: new RecordBucket('channels', channels), playlists: new RecordBucket('playlists', playlists),
		profiles: new RecordBucket('profiles', Object.fromEntries(['owner', 'viewer', 'writer', 'moderator'].map((id) => [id, profile(id)]))),
		community_posts: new RecordBucket('community_posts', {
			'posts/ch/index.json': { postIds: [POST], lastUpdated: AT }, [`posts/ch/${POST}.json`]: postRecord(POST), [`post-locations/${POST}`]: { channelId: 'ch' },
			[`comments/${POST}/top-level/index.json`]: { commentIds: [POST_COMMENT], lastUpdated: AT }, [`comments/${POST}/top-level/${POST_COMMENT}.json`]: postComment(POST_COMMENT),
			[`comments/${POST}/replies/${POST_COMMENT}/index.json`]: { commentIds: [POST_REPLY], lastUpdated: AT }, [`comments/${POST}/replies/${POST_COMMENT}/${POST_REPLY}.json`]: postComment(POST_REPLY, { parentCommentId: POST_COMMENT, repliesCount: 0 }),
			[`likes/${POST}/${mark('post.likes')}.json`]: {}, [`votes/${POST}/${mark('post.votes')}.json`]: { optionIds: ['a'] },
		}),
		channel_sections: new RecordBucket('channel_sections', {
			[channelDesignKeys.version('ch', 1)]: designRecord(), [channelDesignKeys.draft('ch')]: DEFAULT_CHANNEL_DESIGN,
			'ch/sec1': section('sec1', 'recent_videos'), 'ch/sec2': section('sec2', 'single_playlist', { playlistId: 'pl' }), 'ch/sec3': section('sec3', 'community_posts'), 'ch/sec4': section('sec4', 'channel_spotlight', { trailerVideoId: 'v1', returningVideoId: 'v1' }), 'ch/sec5': section('sec5', 'live_streams'), 'ch/sec6': section('sec6', 'shorts'), 'ch/sec7': section('sec7', 'featured_channels', { channelIds: ['viewer-ch'] }),
		}),
		...Object.fromEntries(['reports', 'upload-defaults', 'SCHEDULED_VIDEOS', 'scheduled-videos', 'global_settings', 'MEDIA', 'MEDIA_PRIVATE', 'APP_CONFIG', 'TOKEN_REVOCATIONS', 'analytics_rollups'].map((name) => [name, new RecordBucket(name)])),
		...Object.fromEntries(['queue', 'JOBS_QUEUE', 'ADMIN_JOBS_QUEUE', 'MODERATION_QUEUE', 'PROCESSING_CHECK_QUEUE'].map((name) => [name, new MemoryQueue()])),
		channel_tabs: new RecordBucket('channel_tabs', {
			'channel-tabs/ch': { channelId: 'ch', defaultTab: 'home', tabs: DEFAULT_CHANNEL_TABS.map((tab) => ({ ...tab, setBy: mark('tab.setBy') })), version: 2, dateCreated: AT, dateModified: AT, ...people('tabs') },
			'channel-handles/ch': { handle: 'ch', channelId: 'ch', userId: 'owner', dateClaimed: AT }, 'channel-handles/owner': { handle: 'owner', kind: 'user', userId: 'owner', dateClaimed: AT },
		}),
		watch_history: new RecordBucket('watch_history', {
			'viewer:v1': { id: 'viewer:v1', userId: 'viewer', videoId: 'v1', videoTitle: 'Lesson v1', videoDuration: 300, channelId: 'ch', channelName: 'Channel ch', firstWatchedAt: AT, lastWatchedAt: AT, watchCount: 1, progress: 60, completed: false, percentageWatched: 20 },
		}),
		subtitles: new RecordBucket('subtitles', { 'v1/metadata.json': { videoId: 'v1', tracks: videos.v1!.subtitles, version: 1, pending: [pendingArabic] } }),
		LIVE_MEDIA: new MemoryBucket(), LIVE_PUBLIC_HOST: 'live.test', LIVE_INGEST_SECRET: 'synthetic-secret',
		ZONE: 'images', image_storage_key: 'synthetic-key', MEDIA_PUBLIC_HOST: 'media.test', MEDIA_SIGN_KEY: 'sign-key', bunny_hostname: 'bunny.test', bunny_stream_library_id: '1', 'bunny-stream-key': 'key', WEBSOCKET_URL: 'https://realtime.test', Issuer: ISSUER, ClientId: 'client-1', ENVIRONMENT: 'qa', INTERNAL_API_KEY: 'k'.repeat(40), CORS_ORIGINS: '', LOG_LEVEL: 'error',
	};
	const index = async (kind: 'video' | 'channel' | 'playlist' | 'stream', records: Record<string, Json>, prefix = '') => {
		const bucket = kind === 'video' || kind === 'stream' ? env.videos : env[`${kind}s`];
		for (const [id, record] of Object.entries(records)) {
			const version = bucket.uploaded.get(`${prefix}${id}`).getTime();
			if (kind === 'stream') await syncLiveMetadata(search as never, id, record, version);
			else await syncSearchDocument(search as never, kind, id, record, { version });
			await syncOwnership(search as never, kind, id, record, Date.now(), version);
		}
		search.db.prepare('INSERT OR REPLACE INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').run(ownershipCompleteKey(kind), '1', 1);
	};
	await index('channel', channels);
	await index('video', videos);
	await index('playlist', playlists);
	await index('stream', streams, 'livestream:');
	await syncSearchDocument(search as never, 'post', POST, postRecord(POST), { version: 1, channelIdFromKey: 'ch' });

	// What the channel's team and the admins keep for it
	await env.subtitles.put(captionDraftKey('v1', 'fr'), JSON.stringify({ v: 1, videoId: 'v1', language: 'fr', version: 1, kind: 'source', origin: 'transcription', edited: false, cues: [{ id: 'c1', startMs: 0, endMs: 3000, segments: [{ type: 'speech', text: 'La patience' }] }], createdAt: AT, updatedAt: AT, updatedBy: 'owner' }));
	search.db.prepare("INSERT INTO billing_subscriptions (id, user_id, tier_id, tier_name, provider, mode, status, comp_by, comp_reason, last_event_at, entitlement_synced, created_at, updated_at) VALUES ('bsub_1', 'viewer', 'free', 'Free', 'manual', 'live', 'active', ?, 'A gift', ?, 1, ?, ?)").run(mark('billing.compBy'), AT, AT, AT);
	for (const id of ['owner', TEAM_ADMIN]) await recordCreatorTermsAcceptance(search as never, id);
	await assignTier(search as never, 'owner', 'unlimited', mark('tier.assignedBy'));
	await env.subtitles.put(pendingSubtitleKey('v1', pendingArabic), '1\n00:00:01,000 --> 00:00:02,000\nالصبر\n');
	await env.global_settings.put('config/i18n-config.json', JSON.stringify({ locales: [{ code: 'en', name: 'English', direction: 'ltr' }], fallbackLocale: 'en', cacheMaxAge: 60, version: '1', ...people('i18nConfig') }));
	await env.global_settings.put('translations/metadata.json', JSON.stringify({ version: '1', locales: ['en'], defaultLocale: 'en', updatedAt: AT, checksums: {}, sections: [], ...people('i18nMetadata') }));
	await grantSite(env as never, 'ch', { slug: 'lessons', tier: 'white-label', actor: mark('site.grantedBy') });
	const { page } = await createPage(env as never, 'ch', { slug: 'about-us', title: { en: 'About us' }, blocks: { en: [{ id: 'b1', type: 'divider' }] } } as never, mark('page.updatedBy'));
	await updatePage(env as never, 'ch', page.id, { status: 'published' }, mark('page.updatedBy'), null);
	await adminUpdateSite(env as never, 'ch', { status: 'live', actor: mark('site.updatedBy') });
	const rss = await insertSource(env as never, { channelId: 'ch', network: 'rss', address: 'https://blog.test/feed.xml', label: 'Blog', auth: 'recorded', socialAccountId: null, ytImportId: null, permission: { by: mark('source.permission'), note: 'n' }, schedule: 'daily', createdBy: mark('source.createdBy') });
	const season = await createSeason(search as never, { kind: 'ramadan', title: { en: 'Ramadan', ar: 'رمضان' }, source: { en: 'Admin', ar: 'الإدارة' }, startsOn: '2026-12-01', endsOn: '2026-12-20', items: [{ type: 'video', id: 'v1' }] }, mark('season.updatedBy'));
	search.db.prepare("UPDATE islamic_seasons SET state = 'published' WHERE id = ?").run(season.id);
	search.db.prepare("INSERT INTO admin_deletions (kind, target_id, title, channel_id, deleted_at, deleted_by, reason) VALUES ('video', 'gone', 'An old lesson', 'ch', ?, ?, ?)").run(new Date().toISOString(), mark('trash.deletedBy'), OWNER_DELETE_REASON);

	// What the viewer keeps in their library and what they follow
	notifications.raw.exec(`INSERT INTO liked_videos VALUES ('viewer', 'v1', 1); INSERT INTO saved_posts (user_id, post_id, channel_id, saved_at) VALUES ('viewer', '${POST}', 'ch', 1);
		INSERT INTO channel_subscriptions (channel_id, subscriber_channel_id, user_id, id, created_at) VALUES ('ch', 'viewer-ch', 'viewer', 'sub-1', '${AT}'), ('ch', '${mark('subscription.channelId')}', '${mark('subscription.userId')}', 'sub-2', '${AT}')`);

	const pending: Promise<unknown>[] = [];
	const call = async (method: string, path: string, { as, body, headers = {} }: { as?: string; body?: unknown | FormData; headers?: Record<string, string> } = {}) => {
		const res = await worker.fetch(
			new Request(`https://videos.test${path}`, {
				method,
				...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
				headers: { ...(body === undefined || body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(as ? { Authorization: `Bearer ${await sign(as)}` } : {}), ...headers },
			}),
			env as never,
			{ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never,
		);
		const text = await res.text();
		while (pending.length) await Promise.allSettled(pending.splice(0));
		let parsed: Json | null = null;
		try { parsed = JSON.parse(text); } catch { /* not JSON */ }
		return { status: res.status, headers: res.headers, text, body: parsed as Json };
	};
	/** Every GET route of the API's own description */
	const getRoutes = async (): Promise<string[]> => {
		const { body } = await call('GET', '/openapi.json');
		return Object.keys(body.paths).filter((path) => body.paths[path].get);
	};
	return { env, call, getRoutes, sitePage: page.id, rssSource: rss.id };
}

/** Where in an answer ids stand that no answer may hold: `result.likes[].userId = video.likes.userId` */
export function marksIn(value: unknown, at = ''): string[] {
	if (typeof value === 'string') return value.includes(MARK) ? [`${at || '(text)'} = ${value.slice(0, 80)}`] : [];
	if (Array.isArray(value)) return [...new Set(value.flatMap((item) => marksIn(item, `${at}[]`)))];
	if (!value || typeof value !== 'object') return [];
	return Object.entries(value).flatMap(([key, item]) => [...(key.includes(MARK) ? [`${at}.{key} = ${key}`] : []), ...marksIn(item, at ? `${at}.${key}` : key)]);
}
