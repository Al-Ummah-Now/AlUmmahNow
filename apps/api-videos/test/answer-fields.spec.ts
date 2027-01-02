/**
 * Answers send only the fields they need (src/lib/answerFields.ts). Every stored record of the test world names other
 * people in each field that can hold a person, and in one that no code knows: none of those ids may be in an answer.
 */
import { test, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MARK, POST, COMMENT, POST_COMMENT, POST_REPLY, TEAM_ADMIN, WATCH_LATER, answerWorld, broadcasts, marksIn, ownLike, useWorker, videoRecord } from './answer-fields-world';
import { likesAskForChannels, ownLikes } from '../src/lib/answerFields';

useWorker();

type World = Awaited<ReturnType<typeof answerWorld>>;
const READERS = [undefined, 'viewer', 'moderator', 'owner'] as const;
const nameOf = (reader: string | undefined) => reader ?? 'guest';

/** What an answer says; a page or a file as its text */
const marksOf = (answer: { body: unknown; text: string }) => marksIn(answer.body ?? answer.text);

/** The ids of the test world, by the name of a path's parameter */
const PARAMS: Record<string, (path: string) => string> = {
	id: (path) => (path.startsWith('/api/videos') ? 'v1' : path.startsWith('/api/channels') ? 'ch' : path.startsWith('/api/playlists') ? 'pl' : path.startsWith('/api/live') ? 'ls1' : path.startsWith('/api/profiles') ? 'owner' : 'x1'),
	videoId: () => 'v1', channelId: () => 'ch', cid: () => COMMENT, postId: () => POST, commentId: () => POST_COMMENT, handle: (path) => (path.includes('/users/') ? 'owner' : 'ch'),
	language: () => 'en', category: () => 'hadith_studies', locale: () => 'en', kind: () => 'videos', sectionId: () => 'sec1', collectionType: () => 'playlist', collectionId: () => 'pl',
};
const QUERIES: Record<string, string> = { '/api/videos/search': '?query=patience', '/api/search': '?q=patience', '/api/search/suggestions': '?q=pat', '/api/videos/{id}/playback': '?failed=bunny&reason=network', '/api/playlists/upload-adds': '?videoIds=v1' };

/** A channel's team reads who is in it, and who changed it (members.view): those routes name people on purpose. */
const TEAM = new Set(['/api/channels/{id}/members', '/api/channels/{id}/audit']);
/** A person's own copy of their data: the team of a channel they own is part of it. */
const OWN_COPY = '/api/privacy/export';
/** The team of their own channel, and a field the export does not know: a copy is complete */
const OWN_RECORDS = /^channels\[\]\.members\[\]|\.notInTheCode = /;

/** Each of these answers, and a field that shows it holds its records */
const LISTS: [path: string, holds: RegExp, readers?: readonly (string | undefined)[]][] = [
	['/api/videos', /"id":"v1"/],
	['/api/videos?limit=3&sort=views', /"id":"v1"/],
	['/api/videos/search?query=patience', /"id":"v1"/],
	['/api/videos/v1', /"likesCount":3/],
	['/api/videos/v1/comments', new RegExp(COMMENT)],
	['/api/videos/v1/subtitles', /"id":"sub"/],
	['/api/shorts', /"id":"s1"/],
	['/api/trending', /"id":"v1"/],
	['/api/recommendations', /"id":"v1"/],
	['/api/videos/sections/recent', /"id":"v1"/],
	['/api/videos/sections/popular', /"id":"v1"/],
	['/api/videos/sections/trending', /"id":"v1"/],
	['/api/videos/sections/by-category/hadith_studies', /"id":"v1"/],
	['/api/search?q=patience', /"id":"v1"/],
	['/api/channels/ch', /"name":"Channel ch"/],
	['/api/channels/by-handle/ch', /"name":"Channel ch"/],
	['/api/channels/ch/videos', /"id":"v1"/],
	['/api/channels/ch/shorts', /"id":"s1"/],
	['/api/channels/ch/live', /"id":"ls1"/],
	['/api/channels/ch/playlists', /"id":"pl"/],
	['/api/channels/ch/sections/populated', /"id":"v1"/],
	['/api/playlists', /"id":"pl"/],
	['/api/playlists/pl', /"id":"pl"/],
	['/api/playlists/pl?includeVideos=true', /"id":"v1"/],
	['/api/playlists/pl/queue', /"id":"v1"/],
	['/api/live-streams', /"id":"ls1"/],
	['/api/live-streams/ls1', /"likesCount":1/],
	['/api/community/channels/ch/posts', new RegExp(POST)],
	[`/api/community/channels/ch/posts/${POST}`, new RegExp(POST)],
	[`/api/community/posts/${POST}`, /"channelId":"ch"/],
	[`/api/community/channels/ch/posts/${POST}/comments`, new RegExp(POST_COMMENT)],
	[`/api/community/channels/ch/posts/${POST}/comments/${POST_COMMENT}/replies`, new RegExp(POST_REPLY)],
	['/api/users/by-handle/owner', /"handle":"owner"/],
	['/api/users/by-handle/owner/subscriptions', /"id":"ch"/],
	['/api/profile/subscriptions/feed', /"id":"v1"/, ['viewer']],
	['/api/library/liked', /"id":"v1"/, ['viewer']],
	['/api/library/saved-posts', new RegExp(POST), ['viewer']],
	['/api/library/watch-later', /"id":"v1"/, ['viewer']],
	[`/api/playlists/${WATCH_LATER}`, /"systemType"/, ['viewer']],
	['/api/watch-history', /"videoId":"v1"/, ['viewer']],
	['/api/channels/ch/owner', /"handle":"ch"/, ['owner']],
	['/api/channels/ch/content', /"id":"v1"/, ['owner']],
	['/api/channels/ch/tabs', /"defaultTab":"home"/],
	['/api/channels/ch/design', /"accent":"#1f8a70"/],
	['/api/channels/ch/design/draft', /"history":\[\{"version":1/, ['owner']],
	['/api/channels/ch/content/deleted', /"id":"gone"/, ['owner']],
	['/api/videos/v1/chapters', /"title":"Opening"/],
	['/api/videos/v1/captions/drafts/fr', /La patience/, ['owner']],
	['/api/i18n/config', /"cacheMaxAge":60/],
	['/api/i18n/metadata', /"checksums"/],
	['/api/islamic/season?date=2026-12-05', /"kind":"ramadan"/],
	['/api/sites/channel/ch', /"slug":"lessons"/, ['owner']],
	['/api/sites/channel/ch/pages', /"slug":"about-us"/, ['owner']],
	['/api/social/channel/ch', /"address":"https:\/\/blog.test\/feed.xml"/, ['owner']],
	['/api/me/billing', /"compReason":"A gift"/, ['viewer']],
];

describe('answers carry their own fields only', () => {
	it('every list and page that holds records', async () => {
		const world = await answerWorld();
		const found: string[] = [];
		for (const [path, holds, readers = READERS] of LISTS) {
			for (const reader of readers) {
				const answer = await world.call('GET', path, { as: reader });
				if (answer.status !== 200 || !holds.test(answer.text)) found.push(`${path}, ${nameOf(reader)}: not its records, ${answer.status} ${answer.text.slice(0, 200)}`);
				found.push(...marksOf(answer).map((at) => `${path}, ${nameOf(reader)}: ${at}`));
			}
		}
		assert.deepEqual(found, []);
	});

	it("every GET route of the API's description", async () => {
		const world = await answerWorld();
		const routes = (await world.getRoutes()).filter((route) => !route.startsWith('/internal') && !route.startsWith('/test'));
		assert.ok(routes.length > 100);
		const found: string[] = [];
		for (const reader of READERS) {
			for (const route of routes) {
				if (TEAM.has(route)) continue;
				const path = route.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(PARAMS[name]?.(route) ?? 'x1')) + (QUERIES[route] ?? '');
				const marks = marksOf(await world.call('GET', path, { as: reader }));
				found.push(...(route === OWN_COPY ? marks.filter((at) => !OWN_RECORDS.test(at)) : marks).map((at) => `${route}, ${nameOf(reader)}: ${at}`));
			}
		}
		assert.deepEqual(found, []);
	});

	it('the routes outside that description', async () => {
		const world = await answerWorld();
		for (const path of ['/api/sitemap', '/api/sitemap/videos', '/api/sitemap/channels', '/api/sitemap/playlists', '/api/channels/ch/support', '/api/sites/by-channel/ch', '/api/me/support', '/api/me/tier']) {
			for (const reader of READERS) assert.deepEqual(marksOf(await world.call('GET', path, { as: reader })), [], `${path}, ${nameOf(reader)}`);
		}
	});

	it("a channel's own site, for its visitors and its editors", async () => {
		const world = await answerWorld();
		const { primaryHost } = (await world.call('GET', '/api/sites/channel/ch', { as: 'owner' })).body;
		const reads: [path: string, holds: RegExp, as?: string][] = [
			[`/api/sites/by-host/${primaryHost}`, /"accent":"#1f8a70"/],
			[`/api/sites/by-host/${primaryHost}/pages/about-us`, /"title":\{"en":"About us"/],
			[`/api/sites/by-host/${primaryHost}/home`, /"page":/],
			[`/api/sites/channel/ch/pages/${world.sitePage}`, /"revisions":\[\{/, 'owner'],
		];
		for (const [path, holds, as] of reads) {
			const answer = await world.call('GET', path, { as });
			assert.equal(answer.status, 200, `${path}: ${answer.text.slice(0, 200)}`);
			assert.match(answer.text, holds, path);
			assert.deepEqual(marksOf(answer), [], path);
		}
	});

	it('the answer to a save, and what open pages are told', async () => {
		const world = await answerWorld();
		const saves: [method: string, path: string, as: string, body?: unknown, headers?: Record<string, string>][] = [
			['POST', '/api/videos/v1/likes', 'viewer', {}, { channelId: 'viewer-ch' }],
			['DELETE', '/api/videos/v1/likes', 'viewer', undefined, { channelId: 'viewer-ch' }],
			['POST', '/api/videos/v1/comments', 'viewer', { text: 'Thank you' }, { channelId: 'viewer-ch' }],
			['PUT', `/api/videos/v1/comments/${COMMENT}`, 'writer', { text: 'Thank you all' }, { channelId: 'writer-ch' }],
			['PUT', '/api/videos/v1', 'owner', { title: 'Lesson one' }, { channelId: 'ch' }],
			['PUT', '/api/channels/ch', 'owner', { name: 'Channel one' }, { channelId: 'ch' }],
			['PATCH', '/api/playlists/pl', 'owner', { title: 'Series' }, { channelId: 'ch' }],
			['POST', '/api/playlists', 'owner', { title: 'New series', videos: ['v1'] }, { channelId: 'ch' }],
			['PATCH', '/api/live-streams/ls1', 'owner', { title: 'Lesson tonight' }, { channelId: 'ch' }],
			['PUT', `/api/community/channels/ch/posts/${POST}`, 'owner', { pinned: true }, { channelId: 'ch' }],
			['POST', `/api/community/channels/ch/posts/${POST}/comments`, 'viewer', { content: 'Thanks' }, { channelId: 'viewer-ch' }],
			['PUT', `/api/community/channels/ch/posts/${POST}/comments/${POST_COMMENT}`, 'writer', { content: 'Thanks to all' }, { channelId: 'writer-ch' }],
		];
		for (const [method, path, as, body, headers] of saves) {
			const answer = await world.call(method, path, { as, body, headers });
			assert.ok(answer.status < 300, `${method} ${path}: ${answer.status} ${answer.text.slice(0, 300)}`);
			assert.deepEqual(marksOf(answer), [], `${method} ${path}`);
		}
		// Saved by an admin of the channel: the record names them, the answer does not
		const file = (field: string, name: string, type: string, text: string, more: Record<string, string> = {}) => {
			const form = new FormData();
			form.set(field, new File([text], name, { type }));
			for (const [key, value] of Object.entries(more)) form.set(key, value);
			return form;
		};
		const photo = () => file('photo', 'photo.png', 'image/png', 'png');
		const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nPatience\n';
		const { body: tabs } = await world.call('GET', '/api/channels/ch/tabs');
		const team: [method: string, path: string, body?: unknown][] = [
			['PUT', '/api/channels/ch/tabs', { tabs: (tabs.result?.config ?? tabs).tabs, defaultTab: 'videos' }],
			['PUT', '/api/channels/ch/avatar', photo()],
			['PUT', '/api/channels/ch/cover', photo()],
			['POST', '/api/community/channels/ch/posts', { type: 'text', content: 'A new lesson on patience' }],
			['POST', '/api/live-streams', { title: 'Lesson tomorrow', description: 'On patience', scheduledStartTime: '2030-01-01T18:00:00.000Z' }],
			['POST', '/api/videos/v1/subtitles', file('subtitle', 'de.vtt', 'text/vtt', vtt, { language: 'de', label: 'Deutsch' })],
			['PUT', '/api/videos/v1/subtitles/de/default'],
			['POST', '/api/videos/v1/subtitles/ar/pending/accept'],
			['POST', '/api/videos/v1/captions/drafts/fr/publish', { baseVersion: 1 }],
			['PUT', '/api/sites/channel/ch', { name: { en: 'Lessons' } }],
			['POST', '/api/sites/channel/ch/pages', { slug: 'team', title: { en: 'Team' } }],
			['PUT', `/api/sites/channel/ch/pages/${world.sitePage}`, { title: { en: 'About' } }],
			['POST', `/api/sites/channel/ch/pages/${world.sitePage}/restore`, { index: 0 }],
			['POST', '/api/social/channel/ch/rss-sources', { address: 'https://another.test/feed.xml' }],
			['PATCH', `/api/social/channel/ch/rss-sources/${world.rssSource}`, { label: 'The blog' }],
		];
		const found: string[] = [];
		for (const [method, path, body] of team) {
			const answer = await world.call(method, path, { as: TEAM_ADMIN, body, headers: /^\/api\/(sites|social)/.test(path) ? {} : { channelId: 'ch' } });
			if (answer.status >= 300) found.push(`${method} ${path}: ${answer.status} ${answer.text.slice(0, 300)}`);
			found.push(...marksOf(answer).map((at) => `${method} ${path}: ${at}`));
		}
		assert.deepEqual(found, []);
		for (const path of ['/api/profile/avatar', '/api/profile/cover']) {
			const answer = await world.call('PUT', path, { as: 'viewer', body: photo() });
			assert.ok(answer.status < 300, `${path}: ${answer.status} ${answer.text.slice(0, 300)}`);
			assert.deepEqual(marksOf(answer), [], path);
		}
		const told = broadcasts.filter(({ message }) => /^video_(un)?liked$/.test(message.type));
		assert.equal(told.length, 2);
		for (const { message } of told) assert.ok(!JSON.stringify(message).includes('viewer'), 'a like is told as a number');
		for (const { channel, message } of broadcasts) assert.deepEqual(marksIn(message), [], channel);
	});
});

describe("the watch page's likes", () => {
	const likesOf = async (world: World, as?: string, headers?: Record<string, string>) => (await world.call('GET', '/api/videos/v1', { as, headers })).body;
	const setLikes = (world: World, likes: unknown[]) => world.env.videos.put('v1', JSON.stringify(videoRecord('v1', { likes })));
	const like = (userId: string, channelId?: string) => ({ id: `${userId}-${channelId}`, userId, channelId, entityId: 'v1', dateCreated: '2026-12-01T00:00:00.000Z' });

	it('the number of all, and the asking viewer’s own in the stored shape', async () => {
		const world = await answerWorld();
		const own = await likesOf(world, 'viewer');
		assert.equal(own.likesCount, 3);
		assert.deepEqual(own.likes, [ownLike('v1')]);
		for (const reader of [undefined, 'moderator', 'owner']) {
			const { likes, likesCount } = await likesOf(world, reader);
			assert.deepEqual({ likes, likesCount }, { likes: [], likesCount: 3 }, nameOf(reader));
		}
	});

	it('of a channel they act for, theirs whoever of its team made it', async () => {
		const world = await answerWorld();
		await setLikes(world, [like('owner', 'ch'), like('writer', 'writer-ch'), like('viewer', 'user:viewer')]);
		for (const [reader, channels] of [['moderator', ['ch']], ['owner', ['ch']], ['writer', ['writer-ch']], ['viewer', ['user:viewer']]] as const) {
			const { likes, likesCount } = await likesOf(world, reader);
			assert.equal(likesCount, 3);
			assert.deepEqual(likes.map((l: { channelId: string }) => l.channelId), channels, reader);
			assert.ok(likes.every((l: { userId: string }) => l.userId === reader), reader);
		}
	});

	it('the index of channels does not answer: their own, and those of the channel the request names', async () => {
		const world = await answerWorld();
		await setLikes(world, [like('owner', 'ch'), like('moderator', 'user:moderator')]);
		const prepare = world.env.SEARCH_DB.prepare.bind(world.env.SEARCH_DB);
		world.env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('UNION SELECT channel_id AS id FROM channel_access')) throw new Error('D1 is overloaded');
			return prepare(sql);
		};
		assert.deepEqual((await likesOf(world, 'moderator')).likes.map((l: { channelId: string }) => l.channelId), ['user:moderator']);
		assert.deepEqual((await likesOf(world, 'moderator', { channelId: 'ch' })).likes.map((l: { channelId: string }) => l.channelId), ['ch', 'user:moderator']);
	});

	it('is an answer for one viewer, never a shared one', async () => {
		const world = await answerWorld();
		for (const reader of READERS) assert.match((await world.call('GET', '/api/videos/v1', { as: reader })).headers.get('cache-control') ?? '', /private, no-store/);
	});

	it('asks for the channels only where a like may be theirs through one', () => {
		const other = like('writer', 'writer-ch');
		assert.equal(likesAskForChannels([other], 'viewer'), true);
		for (const likes of [undefined, [], [like('writer', 'user:writer')], [like('writer')], [like('writer', 'writer')], [like('viewer', 'viewer-ch')]]) assert.equal(likesAskForChannels(likes, 'viewer'), false);
		assert.equal(likesAskForChannels([other], undefined), false);
		assert.deepEqual(ownLikes([other], undefined, new Set(['writer-ch'])), []);
		assert.deepEqual(ownLikes([like('writer', 'user:writer')], 'viewer', new Set(['user:writer'])), [], 'a like made as a person is that person’s');
	});
});

test('a list kept for every visitor holds nothing of the one who filled it', async () => {
	const kept = new Map<string, string>();
	const before = Object.getOwnPropertyDescriptor(globalThis, 'caches');
	const store = {
		match: async (key: Request | string) => { const body = kept.get(typeof key === 'string' ? key : key.url); return body === undefined ? undefined : new Response(body, { headers: { 'Content-Type': 'application/json' } }); },
		put: async (key: Request | string, response: Response) => void kept.set(typeof key === 'string' ? key : key.url, await response.text()),
		delete: async () => false,
	};
	Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: store, open: async () => store } });
	try {
		const world = await answerWorld();
		for (const reader of ['viewer', undefined, 'owner', undefined]) for (const [path, , readers] of LISTS) if (!readers) await world.call('GET', path, { as: reader });
		assert.ok([...kept.values()].some((body) => body.includes('"v1"')), 'a list is kept');
		for (const [key, body] of kept) {
			assert.ok(!body.includes(MARK), key);
			assert.ok(!/"(viewerHasLiked|viewerPollVote|isLiked|isSubscribed)":true|"likes":\[\{/.test(body), key);
		}
	} finally {
		if (before) Object.defineProperty(globalThis, 'caches', before);
		else delete (globalThis as { caches?: unknown }).caches;
	}
});
