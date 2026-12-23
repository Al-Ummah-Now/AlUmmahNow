/**
 * GET /api/recommendations keeps its cards between requests (lib/videoCards.ts, #864): the same answer
 * without one R2 read per video, and never a video that is hidden now, whatever the index still says.
 */
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { discoveryVisibilityEpochs, r2Version, recordDiscoveryWriter, syncSearchDocument, withDiscoveryVisibilityWrites } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { RecommendationsGet } from '../src/endpoints/discovery/discovery';
import { channelNameFields } from '../src/lib/channelName';
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const BASE = 'https://videos.api.test';
const VISIBILITY = 'discovery/visibility/v1/';

/** The Cache API: kept entries, without the answers themselves (each request below builds its own). */
class CardCache {
	entries = new Map<string, string>();
	async match(url: string) {
		const body = url.includes('/recommendations/') ? undefined : this.entries.get(url);
		return body === undefined ? undefined : new Response(body);
	}
	async put(url: string, response: Response) {
		this.entries.set(url, await response.text());
	}
	async delete(url: string) {
		return this.entries.delete(url);
	}
	cards() {
		return [...this.entries.keys()].filter((url) => url.includes('/video-card/'));
	}
}

/** Counts the bucket's object reads. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	async get(key: string) {
		this.reads.push(key);
		return super.get(key);
	}
	async head(key: string) {
		this.reads.push(key);
		return super.head(key);
	}
}

const realCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
let cache: CardCache;
beforeEach(() => {
	cache = new CardCache();
	Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
});
afterEach(() => {
	if (realCaches) Object.defineProperty(globalThis, 'caches', realCaches);
	else Reflect.deleteProperty(globalThis, 'caches');
});

type Record_ = Record<string, any>;
const video = (id: string, overrides: Record_ = {}): Record_ => videoFixture({ id, title: `Talk ${id}`, category: 'talks', channelId: 'ch1', ...overrides });

/** Records with every field a card shows, some missing, long or oddly shaped. */
const library = (): Record_[] => [
	video('seed'),
	video('full', {
		titleLocalized: { en: 'Full', ar: 'كامل' }, description: 'd'.repeat(900), descriptionLocalized: { ar: 'و'.repeat(700) },
		thumbnailUrl: 'https://cdn.test/full.jpg', videoUrl: 'https://cdn.test/full.mp4', playUrl: 'https://cdn.test/full.m3u8',
		publishedAt: '2026-03-01T00:00:00.000Z', dateModified: '2026-04-01T00:00:00.000Z', duration: 61.4, language: 'ar',
		tags: Array.from({ length: 14 }, (_, i) => `tag${i}`), views: 12,
		likes: [{ userId: 'secret-liker', dateCreated: '2026-01-02T00:00:00.000Z' }],
		comments: [{ id: 'c1', text: 'private words' }, { id: 'c2', isDeleted: true }, null],
	}),
	video('pending-thumb', { thumbnailUrl: 'https://cdn.test/pending.jpg', thumbnailPending: true }),
	video('bare', { likes: undefined, comments: undefined, tags: undefined, views: undefined, likesCount: 7, commentsCount: 9, isPublic: undefined, isLive: undefined }),
	video('live', { isLive: true, channelId: 'gone-channel', channelName: 'Copied name', channelAvatarUrl: 'https://cdn.test/a.jpg' }),
	video('no-channel', { channelId: undefined }),
];

/** What the endpoint answered for a stored record before cards were kept (the mapping on main, word for word). */
function answeredBefore(record: Record_, channel: Record_ | undefined) {
	return JSON.parse(JSON.stringify({
		id: record.id,
		title: record.title || '',
		...(record.titleLocalized ? { titleLocalized: record.titleLocalized } : {}),
		description: record.description,
		...(record.descriptionLocalized ? { descriptionLocalized: record.descriptionLocalized } : {}),
		thumbnailUrl: record.thumbnailUrl,
		videoUrl: record.videoUrl,
		playUrl: record.playUrl,
		userId: record.userId,
		channelId: record.channelId || '',
		channel: channel?.name || record.channelName || '',
		...channelNameFields(channel, record.channelName || ''),
		channelAvatarUrl: channel?.avatarUrl || record.channelAvatarUrl,
		dateCreated: record.dateCreated,
		...(record.publishedAt ? { publishedAt: record.publishedAt } : {}),
		dateModified: record.dateModified,
		createdAt: record.dateCreated,
		updatedAt: record.dateModified,
		views: record.views || 0,
		likesCount: Array.isArray(record.likes) ? record.likes.length : 0,
		dislikesCount: 0,
		commentsCount: Array.isArray(record.comments) ? record.comments.filter((c: any) => !c?.isDeleted).length : 0,
		duration: record.duration,
		category: record.category,
		tags: record.tags || [],
		isPublic: record.isPublic !== false,
		isLive: record.isLive === true,
	}));
}

/** The Worker's own wiring: the visibility write barrier under the search sync, both on one set of stores. */
async function setup(records: Record_[], { markers = true } = {}) {
	const db = new SqliteD1();
	const raw = new CountingBucket(Object.fromEntries(records.map((r) => [r.id, r])));
	for (const r of records) await syncSearchDocument(db as never, 'video', r.id, JSON.parse(JSON.stringify(r)), { version: raw.uploaded.get(r.id)!.getTime() });
	const settings = new MemoryBucket();
	if (markers) {
		for (const writer of ['admin-api', 'api-videos'] as const) {
			await recordDiscoveryWriter(settings as never, writer);
			settings.uploaded.set(`${VISIBILITY}ready/${writer}`, new Date(Date.now() - 120_001));
		}
	}
	const pending: Promise<unknown>[] = [];
	const channel = { id: 'ch1', name: 'Channel', nameLocalized: { en: 'Channel', ar: 'قناة' }, avatarUrl: 'https://cdn.test/ch.jpg' };
	const barrier = withDiscoveryVisibilityWrites({
		SEARCH_DB: db, videos: raw, global_settings: settings, queue: new MemoryQueue(),
		channels: new MemoryBucket({ ch1: channel }), profiles: new MemoryBucket(), watch_history: new MemoryBucket(),
	} as Record_);
	const synced = withSearchSync(barrier as Record_, { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
	return {
		db, raw, settings, channel,
		env: synced as Record_,
		/** The videos bucket as a writer whose index write was lost: the row still says public */
		lostIndex: (barrier as Record_).videos as MemoryBucket,
		settle: async () => { while (pending.length) await pending.shift(); },
	};
}
type World = Awaited<ReturnType<typeof setup>>;

type Card = Record_ & { id: string };
async function get(w: Pick<World, 'env'>, query: string, userId?: string, base = BASE): Promise<Card[]> {
	const res = await buildApp((r) => r.get('/api/recommendations', RecommendationsGet), userId ? { userId } : null).request(`${base}/api/recommendations?${query}`, {}, w.env);
	assert.equal(res.status, 200);
	const cards = ((await res.json()) as { data: Card[] }).data;
	await new Promise((r) => setTimeout(r, 0));
	return cards;
}
const ids = (cards: Card[]) => cards.map((v) => v.id);
/** The R2 video reads of one request. */
async function readsOf(w: World, run: () => Promise<unknown>): Promise<string[]> {
	w.raw.reads = [];
	await run();
	return [...w.raw.reads];
}

describe('recommendation cards: the answer is unchanged', () => {
	it('is the same, field for field, from R2 and from kept cards', async () => {
		const w = await setup(library());
		const cold = await get(w, 'videoId=seed&limit=10');
		assert.equal(cold.length, 5);
		for (const card of cold) {
			const { recommendationScore, ...rest } = card;
			assert.equal(typeof recommendationScore, 'number');
			const record = w.raw.read(card.id)!;
			assert.deepEqual(rest, answeredBefore(record, record.channelId === 'ch1' ? w.channel : undefined), card.id);
		}
		let warm: Card[] = [];
		assert.deepEqual(await readsOf(w, async () => { warm = await get(w, 'videoId=seed&limit=10'); }), []);
		const unscored = (cards: Card[]) => cards.map(({ recommendationScore: _score, ...rest }) => rest);
		assert.deepEqual(unscored(warm), unscored(cold));
	});

	it('keeps no names or words of the people who liked and commented', async () => {
		const w = await setup(library());
		await get(w, 'videoId=seed&limit=10');
		assert.equal(cache.cards().length, 5);
		const kept = cache.cards().map((url) => cache.entries.get(url)).join('');
		assert.ok(!kept.includes('secret-liker') && !kept.includes('private words'));
	});
});

describe('recommendation cards: R2 reads per request', () => {
	const many = () => Array.from({ length: 60 }, (_, i) => video(`v${i}`, { title: `Talk ${'abcdefghij'[i % 10]}`, dateCreated: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));

	it('a cold page reads the videos it shows and no spare ones (was limit + 5)', async () => {
		const w = await setup(many());
		assert.equal((await readsOf(w, () => get(w, 'videoId=v0&limit=15'))).length, 15);
	});

	it('other videos\' pages reuse the cards: a crawler reads each video once, not once per page', async () => {
		const w = await setup(many());
		const reads = await readsOf(w, async () => { for (let i = 0; i < 30; i++) await get(w, `videoId=v${i}&limit=15`); });
		assert.equal(new Set(reads).size, reads.length, 'no video is read twice');
		assert.ok(reads.length <= 45, `30 pages of 15 cards made ${reads.length} reads (was 600)`);
	});

	it('a signed-in viewer uses the same cards', async () => {
		const w = await setup(many());
		await get(w, 'videoId=v0&limit=15');
		assert.deepEqual(await readsOf(w, () => get(w, 'videoId=v0&limit=15', 'viewer')), []);
	});

	it('the next video of a series comes from its card too', async () => {
		const lessons = [1, 2, 3].map((n) => video(`l${n}`, { title: `Lesson ${n}`, channelId: 'series', category: 'other', dateCreated: `2025-01-0${n}T00:00:00.000Z` }));
		const w = await setup([...many(), ...lessons]);
		assert.equal((await get(w, 'videoId=l1&limit=3'))[0].id, 'l2');
		let warm: Card[] = [];
		assert.deepEqual(await readsOf(w, async () => { warm = await get(w, 'videoId=l1&limit=3'); }), []);
		assert.equal(warm[0].id, 'l2');
		assert.equal(warm[0].seriesNext, true);
	});

	it('spare candidates fill the places of videos that are gone', async () => {
		const w = await setup(many());
		const shown = ids(await get(w, 'videoId=v0&limit=10'));
		for (const id of shown.slice(0, 3)) await w.lostIndex.put(id, JSON.stringify({ ...w.raw.read(id), isHidden: true }));
		const next = ids(await get(w, 'videoId=v0&limit=10'));
		assert.equal(next.length, 10);
		assert.deepEqual(next.slice(0, 7), shown.slice(3), 'rank order is kept');
	});

	it('without readable visibility marks every video is read, as before', async () => {
		const w = await setup(many(), { markers: false });
		await get(w, 'videoId=v0&limit=15');
		assert.equal((await readsOf(w, () => get(w, 'videoId=v0&limit=15'))).length, 15);
		assert.equal(cache.cards().length, 0);
	});
});

describe('recommendation cards: a hidden video never shows, even when the index still lists it', () => {
	const HIDDEN: Record<string, Record_> = {
		private: { isPublic: false },
		unlisted: { isPublic: false, isUnlisted: true },
		draft: { isPublic: false, isDraft: true },
		deleted: { isDeleted: true },
		'deleted with its channel': { isDeleted: true, markedForDeletion: true },
		'hidden by moderation': { isHidden: true },
		'held by review': { review: { status: 'in_review' } },
		scheduled: { scheduledPublishStatus: 'scheduled' },
		'held for a premiere': { premiereHold: { streamId: 's1' } },
		'processing again': { uploadStatus: 'processing' },
	};
	for (const [state, change] of Object.entries(HIDDEN)) {
		it(state, async () => {
			const w = await setup([video('seed'), video('target'), video('other')]);
			assert.deepEqual(ids(await get(w, 'videoId=seed')).sort(), ['other', 'target']);
			await w.lostIndex.put('target', JSON.stringify({ ...w.raw.read('target'), ...change }));
			const row = await w.db.prepare("SELECT visible FROM search_videos WHERE id = 'target'").first<{ visible: number }>();
			assert.equal(row?.visible, 1, 'the index row is stale');
			assert.deepEqual(ids(await get(w, 'videoId=seed')), ['other']);
			assert.deepEqual(ids(await get(w, 'videoId=seed&limit=5', 'viewer')), ['other']);
		});
	}

	it('erased from storage', async () => {
		const w = await setup([video('seed'), video('target'), video('other')]);
		await get(w, 'videoId=seed');
		await w.lostIndex.delete('target');
		assert.deepEqual(ids(await get(w, 'videoId=seed')), ['other']);
	});

	it('while the write that hides it is still under way, the video is read', async () => {
		const w = await setup([video('seed'), video('target')]);
		await get(w, 'videoId=seed');
		const put = w.raw.put.bind(w.raw);
		let during: string[] = [];
		w.raw.put = async (...args: Parameters<MemoryBucket['put']>) => {
			const written = await put(...args);
			during = ids(await get(w, 'videoId=seed'));
			return written;
		};
		await w.lostIndex.put('target', JSON.stringify({ ...w.raw.read('target'), isHidden: true }));
		assert.deepEqual(during, []);
	});

	it('a card built while the video was being hidden is not used afterwards', async () => {
		const w = await setup([video('seed'), video('target')]);
		const read = w.raw.get.bind(w.raw);
		w.raw.get = async (key: string) => {
			const object = await read(key);
			if (key === 'target') {
				w.raw.get = read;
				await w.lostIndex.put('target', JSON.stringify({ ...w.raw.read('target'), isHidden: true }));
			}
			return object;
		};
		await get(w, 'videoId=seed');
		assert.deepEqual(ids(await get(w, 'videoId=seed')), []);
	});

	it('shown again once it is public again', async () => {
		const w = await setup([video('seed'), video('target')]);
		await get(w, 'videoId=seed');
		const record = w.raw.read('target');
		await w.env.videos.put('target', JSON.stringify({ ...record, isPublic: false }));
		await w.settle();
		assert.deepEqual(ids(await get(w, 'videoId=seed')), []);
		await w.env.videos.put('target', JSON.stringify(record));
		await w.settle();
		assert.deepEqual(ids(await get(w, 'videoId=seed')), ['target']);
	});
});

describe('recommendation cards: current and apart', () => {
	it('an edit is a new version: the next list shows it', async () => {
		const w = await setup([video('seed'), video('target')]);
		await get(w, 'videoId=seed');
		await w.env.videos.put('target', JSON.stringify({ ...w.raw.read('target'), title: 'Renamed', views: 5 }));
		await w.settle();
		const [card] = await get(w, 'videoId=seed');
		assert.equal(card.title, 'Renamed');
		assert.equal(card.views, 5);
		assert.deepEqual(await readsOf(w, () => get(w, 'videoId=seed')), [], 'and is kept again');
	});

	it('a card older than the index row is not used', async () => {
		const w = await setup([video('seed'), video('target')]);
		await get(w, 'videoId=seed');
		const url = cache.cards()[0];
		const kept = JSON.parse(cache.entries.get(url)!);
		assert.equal(kept.version, r2Version({ uploaded: w.raw.uploaded.get('target')! }));
		assert.equal(kept.epoch, (await discoveryVisibilityEpochs(w.settings as never))('target'));
		cache.entries.set(url, JSON.stringify({ ...kept, version: kept.version - 1 }));
		assert.deepEqual(await readsOf(w, () => get(w, 'videoId=seed')), ['target']);
	});

	it('an environment\'s cards stay its own', async () => {
		const w = await setup([video('seed'), video('target')]);
		await get(w, 'videoId=seed');
		assert.deepEqual(await readsOf(w, () => get(w, 'videoId=seed', undefined, 'https://videos.other.test')), ['target']);
	});

	describe('two brands', () => {
		let remove = () => {};
		before(() => { remove = registerTestTenant(testTenant()); });
		after(() => remove());

		it('a brand\'s cards stay its own on a shared host', async () => {
			const home = await setup([video('seed'), video('target', { title: 'Home' })]);
			const other = await setup([video('seed'), video('target', { title: 'Other' })]);
			await get(home, 'videoId=seed', undefined, 'https://videos.internal');
			const cards = await runWithTenant('testbrand' as never, () => get(other, 'videoId=seed', undefined, 'https://videos.internal'));
			assert.equal(cards[0].title, 'Other');
			assert.equal(cache.cards().length, 2);
		});
	});
});
