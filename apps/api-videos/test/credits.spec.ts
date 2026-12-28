/** The channels credited on a video, on every answer that shows it (AUN-958, R11–R13, R20, R21), through the mounted app. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { VIEWER_BLOCKS_HEADER, encodeViewerBlocks, forgetFeatureSwitches, syncLiveMetadata, syncOwnership, syncSearchDocument } from '@al-ummah/shared-types';
import { subscribe } from '../src/lib/subscription-store';
import { resetHomeCacheForTests } from '../src/lib/ranking/homeCache';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { WatchHistoryRepository } from '../src/endpoints/watch-history/user-entries';
import { cappedCacheControl, creditedChannels } from '../src/lib/credits';
import { MemoryBucket, videoFixture } from './helpers';
import { DAY, channel, setup, useCollaborationsApp } from './collaborations-app';

useCollaborationsApp();

const LIVE = { id: 's1', userId: 'owner', channelId: 'a', title: 'Stream', description: '', status: 'ended', isPublic: true, playbackId: 'p', streamKeyId: 'k', vodUrl: 'https://x.example/v.m3u8', dateCreated: '2026-12-01T00:00:00Z', dateModified: '2026-12-01T00:00:00Z', actualStartTime: '2026-12-01T00:00:00Z', actualEndTime: '2026-12-01T01:00:00Z', viewerCount: 0, peakViewerCount: 0 };

/** What a row of the home page asks of a video. */
const SHOWN = { thumbnailUrl: 'https://img.example/t.jpg', duration: 600, width: 1920, height: 1080, language: 'en', uploadStatus: 'ready' };

/** a's v1 credits c, then b; v2 credits nobody. The viewer has both in every list of theirs. */
async function world(options: { on?: boolean; home?: boolean; v1?: Record<string, unknown> } = {}) {
	const t = await setup(options);
	const date = new Date(Date.now() - 2 * DAY).toISOString();
	const publish = (id: string, extra: Record<string, unknown> = {}) => syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`, { nameLocalized: { en: `Name ${id}`, ar: `قناة ${id}` }, ...extra }), { version: Date.now() });
	for (const id of ['a', 'b', 'c', 'd']) await publish(id, id === 'b' ? { isVerified: true, avatarUrl: 'https://img.example/b.jpg', subscribersCount: 7 } : {});
	for (const id of ['v1', 'v2']) {
		await t.video(id, { dateCreated: date, visibility: 'public', isPublic: true, categories: ['education'], ...SHOWN, ...(id === 'v1' ? options.v1 : {}) });
		await syncSearchDocument(t.db, 'video', id, JSON.parse(await (await t.videos.get(id))!.text()), { version: Date.now() });
	}
	if (options.home) {
		// A row of the home page needs a few videos
		for (let n = 10; n < 24; n++) {
			await t.video(`w${n}`, { dateCreated: new Date(Date.now() - n * DAY).toISOString(), channelId: `w${n}`, ...SHOWN });
			await syncSearchDocument(t.db, 'video', `w${n}`, JSON.parse(await (await t.videos.get(`w${n}`))!.text()), { version: Date.now() });
		}
		t.sql.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('featured', 1, 0, 0), ('new', 2, 1, 0), ('trending', 3, 0, 0), ('popular', 4, 0, 0), ('categories', 5, 0, 0)");
		await runDiscoveryRank(t.env as never, Date.now());
		resetHomeCacheForTests();
	}
	const credit = (itemId: string, channelId: string, position: number, kind = 'video') =>
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, position, analytics, invited_by, invited_at, expires_at, answered_at) VALUES (?1, ?2, ?3, 'a', ?4, 'accepted', ?5, 0, 'owner', ?6, ?6, ?6)").run(`${itemId}-${channelId}`, kind, itemId, channelId, position, date);
	credit('v1', 'b', 1);
	credit('v1', 'c', 0);
	await syncLiveMetadata(t.db, 's1', LIVE, 1);
	await syncOwnership(t.db, 'stream', 's1', LIVE, Date.now(), 1);
	credit('s1', 'b', 0, 'stream');
	await t.videos.put('livestream:s1', JSON.stringify(LIVE));
	const history = new MemoryBucket();
	const repo = new WatchHistoryRepository(history as unknown as R2Bucket);
	for (const id of ['v1', 'v2']) await repo.putObject(`viewer:${id}`, { id: `viewer:${id}`, userId: 'viewer', videoId: id, videoTitle: `Video ${id}`, videoDuration: 600, channelId: 'a', channelName: 'Name a', firstWatchedAt: date, lastWatchedAt: date, watchCount: 1, progress: 100, completed: false, percentageWatched: 20 } as never);
	const playlist = { id: 'pl', userId: 'owner', channelId: 'a', title: 'Mix', videos: ['v1', 'v2'], isPublic: true, dateCreated: date, dateModified: date };
	Object.assign(t.env, { watch_history: history, profiles: new MemoryBucket({ viewer: { id: 'viewer' }, bee: { id: 'bee' } }), playlists: new MemoryBucket({ pl: playlist }) });
	await subscribe(t.notifications as never, channel('a', 'owner') as never, { userId: 'viewer' });
	return { ...t, publish, credit };
}

/** Every object of an answer that has names. */
function named(body: unknown): Array<Record<string, any>> {
	if (!body || typeof body !== 'object') return [];
	return [...('collaborators' in body ? [body as Record<string, any>] : []), ...Object.values(body).flatMap(named)];
}

/** The credited channel ids on each object of the answer that is the video, wherever it stands. */
function namesOn(body: unknown, id = 'v1'): Array<string[] | undefined> {
	const found: Array<string[] | undefined> = [];
	const walk = (x: any) => {
		if (!x || typeof x !== 'object') return;
		if (!Array.isArray(x) && (x.videoId ?? x.id) === id && ('title' in x || 'videoTitle' in x) && x.channelId) found.push(x.collaborators?.map((c: any) => c.id));
		Object.values(x).forEach(walk);
	};
	walk(body);
	return found;
}

const LISTS: Record<string, [user: string | null, path: string]> = {
	'the latest videos': [null, '/api/videos'],
	'the latest videos, versioned path': [null, '/api/v1/videos'],
	'a channel’s videos': [null, '/api/channels/a/videos'],
	'a channel’s videos by filter': [null, '/api/videos?channelId=a'],
	'home': [null, '/api/discovery/home'],
	'trending': [null, '/api/trending'],
	'search': [null, '/api/search?q=Video'],
	'title search': [null, '/api/videos/search?q=Video'],
	'a playlist': [null, '/api/playlists/pl?includeVideos=true'],
	'a playlist’s queue': [null, '/api/playlists/pl/queue'],
	'watch history': ['viewer', '/api/watch-history'],
	'continue watching': ['viewer', '/api/continue-watching'],
	'the subscriptions feed': ['viewer', '/api/profile/subscriptions/feed'],
	'the owner’s own videos': ['owner', '/api/channels/a/content'],
};

describe('credited channels on a video', () => {
	const g = globalThis as unknown as { caches?: unknown };
	const saved = g.caches;
	beforeEach(() => {
		const kept = new Map<string, string>();
		g.caches = { default: {
			match: async (url: string | Request) => { const hit = kept.get(String((url as Request).url ?? url)); return hit === undefined ? undefined : new Response(hit); },
			put: async (url: string | Request, res: Response) => void kept.set(String((url as Request).url ?? url), await res.text()),
			delete: async (url: string | Request) => kept.delete(String((url as Request).url ?? url)),
		} };
	});
	afterEach(() => { g.caches = saved; });

	it('its own answer names them in the owner’s order, with subscribers and whether the viewer follows', async () => {
		const t = await world();
		await subscribe(t.notifications as never, channel('b', 'bee') as never, { userId: 'viewer' });
		const signedOut = await t.call(null, 'GET', '/api/videos/v1');
		assert.equal(signedOut.status, 200, signedOut.text);
		assert.deepEqual(signedOut.body.collaborators, [
			{ id: 'c', name: 'Name c', nameLocalized: { en: 'Name c', ar: 'قناة c' }, handle: 'c', isVerified: false, subscriberCount: 0 },
			{ id: 'b', name: 'Name b', nameLocalized: { en: 'Name b', ar: 'قناة b' }, handle: 'b', avatarUrl: 'https://img.example/b.jpg', isVerified: true, subscriberCount: 7 },
		]);
		assert.equal(signedOut.body.channelId, 'a', 'its own channel is unchanged');
		const signedIn = await t.call('viewer', 'GET', '/api/videos/v1');
		assert.deepEqual(signedIn.body.collaborators.map((c: any) => [c.id, c.isSubscribed]), [['c', false], ['b', true]]);
	});

	for (const [name, [user, path]] of Object.entries(LISTS)) {
		it(`${name}: names on the video that has them, no field on the other`, async () => {
			const t = await world({ home: name === 'home' });
			const res = await t.call(user, 'GET', path);
			assert.equal(res.status, 200, res.text);
			const on = namesOn(res.body);
			assert.ok(on.length > 0, `the video is in the answer: ${res.text.slice(0, 400)}`);
			for (const ids of on) assert.deepEqual(ids, ['c', 'b']);
			for (const ids of namesOn(res.body, 'v2')) assert.equal(ids, undefined);
			assert.doesNotMatch(res.text, /"collaborators":\[\]/);
		});
	}

	// Its own mark, what an import recorded, and a category for kids
	const FOR_KIDS = { mark: { madeForKids: true }, import: { importedFrom: { platform: 'youtube', videoId: 'x', madeForKids: true } }, category: { category: 'islamic_kids' } };
	it('a video made for kids says so wherever it has names, so that they are not links', async () => {
		// No answer kept from the round before
		g.caches = undefined;
		for (const [why, extra] of Object.entries(FOR_KIDS)) {
			for (const [name, [user, path]] of Object.entries({ ...LISTS, 'to play it': [null, '/api/videos/v1/play'], itself: [null, '/api/videos/v1'], recommendations: [null, '/api/recommendations'] } as typeof LISTS)) {
				const t = await world({ home: name === 'home', v1: extra });
				// A category counts while the age rules are on, as on the video's own page
				t.sql.db.exec("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('ageRules', 1, 1, 'admin', 'now')");
				forgetFeatureSwitches();
				const res = await t.call(user, 'GET', path);
				assert.equal(res.status, 200, res.text);
				const on = named(res.body).filter((x) => (x.videoId ?? x.id) === 'v1');
				assert.ok(on.length > 0, `${why}, ${name}: ${res.text.slice(0, 300)}`);
				for (const item of on) assert.equal(item.madeForKids, true, `${why}, ${name}`);
			}
		}
	});

	it('watch history names nobody on a video the viewer can’t open any more, searched or not', async () => {
		const t = await world();
		const record = JSON.parse(await (await t.videos.get('v1'))!.text());
		for (const query of ['', '?q=Video']) {
			for (const [state, extra] of Object.entries({ private: { isPublic: false, visibility: 'private' }, rejected: { review: { status: 'rejected', reviewId: 'r' } }, trashed: { isDeleted: true }, hidden: { isHidden: true } })) {
				await t.videos.put('v1', JSON.stringify({ ...record, ...extra }));
				const { body, text } = await t.call('viewer', 'GET', `/api/watch-history${query}`);
				assert.deepEqual(namesOn(body), [undefined], `${state} ${query}: the entry is there without names`);
				assert.doesNotMatch(text, /Name [bc]|"handle"/, state);
				assert.deepEqual(named((await t.call('viewer', 'GET', '/api/continue-watching')).body), [], state);
			}
			await t.videos.delete('v1');
			assert.deepEqual(namesOn((await t.call('viewer', 'GET', `/api/watch-history${query}`)).body), [undefined]);
			await t.videos.put('v1', JSON.stringify(record));
			assert.deepEqual(namesOn((await t.call('viewer', 'GET', `/api/watch-history${query}`)).body), [['c', 'b']]);
		}
	});

	it('an answer with names is kept for a minute at most outside the API; one without keeps its time', async () => {
		g.caches = undefined;
		const over: string[] = [];
		for (const [name, path] of Object.entries({ play: '/api/videos/v1/play', shorts: '/api/shorts', trending: '/api/trending', home: '/api/discovery/home', videos: '/api/videos', search: '/api/search?q=Video', recommendations: '/api/recommendations', channel: '/api/channels/a/videos' })) {
			const t = await world({ home: true, v1: name === 'shorts' ? { duration: 30, width: 1080, height: 1920 } : {} });
			const { body, cache, text } = await t.call(null, 'GET', path);
			assert.ok(named(body).length > 0, `${name}: ${text.slice(0, 300)}`);
			if (Number(/max-age=(\d+)/.exec(cache ?? '')?.[1] ?? 0) > 60) over.push(`${name}: ${cache}`);
		}
		assert.deepEqual(over, []);
		const t = await world();
		assert.equal((await t.call(null, 'GET', '/api/videos/v2/play')).cache, 'public, max-age=300');
		assert.equal((await t.call(null, 'GET', '/api/videos/v1/play')).cache, 'public, max-age=60');
		// Explore has videos in a season's row only; the rule is by the answer, not by the route
		const app = new Hono();
		app.use('*', creditedChannels);
		app.get('/api/explore', (c) => c.json({ seasonal: [{ id: 'ramadan', title: { en: 'x' }, videos: [{ id: 'v1', title: 'Video v1', channelId: 'a' }] }] }, 200, { 'Cache-Control': 'public, max-age=120' }));
		const explore = await app.request('/api/explore', {}, t.env);
		assert.deepEqual([named(await explore.json()).length, explore.headers.get('cache-control')], [1, 'public, max-age=60']);
		assert.equal(cappedCacheControl('public, max-age=30, s-maxage=600, stale-while-revalidate=86400'), 'public, max-age=30, s-maxage=60');
		assert.equal(cappedCacheControl('private, no-store'), 'private, no-store');
	});

	it('a stream and its recording name theirs', async () => {
		const t = await world();
		const one = await t.call(null, 'GET', '/api/live-streams/s1');
		assert.equal(one.status, 200, one.text);
		assert.deepEqual(namesOn(one.body, 's1'), [['b']]);
		const list = await t.call(null, 'GET', '/api/live-streams');
		assert.deepEqual(namesOn(list.body, 's1'), [['b']], list.text);
	});

	it('a hidden channel and a removed credit are gone with the next answer, also from a page kept in the cache', async () => {
		const t = await world();
		const names = async () => namesOn((await t.call(null, 'GET', '/api/videos')).body);
		assert.deepEqual(await names(), [['c', 'b']]);
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'c'");
		assert.deepEqual(await names(), [['b']]);
		t.sql.db.exec("UPDATE collaborations SET state = 'removed', ended_at = 'now' WHERE id = 'v1-b'");
		assert.deepEqual(await names(), [undefined]);
	});

	it('no field while the switch is off, and none when the read fails: the video still opens', async () => {
		const off = await world({ on: false });
		assert.deepEqual(namesOn((await off.call(null, 'GET', '/api/videos/v1')).body), [undefined]);
		const broken = await world();
		const prepare = broken.sql.prepare.bind(broken.sql);
		broken.sql.prepare = ((sql: string) => {
			if (/JOIN collaborations/i.test(sql)) throw new Error('index away');
			return prepare(sql);
		}) as never;
		const res = await broken.call(null, 'GET', '/api/videos/v1');
		assert.equal(res.status, 200);
		assert.deepEqual(namesOn(res.body), [undefined]);
	});

	it('a video held or rejected by review reaches no credited channel and no list; its own channel still sees who is on it', async () => {
		for (const status of ['in_review', 'rejected']) {
			const t = await world();
			const record = JSON.parse(await (await t.videos.get('v1'))!.text());
			await t.videos.put('v1', JSON.stringify({ ...record, review: { status, reviewId: 'r' } }));
			for (const user of [null, 'bee']) {
				assert.equal((await t.call(user, 'GET', '/api/videos/v1')).status, 404, `${user} ${status}`);
				for (const path of ['/api/videos', '/api/channels/a/videos']) assert.deepEqual(namesOn((await t.call(user, 'GET', path)).body), [], `${user} ${status} ${path}`);
			}
			assert.deepEqual(namesOn((await t.call('owner', 'GET', '/api/videos/v1')).body), [['c', 'b']]);
		}
	});

	it('subscriptions that can’t be read cost only `isSubscribed`, not the names', async () => {
		const t = await world();
		const prepare = t.notifications.prepare.bind(t.notifications);
		t.notifications.prepare = ((sql: string) => {
			if (/FROM channel_subscriptions WHERE user_id = \?1 AND channel_id IN/i.test(sql)) throw new Error('database away');
			return prepare(sql);
		}) as never;
		const res = await t.call('viewer', 'GET', '/api/videos/v1');
		assert.equal(res.status, 200);
		assert.deepEqual(res.body.collaborators.map((c: any) => [c.id, 'isSubscribed' in c]), [['c', false], ['b', false]]);
	});

	it('one round trip to the index for a whole list', async () => {
		const t = await world();
		let trips = 0;
		const batch = t.sql.batch.bind(t.sql);
		t.sql.batch = ((statements: any[]) => {
			trips++;
			return batch(statements);
		}) as never;
		const read = async (path: string) => { trips = 0; await t.call(null, 'GET', path); return trips; };
		await read('/api/videos');
		const withNames = await read('/api/videos');
		t.env.FEATURES_FORCE_OFF = 'collaborations';
		assert.equal(withNames - (await read('/api/videos')), 1);
	});

	it('who blocked a credited channel does not get the video in lists; its direct link still opens', async () => {
		const t = await world({ home: true });
		t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('viewer', 'channel', 'b', 'x')");
		for (const path of ['/api/videos', '/api/search?q=Video', '/api/profile/subscriptions/feed', '/api/trending']) {
			const { status, body, text } = await t.call('viewer', 'GET', path);
			assert.equal(status, 200, text);
			assert.deepEqual(namesOn(body), [], path);
			assert.ok(namesOn(body, 'v2').length > 0, `${path} keeps the other video`);
		}
		assert.equal((await t.call('viewer', 'GET', '/api/videos/v1')).status, 200);
		// Signed out, from the device's own list
		for (const path of ['/api/videos', '/api/discovery/home']) {
			const guest = await t.call(null, 'GET', path, undefined, { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'c' }]) });
			assert.deepEqual(namesOn(guest.body), [], path);
			assert.ok(namesOn(guest.body, 'v2').length > 0, `${path} keeps the other video`);
		}
	});

	it('an older app that sends the names back in a save changes nothing and stores nothing', async () => {
		const t = await world();
		const res = await t.call('owner', 'PUT', '/api/videos/v1', { title: 'New title', collaborators: [{ id: 'd', name: 'Name d', isVerified: false }] });
		assert.equal(res.status, 200, res.text);
		assert.deepEqual(namesOn(res.body), [['c', 'b']], 'the answer has the ones that are there');
		assert.equal('collaborators' in JSON.parse(await (await t.videos.get('v1'))!.text()), false);
	});

	it('/api/me/features says whether the feature is on, signed in or not', async () => {
		const t = await world();
		for (const user of [null, 'viewer']) assert.match((await t.call(user, 'GET', '/api/me/features')).text, /"collaborations":true/);
		t.env.FEATURES_FORCE_OFF = 'collaborations';
		assert.match((await t.call(null, 'GET', '/api/me/features')).text, /"collaborations":false/);
	});
});

describe('the badge on a comment', () => {
	
	const comment = (id: string, channelId: string | undefined, extra: Record<string, unknown> = {}) => ({ id, userId: `u-${id}`, ...(channelId ? { channelId } : {}), text: id, dateCreated: '2026-12-02T00:00:00Z', dateModified: '2026-12-02T00:00:00Z', likes: 0, ...extra });
	const roles = (body: any) => {
		const found: Record<string, unknown> = {};
		const walk = (x: any) => {
			if (!x || typeof x !== 'object') return;
			if (!Array.isArray(x) && typeof x.text === 'string' && x.author) found[x.text] = x.authorRole;
			Object.values(x).forEach(walk);
		};
		walk(body);
		return found;
	};
	async function commented(options: { on?: boolean } = {}) {
		const t = await world(options);
		const comments = [
			comment('creator', 'a', { replies: [comment('reply', 'b'), comment('stranger-reply', 'd')] }),
			comment('collaborator', 'b'),
			comment('stranger', 'd'),
			comment('person', undefined, { userId: 'owner' }),
		];
		await t.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'a', userId: 'owner', title: 'Video v1', comments } as never)));
		return t;
	}

	it('goes by the channel it was posted as, in the list and the replies', async () => {
		const t = await commented();
		const list = await t.call(null, 'GET', '/api/videos/v1/comments');
		assert.equal(list.status, 200, list.text);
		assert.deepEqual(roles(list.body), { creator: 'creator', collaborator: 'collaborator', stranger: undefined, person: undefined });
		assert.deepEqual(roles((await t.call(null, 'GET', '/api/videos/v1/comments/creator/replies')).body), { reply: 'collaborator', 'stranger-reply': undefined });
	});

	it('is on the new comment’s own answer', async () => {
		const t = await commented();
		const res = await t.call('bee', 'POST', '/api/videos/v1/comments', { text: 'Mashallah' }, { channelId: 'b' });
		assert.ok(res.status < 300, res.text);
		assert.equal(roles(res.body).Mashallah, 'collaborator', res.text);
	});

	it('no badge once the credit ended, and none at all while the switch is off', async () => {
		const t = await commented();
		t.sql.db.exec("UPDATE collaborations SET state = 'left', ended_at = 'now' WHERE channel_id = 'b'");
		assert.deepEqual(roles((await t.call(null, 'GET', '/api/videos/v1/comments')).body), { creator: 'creator', collaborator: undefined, stranger: undefined, person: undefined });
		const off = await commented({ on: false });
		assert.doesNotMatch((await off.call(null, 'GET', '/api/videos/v1/comments')).text, /authorRole/);
	});
});
