/**
 * What GET /api/playlists/:id reads for a playlist of more than 100 videos, and that the page made from kept items
 * (lib/playlistItems.ts) is the page made from storage: same order and fields, and never a video that is not public
 * now. Production's slow request lines of 2027-01-02 had one video read for each video of the playlist, up to 110.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_KIDS_CATEGORIES, ownershipDirtyPrefix, recordIndexRepair, setKidsCategories, setKidsRulesOn, writeFeatureSwitch, type PlaylistSort } from '@al-ummah/shared-types';
import { dropPlaylistItems, MAX_PLAYLIST_BYTES, PLAYLIST_ITEMS_ERASED_KEY, PLAYLIST_ITEMS_PREFIX, sweepPlaylistItems } from '../src/lib/playlistItems';
import { collectBlurDecisions } from '../src/lib/media/blur-decisions';
import { OperationBudget } from '../src/lib/privacy/scan';
import { eraseUserData } from '../src/lib/privacy/user-data';
import { ORDER_VERSION, orderedPlaylist, orderOf, loadPlaylistVideos } from '../src/lib/playlistOrder';
import { MemoryBucket } from './helpers';
import { installColoCache, listWorld, type ColoCache, type Json, type ListWorld } from './list-world';

const MANY = 110;
const id = (n: number) => `v${String(n).padStart(2, '0')}`;
const list = (count: number) => Array.from({ length: count }, (_, n) => id(n));
const playlist = (videos: string[], extra: Json = {}): Json => ({ id: 'p', userId: 'anna', channelId: 'c1', title: 'Series', videos, isPublic: true, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z', ...extra });
const auto = (extra: Json = {}): Json => ({ sortMode: 'auto', sortField: 'title', sortDirection: 'asc', ...extra });

const PAGE = '/api/playlists/p?includeVideos=true';
const PLAIN = '/api/playlists/p';
const of = (reads: string[], prefix: string) => reads.filter((read) => read.startsWith(prefix)).length;
const videoReads = (reads: string[]) => of(reads, 'videos.');
const shown = (body: Json): string[] => body.videoItems.map((v: Json) => v.id);

const realCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
let cache: ColoCache;
beforeEach(() => { cache = installColoCache(); });
afterEach(() => {
	if (realCaches) Object.defineProperty(globalThis, 'caches', realCaches);
	else Reflect.deleteProperty(globalThis, 'caches');
});
const world = (count: number, extra: Json = {}, change: Record<string, Json> = {}) => listWorld({ shorts: 0, videos: count, change, playlists: { p: playlist(list(count), extra) } });
/** The next visit from a location that has nothing of its own */
const elsewhere = (w: ListWorld, path = PAGE, as?: string) => {
	cache.entries.clear();
	return w.get(path, as);
};
const keptKeys = (w: ListWorld) => [...w.settings.store.keys()].filter((key) => key.startsWith(PLAYLIST_ITEMS_PREFIX));
/** The same request with nothing kept anywhere: what storage alone answers */
const fromStorage = async (w: ListWorld, path = PAGE, as?: string) => {
	const kept = keptKeys(w).map((key) => [key, w.settings.store.get(key)!] as const);
	for (const [key] of kept) w.settings.store.delete(key);
	const answer = await elsewhere(w, path, as);
	for (const key of keptKeys(w)) w.settings.store.delete(key);
	for (const [key, value] of kept) w.settings.store.set(key, value);
	return answer;
};

describe(`reads for a playlist of ${MANY} videos`, () => {
	it('its page: each video once, then none, for visitors and signed-in viewers in every location', async () => {
		const w = await world(MANY);
		const first = await w.get(PAGE);
		assert.equal(videoReads(first.reads), MANY);
		assert.equal(shown(first.body).length, MANY);
		for (const as of [undefined, 'viewer', 'anna']) {
			const next = await elsewhere(w, PAGE, as);
			assert.equal(videoReads(next.reads), 0, next.reads.join('\n'));
			assert.ok(next.reads.length <= 14, `${next.reads.length} calls: ${next.reads.join('\n')}`);
			assert.ok(next.rounds <= 4, JSON.stringify(next.steps, null, 1));
			assert.deepEqual(next.body, first.body);
		}
	});

	it('one video changed: one read', async () => {
		const w = await world(MANY);
		await w.get(PAGE);
		await w.write(id(50), { title: 'Renamed' });
		const next = await elsewhere(w);
		assert.equal(videoReads(next.reads), 1);
		assert.equal(next.body.videoItems[50].title, 'Renamed');
		assert.equal(videoReads((await elsewhere(w)).reads), 0, 'the change is kept too');
	});

	it('an automatic order that is due is sorted without reading a video', async () => {
		const w = await world(MANY, auto({ sortField: 'views', sortDirection: 'desc' }));
		const plain = await w.get(PLAIN);
		assert.equal(videoReads(plain.reads), 0, plain.reads.join('\n'));
		assert.deepEqual(plain.body.videos, list(MANY).reverse());
		const stored = w.playlists.read('p') as Json;
		assert.deepEqual(stored.videos, list(MANY).reverse(), 'the order is stored');
		assert.equal(stored.orderVersion, ORDER_VERSION);
	});

	it('the page of one reads each video once, not once to sort and once to show', async () => {
		const w = await world(MANY, auto({ sortField: 'views', sortDirection: 'desc' }));
		const { reads, body } = await w.get(PAGE);
		assert.equal(videoReads(reads), MANY);
		assert.deepEqual(shown(body), list(MANY).reverse());
	});
});

describe('the same page from kept items', () => {
	const odd: Record<string, Json> = {
		[id(1)]: { likes: undefined, comments: undefined, views: undefined, tags: undefined },
		[id(2)]: { thumbnailType: 'custom', madeForKids: true, description: 'words' },
		[id(3)]: { ageRestricted: true, processingIssue: { kind: 'stalled', reason: 'for the channel only' }, dislikes: [{ userId: 'someone' }] },
		[id(4)]: { womenBlur: { state: 'none' }, audioTracks: [], thumbnailPending: true },
		[id(5)]: { channelId: undefined, uploadStatus: undefined },
	};

	it('field for field, comments included', async () => {
		const w = await world(12, {}, odd);
		const first = await w.get(PAGE);
		const kept = await elsewhere(w);
		assert.equal(videoReads(kept.reads), 0);
		assert.deepEqual(kept.body, first.body);
		assert.deepEqual(kept.body.videoItems[0].comments.map((c: Json) => c.text), ['words of a viewer']);
		assert.ok(!JSON.stringify(kept.body).includes('for the channel only') && !JSON.stringify(kept.body).includes('private-name-'));
		const stored = keptKeys(w).map((key) => w.settings.store.get(key)).join();
		for (const word of ['private-name-', 'for the channel only', 'someone']) assert.ok(!stored.includes(word), word);
	});

	it('views that were counted since are shown', async () => {
		const w = await world(5);
		await w.get(PAGE);
		w.db.db.prepare(`UPDATE content_ownership SET views = 5000 WHERE id = '${id(1)}'`).run();
		assert.equal((await elsewhere(w)).body.videoItems[1].views, 5000);
	});

	it('an item too long to keep is read each time, and shown whole', async () => {
		const likes = Array.from({ length: 1000 }, (_, n) => ({ userId: `fan-${n}`, dateCreated: '2026-12-01T00:00:00.000Z' }));
		const w = await world(5, {}, { [id(2)]: { likes } });
		await w.get(PAGE);
		const next = await elsewhere(w);
		assert.equal(videoReads(next.reads), 1);
		assert.equal(next.body.videoItems[2].likesCount, 1000);
	});

	it('of a very long page the first part is kept, the rest is read each time', async () => {
		// Arabic: fewer letters than bytes. The last one is small: it would still fit, and is read as all after the limit are
		const description = 'علم '.repeat(4000);
		const w = await world(100, {}, Object.fromEntries(list(99).map((v) => [v, { description }])));
		const first = await w.get(PAGE);
		const [key] = keptKeys(w);
		const stored = w.settings.store.get(key!)!;
		const kept = Object.keys(JSON.parse(stored));
		const count = kept.length;
		assert.deepEqual(kept, list(count), 'from the first video on');
		const size = new TextEncoder().encode(stored).length;
		assert.ok(count > 50 && count < 100, `${count} kept`);
		assert.ok(size < MAX_PLAYLIST_BYTES * 1.01, `${size}`);
		const at = w.settings.uploaded.get(key!);
		const next = await elsewhere(w);
		assert.equal(videoReads(next.reads), 100 - count);
		assert.deepEqual(next.body, first.body);
		assert.equal(w.settings.uploaded.get(key!), at, 'and nothing is written again for them');
	});

	it('the made-for-kids rules and categories of now, not those it was made under', async () => {
		const w = await world(4, {}, { [id(1)]: { category: 'islamic_kids' }, [id(2)]: { madeForKids: true } });
		const sees = async (reads: number, kids: number[], message: string) => {
			const next = await elsewhere(w);
			assert.deepEqual(next.body.videoItems.map((v: Json, n: number) => (v.madeForKids === true && v.comments.length === 0 ? n : -1)).filter((n: number) => n >= 0), kids, message);
			assert.equal(next.body.videoItems.filter((v: Json) => v.comments.length).length, 4 - kids.length, message);
			assert.equal(videoReads(next.reads), reads, message);
		};
		try {
			setKidsRulesOn(false);
			await sees(4, [2], 'first');
			setKidsRulesOn(true);
			await sees(1, [1, 2], 'the rules are on: only the video they decide is read');
			await sees(0, [1, 2], 'kept under the new rules');
			setKidsCategories(['talks']);
			await sees(3, [0, 2, 3], 'another category is for kids');
			setKidsRulesOn(false);
			await sees(2, [2], 'off again');
		} finally {
			setKidsRulesOn(false);
			setKidsCategories(DEFAULT_KIDS_CATEGORIES);
		}
	});

	it('added, removed and reordered videos: the playlist of now', async () => {
		const w = await listWorld({ shorts: 0, videos: 6, playlists: { p: playlist([id(0), id(1), id(2)]) } });
		await w.get(PAGE);
		w.playlists.store.set('p', JSON.stringify(playlist([id(2), id(5), id(0)], { dateModified: '2026-02-01T00:00:00.000Z' })));
		const next = await elsewhere(w);
		assert.deepEqual(shown(next.body), [id(2), id(5), id(0)]);
		assert.equal(videoReads(next.reads), 1);
	});

	it('kept items that cannot be read cost reads, not the page', async () => {
		const w = await world(5);
		const first = await w.get(PAGE);
		w.settings.store.set(keptKeys(w)[0]!, '{broken');
		const next = await elsewhere(w);
		assert.equal(videoReads(next.reads), 5);
		assert.deepEqual(next.body, first.body);
	});
});

describe('a video that is not public now never comes from what was kept, even when the index still lists it', () => {
	const STATES: Record<string, Json> = {
		private: { isPublic: false },
		unlisted: { isPublic: false, isUnlisted: true },
		draft: { isPublic: false, isDraft: true },
		deleted: { isDeleted: true },
		'deleted with its channel': { isDeleted: true, markedForDeletion: true },
		'hidden by moderation': { isHidden: true },
		'held by review': { review: { status: 'in_review' } },
		rejected: { review: { status: 'rejected' } },
		scheduled: { scheduledPublishStatus: 'scheduled' },
		'held for a premiere': { premiereHold: { streamId: 'x' } },
		'processing again': { uploadStatus: 'processing' },
	};
	for (const [state, change] of Object.entries(STATES)) {
		it(state, async () => {
			const w = await world(5);
			assert.ok(shown((await w.get(PAGE)).body).includes(id(1)));
			await w.lostIndex.put(id(1), JSON.stringify({ ...w.videos.read(id(1)), ...change }));
			assert.equal((w.db.db.prepare(`SELECT is_public FROM content_ownership WHERE id = '${id(1)}'`).get() as Json).is_public, 1, 'the index row is stale');
			for (const as of [undefined, 'viewer']) {
				const { body } = await elsewhere(w, PAGE, as);
				assert.ok(!shown(body).includes(id(1)));
				assert.ok(!body.videos.includes(id(1)));
				assert.equal(body.videosCount, 4);
			}
			// Its channel's people (c2 is bilal's) see what they saw before: all but the removed ones
			const mine = (await elsewhere(w, PAGE, 'bilal')).body;
			assert.deepEqual(mine, (await fromStorage(w, PAGE, 'bilal')).body);
			assert.equal(shown(mine).includes(id(1)), !change.isDeleted && !change.isHidden);
			assert.ok(!shown((await elsewhere(w)).body).includes(id(1)), 'their visit keeps nothing of it');
		});
	}

	it('erased from storage', async () => {
		const w = await world(5);
		await w.get(PAGE);
		await w.lostIndex.delete(id(1));
		assert.ok(!shown((await elsewhere(w)).body).includes(id(1)));
	});

	it('an age limit is in the next answer, also while the index waits for a repair', async () => {
		const w = await world(5);
		await w.get(PAGE);
		await w.write(id(1), { ageRestricted: true });
		assert.equal((await elsewhere(w)).body.videoItems[1].ageRestricted, true);
		await w.lostIndex.put(id(2), JSON.stringify({ ...w.videos.read(id(2)), ageRestricted: true }));
		await recordIndexRepair(w.db as never, { entity: 'video', id: id(2), reason: 'ownership-write', error: 'D1 was busy' });
		assert.equal((await elsewhere(w)).body.videoItems[2].ageRestricted, true);
	});

	it('an index row that is to be written again, or says removed, is not trusted: the record is read', async () => {
		const w = await world(5);
		await w.get(PAGE);
		await w.lostIndex.put(id(1), JSON.stringify({ ...w.videos.read(id(1)), title: 'Renamed' }));
		w.db.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').run(`${ownershipDirtyPrefix('video')}${id(1)}`, '1', 1);
		const dirty = await elsewhere(w);
		assert.equal(dirty.body.videoItems[1].title, 'Renamed');
		assert.equal(videoReads(dirty.reads), 1);
		for (const column of ['is_deleted', 'is_hidden']) {
			w.db.db.prepare(`UPDATE content_ownership SET ${column} = 1 WHERE id = '${id(3)}'`).run();
			assert.ok((await elsewhere(w)).reads.some((read) => read.startsWith('videos.') && read.includes(id(3))), column);
			w.db.db.prepare(`UPDATE content_ownership SET ${column} = 0 WHERE id = '${id(3)}'`).run();
		}
	});

	it('what plays of a kept item is not noted as a decision of this request', async () => {
		const w = await world(3);
		await writeFeatureSwitch(w.env as never, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'admin', currentStored: false });
		const noted = async () => [...(await collectBlurDecisions(async () => void (await elsewhere(w)))).keys()].sort();
		assert.deepEqual(await noted(), list(3));
		await w.write(id(1), { title: 'Renamed' });
		assert.deepEqual(await noted(), [id(1)]);
	});

	it('a playlist that turned private, hidden or deleted is not found', async () => {
		for (const change of [{ isPublic: false }, { isHidden: true }, { isDeleted: true }]) {
			const w = await world(3);
			await w.get(PAGE);
			w.playlists.store.set('p', JSON.stringify(playlist(list(3), change)));
			await assert.rejects(elsewhere(w), /: 404 /);
		}
	});

	it('without readable marks, or after a release, every video is read', async () => {
		const w = await world(5);
		await w.get(PAGE);
		await w.release('next');
		assert.equal(videoReads((await elsewhere(w)).reads), 5);
		assert.equal(videoReads((await elsewhere(w)).reads), 0, 'kept again with the new marks');
		for (const key of [...w.settings.store.keys()]) if (key.includes('/ready/')) w.settings.store.delete(key);
		assert.equal(videoReads((await elsewhere(w)).reads), 5);
	});
});

describe('what is kept, and for how long', () => {
	it('nothing of a private playlist, of Watch later, or of a private video', async () => {
		const w = await world(3, { isPublic: false });
		assert.equal(shown((await w.get(PAGE, 'anna')).body).length, 3);
		assert.deepEqual(keptKeys(w), []);
		const own = await world(3, { id: 'p', isPublic: false, channelId: '', systemType: 'watch_later' });
		await own.get(PAGE, 'anna');
		assert.deepEqual(keptKeys(own), []);
		const mixed = await world(3, {}, { [id(1)]: { isPublic: false } });
		assert.ok(shown((await mixed.get(PAGE, 'bilal')).body).includes(id(1)));
		const kept = JSON.parse(mixed.settings.store.get(keptKeys(mixed)[0]!)!);
		assert.deepEqual(Object.keys(kept).sort(), [id(0), id(2)]);
	});

	it('an item for a day, then it is made again; the sweep removes what nobody opened', async () => {
		const w = await world(3);
		await w.get(PAGE);
		const [key] = keptKeys(w);
		const kept = JSON.parse(w.settings.store.get(key!)!);
		for (const item of Object.values<Json>(kept)) item.at -= 24 * 60 * 60 * 1000;
		w.settings.store.set(key!, JSON.stringify(kept));
		assert.equal(videoReads((await elsewhere(w)).reads), 3);
		const others = w.settings.store.size - 1;
		assert.equal(await sweepPlaylistItems({ global_settings: w.settings as never }), 0);
		assert.equal(await sweepPlaylistItems({ global_settings: w.settings as never }, Date.now() + 24 * 60 * 60 * 1000 + 1000), 1);
		assert.equal(w.settings.store.size, others, 'and nothing else of the bucket');
	});

	it('the sweep goes by the oldest item, not by the last write', async () => {
		const w = await world(3);
		await w.get(PAGE);
		const [key] = keptKeys(w);
		const day = 24 * 60 * 60 * 1000;
		const kept = JSON.parse(w.settings.store.get(key!)!);
		for (const item of Object.values<Json>(kept)) item.at -= day - 60_000;
		w.settings.store.set(key!, JSON.stringify(kept));
		await w.write(id(1), { title: 'Renamed' });
		assert.equal(videoReads((await elsewhere(w)).reads), 1, 'written again with two old items');
		const settings = { global_settings: w.settings as never };
		assert.equal(await sweepPlaylistItems(settings), 0);
		assert.equal(await sweepPlaylistItems(settings, Date.now() + 61_000), 1);
	});

	it('nothing of a video that left the list or is not public any more', async () => {
		const w = await world(4);
		await w.get(PAGE);
		await w.write(id(1), { isPublic: false });
		w.playlists.store.set('p', JSON.stringify(playlist([id(0), id(1), id(2)], { dateModified: '2026-02-01T00:00:00.000Z' })));
		await elsewhere(w);
		assert.deepEqual(Object.keys(JSON.parse(w.settings.store.get(keptKeys(w)[0]!)!)).sort(), [id(0), id(2)]);
	});

	it('the erasure of an account drops them', async () => {
		const w = await world(3);
		await w.get(PAGE);
		assert.equal(keptKeys(w).length, 1);
		assert.ok(w.settings.store.get(keptKeys(w)[0]!)!.includes('"fan"'), 'it holds who liked a video');
		const empty = Object.fromEntries(['channel_sections', 'channel_tabs', 'community_posts', 'reports', 'watch_history', 'subtitles', 'SCHEDULED_VIDEOS', 'ADMIN_BACKUPS', 'upload-defaults'].map((name) => [name, new MemoryBucket()]));
		const env = { ...w.env, ...empty, profiles: new MemoryBucket({ fan: { id: 'fan', email: 'f@example.test' } }) };
		assert.equal((await eraseUserData(env as never, 'fan', new OperationBudget(5000))).complete, true);
		await w.settle();
		assert.deepEqual(keptKeys(w), []);
		await elsewhere(w);
		assert.ok(![...w.settings.store.values()].join().includes('"fan"'), 'and the next answer does not bring it back');
	});

	it('a request that read the videos before an erasure keeps nothing of them after it', async () => {
		const settings = (w: ListWorld) => ({ global_settings: w.settings as never });
		const w = await world(3);
		const get = w.videos.get.bind(w.videos);
		let erased = false;
		w.videos.get = async (key: string) => {
			const before = await get(key);
			if (!erased) {
				erased = true;
				await dropPlaylistItems(settings(w));
			}
			return before;
		};
		assert.equal(shown((await w.get(PAGE)).body).length, 3);
		assert.ok(erased);
		assert.deepEqual(keptKeys(w), []);
		w.videos.get = get;
		// The Worker ended between the write and that look: the sweep finds it
		w.settings.uploaded.set(PLAYLIST_ITEMS_ERASED_KEY, new Date(Date.now() - 120_000));
		await elsewhere(w);
		assert.equal(await sweepPlaylistItems(settings(w)), 0, 'made after the erasure');
		w.settings.uploaded.set(PLAYLIST_ITEMS_ERASED_KEY, new Date());
		assert.equal(await sweepPlaylistItems(settings(w)), 1);
		assert.deepEqual(keptKeys(w), []);
	});
});

describe('an automatic order from the index is the order from the records', () => {
	const change: Record<string, Json> = {
		[id(0)]: { title: 'الدرس العاشر', duration: undefined },
		[id(1)]: { title: 'الدرس الثاني', views: undefined },
		[id(2)]: { title: 'Part 10', publishedAt: '2020-01-01T00:00:00.000Z' },
		[id(3)]: { title: 'Part 2', isPublic: false },
		[id(4)]: { title: '', dateCreated: undefined },
		[id(5)]: { isDeleted: true },
		[id(6)]: { isHidden: true },
		[id(7)]: { uploadStatus: 'processing', duration: 5 },
	};
	const videos = [...list(12), 'gone'];
	const videoAddedAt = { [id(3)]: '2026-05-01T00:00:00.000Z', [id(9)]: '2026-04-01T00:00:00.000Z' };
	for (const sortField of ['title', 'published', 'views', 'duration', 'added'] as const) for (const sortDirection of ['asc', 'desc'] as const) {
		it(`${sortField}, ${sortDirection}`, async () => {
			const w = await listWorld({ shorts: 0, videos: 12, change });
			const sort: PlaylistSort = { sortMode: 'auto', sortField, sortDirection };
			const stored = playlist(videos, { ...sort, videoAddedAt }) as never;
			const wanted = orderOf(stored, await loadPlaylistVideos(w.env as never, videos), sort);
			assert.deepEqual((await orderedPlaylist(w.env as never, stored)).ids, wanted);
			assert.deepEqual((await orderedPlaylist({ videos: w.env.videos }, stored)).ids, wanted, 'without an index, from the records');
		});
	}

	it('a video whose row waits for a repair is sorted by its record', async () => {
		const w = await world(3, auto());
		await w.lostIndex.put(id(0), JSON.stringify({ ...w.videos.read(id(0)), title: 'Zzz' }));
		await recordIndexRepair(w.db as never, { entity: 'video', id: id(0), reason: 'ownership-write', error: 'D1 was busy' });
		const { body, reads } = await w.get(PLAIN);
		assert.deepEqual(body.videos, [id(1), id(2), id(0)]);
		assert.equal(videoReads(reads), 1);
	});

	it('nothing could be read: the stored order is served and left as it is', async () => {
		const w = await world(3, auto({ sortDirection: 'desc' }));
		const broken = { videos: { get: async () => { throw new Error('10001'); } } };
		const ordered = await orderedPlaylist(broken as never, w.playlists.read('p') as never);
		assert.deepEqual(ordered.ids, list(3));
		assert.equal(ordered.sortedBy, undefined);
	});
});
