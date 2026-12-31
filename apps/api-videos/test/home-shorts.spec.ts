/**
 * What Home needs from the API to keep Shorts in one row of their own (wiki AUN-FEED-RANKING, R11): the
 * newest Shorts as cards (GET /api/shorts) and the video list without them (GET /api/videos?format=video),
 * both kept at the edge until a change to a video.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeViewerBlocks, syncOwnership, syncSearchDocument, VIEWER_BLOCKS_HEADER } from '@al-ummah/shared-types';
import { ShortsPublicFeed } from '../src/endpoints/video/publicPlay';
import { VideosList } from '../src/endpoints/video/videoList';
import { clearDeliverySettingsCache } from '../src/lib/media/r2-delivery';
import { viewerBlockFilter } from '../src/lib/viewer-block-filter';
import { videoListInvalidation } from '../src/lib/videoListCache';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp, videoFixture } from './helpers';

const g = globalThis as unknown as { caches?: unknown };

function short(id: string, extra: Record<string, unknown> = {}) {
	return videoFixture({
		id,
		title: `Short ${id}`,
		titleLocalized: { en: `Short ${id}`, ar: `مقطع ${id}` },
		userId: 'usr',
		channelId: 'ch1',
		uploadStatus: 'ready',
		duration: 42,
		width: 1080,
		height: 1920,
		views: 7,
		thumbnailUrl: `https://img.test/${id}.jpg`,
		...extra,
	});
}

/** s01 is the newest. */
async function world(count: number, change: Record<string, Record<string, unknown>> = {}) {
	const ids = Array.from({ length: count }, (_, i) => `s${String(i + 1).padStart(2, '0')}`);
	const db = new SqliteD1();
	const videos = new MemoryBucket({
		...Object.fromEntries(ids.map((id) => [id, short(id, { dateCreated: new Date(1_790_000_000_000 - ids.indexOf(id) * 1000).toISOString(), ...change[id] })])),
		long: short('long', { width: 1920, height: 1080, duration: 900 }),
	});
	for (const id of [...ids, 'long']) {
		const record = videos.read(id);
		await syncSearchDocument(db as never, 'video', id, record);
		await syncOwnership(db as never, 'video', id, record, Date.now(), 1);
	}
	const env = {
		SEARCH_DB: db,
		videos,
		channels: new MemoryBucket({
			ch1: { id: 'ch1', name: 'Quran Daily', nameLocalized: { en: 'Quran Daily', ar: 'قرآن كل يوم' }, avatarUrl: 'https://img.test/ch1.jpg' },
			bad: { id: 'bad', name: 'Blocked' },
		}),
		profiles: new MemoryBucket({ usr_e2e: { id: 'usr_e2e', email: 'a@e2e.alummahnow.net' } }),
		global_settings: new MemoryBucket(),
	};
	const app = buildApp((r: any) => {
		r.use('*', videoListInvalidation);
		r.use('/api/*', viewerBlockFilter);
		r.get('/api/shorts', ShortsPublicFeed);
		r.get('/api/videos', VideosList);
		r.delete('/api/videos/:id', async (c: any) => {
			await videos.put(c.req.param('id'), JSON.stringify(short(c.req.param('id'), { isDeleted: true })));
			return c.json({ success: true });
		});
	}, null);
	const get = async (path: string, headers: Record<string, string> = {}) => {
		const res = await app.request(path, { headers }, env as never);
		assert.equal(res.status, 200, path);
		return (await res.json()) as any;
	};
	return { app, env, db, videos, get, row: async (headers?: Record<string, string>) => (await get('/api/shorts?limit=12', headers)).items as any[] };
}
const idsOf = (list: { id: string }[]) => list.map((v) => v.id);

describe("Home's row of Shorts", () => {
	let saved: unknown;
	beforeEach(() => {
		saved = g.caches;
		clearDeliverySettingsCache();
		const kept = new Map<string, string>();
		g.caches = {
			default: {
				match: async (url: string) => (kept.has(String(url)) ? new Response(kept.get(String(url))) : undefined),
				put: async (url: string, res: Response) => void kept.set(String(url), await res.text()),
				delete: async (url: string) => kept.delete(String(url)),
			},
		};
	});
	afterEach(() => {
		g.caches = saved;
	});

	it('is the newest 12, only Shorts, and the player goes on from any of them', async () => {
		const { row, get } = await world(15);
		const shown = await row();
		assert.deepEqual(idsOf(shown), Array.from({ length: 12 }, (_, i) => `s${String(i + 1).padStart(2, '0')}`));
		assert.deepEqual(idsOf((await get('/api/shorts?after=s03&limit=4')).items), ['s04', 's05', 's06', 's07']);
	});

	it('carries what a card shows: both titles, views, the channel in both languages and the size', async () => {
		const [card, second] = await (await world(4, { s02: { views: undefined, titleLocalized: undefined } })).row();
		assert.equal(card.titleLocalized.ar, 'مقطع s01');
		assert.equal(card.views, 7);
		assert.equal(card.channelNameLocalized.ar, 'قرآن كل يوم');
		assert.equal(card.channelAvatarUrl, 'https://img.test/ch1.jpg');
		assert.deepEqual([card.width, card.height], [1080, 1920]);
		assert.ok(!('userId' in card));
		assert.equal(second.views, 0);
		assert.ok(!('titleLocalized' in second));
	});

	it("leaves a viewer's blocked channels out, for that viewer only", async () => {
		const headers = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'bad' }]) };
		const { row } = await world(5, { s02: { channelId: 'bad' } });
		assert.deepEqual(idsOf(await row(headers)), ['s01', 's03', 's04', 's05']);
		assert.equal((await row()).length, 5, 'what is kept at the edge still has it');
	});

	it('is kept between visits, and a deleted Short is gone from the next one', async () => {
		const { app, env, row, videos } = await world(6);
		assert.equal((await row()).length, 6);
		await videos.put('s06', JSON.stringify(short('s06', { isDeleted: true })));
		assert.equal((await row()).length, 6, 'changed behind the API: still the kept row');
		await app.request('/api/videos/s01', { method: 'DELETE' }, env as never);
		assert.deepEqual(idsOf(await row()), ['s02', 's03', 's04', 's05']);
	});

	it('a later page is read each time, and never kept as the newest', async () => {
		const { get, row } = await world(6);
		assert.deepEqual(idsOf((await get('/api/shorts?after=s04&limit=12')).items), ['s05', 's06']);
		assert.equal((await row()).length, 6);
	});

	it('GET /api/videos: each format has a kept first page of its own, and without one it is as before', async () => {
		const { get, videos } = await world(3);
		const list = async (query: string) => idsOf((await get(`/api/videos?limit=10${query}`)).data).sort();
		const read = async () => [await list('&format=video'), await list('&format=short'), await list('')];
		const first = await read();
		assert.deepEqual(first, [['long'], ['s01', 's02', 's03'], ['long', 's01', 's02', 's03']]);
		// Changed behind the API: every page is still the kept one
		for (const id of ['long', 's01']) await videos.put(id, JSON.stringify(short(id, { isDeleted: true })));
		assert.deepEqual(await read(), first);
	});
});
