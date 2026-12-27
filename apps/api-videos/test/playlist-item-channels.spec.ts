/**
 * Each video of an expanded playlist carries its own channel's name in every language, whoever owns
 * the playlist. A channel its viewer may not open (deleted, hidden, suspended, private) stays unnamed.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { PlaylistFetch } from '../src/endpoints/playlist/playlistFetch';

const date = '2026-01-01T00:00:00.000Z';
const channel = (id: string, extra: Record<string, unknown> = {}) => ({
	id, name: `Name ${id}`, nameLocalized: { en: `Name ${id}`, ar: `قناة ${id}` }, userId: `${id}-owner`, dateCreated: date, dateModified: date, ...extra,
});
/** One video per channel id, `v-<channel>`; a repeated channel gets another video. */
function setup(channelIds: string[], playlist: Record<string, unknown> = {}, channels: Record<string, Record<string, unknown>> = {}) {
	const reads: string[] = [];
	const bucket = new MemoryBucket(Object.fromEntries([...new Set([...channelIds, 'home'])].map((id) => [id, channel(id, channels[id])])));
	const get = bucket.get.bind(bucket);
	bucket.get = async (key: string) => { reads.push(key); return get(key); };
	const videos = channelIds.map((channelId, i) => videoFixture({ id: `v${i}`, userId: `${channelId}-owner`, channelId, title: `Video ${i}` }));
	return {
		reads,
		playlists: new MemoryBucket({ pl: { id: 'pl', userId: 'me', title: 'Mix', videos: videos.map((v) => v.id), isPublic: true, dateCreated: date, dateModified: date, ...playlist } }),
		videos: new MemoryBucket(Object.fromEntries(videos.map((v) => [v.id, v]))),
		channels: bucket,
		queue: new MemoryQueue(),
	};
}

async function names(env: unknown, userId: string | null = null) {
	const res = await buildApp((r) => r.get('/api/playlists/:id', PlaylistFetch), userId ? { userId } : null).request('/api/playlists/pl?includeVideos=true', {}, env as never);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { channelName?: string; videoItems: { channelName?: string; channelNameLocalized?: Record<string, string> }[] };
	return { text: JSON.stringify(body), body, items: body.videoItems.map((v) => [v.channelName, v.channelNameLocalized?.ar]) };
}

const NAMED = (id: string) => [`Name ${id}`, `قناة ${id}`];

describe('channel names of playlist videos', () => {
	const g = globalThis as unknown as { caches?: unknown };
	let saved: unknown;
	const store = new Map<string, string>();
	beforeEach(() => {
		saved = g.caches;
		store.clear();
		g.caches = { default: {
			match: async (url: string) => (store.has(url) ? new Response(store.get(url)) : undefined),
			put: async (url: string, res: Response) => { store.set(url, await res.text()); },
		} };
	});
	afterEach(() => { g.caches = saved; });

	it('a personal playlist names each video\'s channel: signed out, its owner and another viewer', async () => {
		for (const viewer of [null, 'me', 'someone']) {
			assert.deepEqual((await names(setup(['a', 'b']), viewer)).items, [NAMED('a'), NAMED('b')], `viewer ${viewer}`);
		}
	});

	it('a channel playlist names its own videos and those of other channels', async () => {
		const { body, items } = await names(setup(['home', 'a'], { channelId: 'home', userId: 'home-owner' }));
		assert.equal(body.channelName, 'Name home');
		assert.deepEqual(items, [NAMED('home'), NAMED('a')]);
	});

	it('the cached answer keeps the names', async () => {
		const env = setup(['a']);
		await names(env);
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(store.size, 1);
		env.reads.length = 0;
		assert.deepEqual((await names(env)).items, [NAMED('a')]);
		assert.deepEqual(env.reads, [], 'served from the cache');
	});

	it('reads each channel once', async () => {
		const env = setup(['a', 'b', 'a', 'home', 'b', 'home'], { channelId: 'home', userId: 'home-owner' });
		await names(env);
		assert.deepEqual([...env.reads].sort(), ['a', 'b', 'home']);
	});

	for (const flag of ['isDeleted', 'isHidden', 'isSuspended', 'isPrivate']) {
		it(`a channel with ${flag} is not named, the rest are`, async () => {
			for (const viewer of [null, 'me']) {
				const { items, text } = await names(setup(['a', 'gone'], {}, { gone: { [flag]: true } }), viewer);
				assert.deepEqual(items, [NAMED('a'), ['', undefined]]);
				assert.ok(!text.includes('Name gone') && !text.includes('قناة gone'));
			}
		});
	}

	it('a private channel\'s owner sees its name; the shared cache never holds it', async () => {
		const env = setup(['mine'], {}, { mine: { isPrivate: true } });
		assert.deepEqual((await names(env, 'mine-owner')).items, [NAMED('mine')]);
		assert.equal(store.size, 0);
		assert.deepEqual((await names(env)).items, [['', undefined]]);
	});

	it('a channel that cannot be read leaves its videos unnamed', async () => {
		const env = setup(['a', 'b']);
		env.channels.store.delete('b');
		assert.deepEqual((await names(env)).items, [NAMED('a'), ['', undefined]]);
	});
});
