/**
 * What GET /api/shorts, /api/videos and /api/discovery/home read for one answer, and that a list made from kept videos
 * (lib/listedVideos.ts) is the list made from storage: same order, pages and fields, and never a video that is not
 * public now. Production's slow request lines of 2027-01-01 had 15 to 29 video reads each.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recordIndexRepair, withIndexedVideos } from '@al-ummah/shared-types';
import { publicShortsAfter } from '../src/lib/media/public-play';
import { installColoCache, listWorld, pagesExpire, type ColoCache, type Json, type ListWorld } from './list-world';

const SHORTS = '/api/shorts?limit=12';
const VIDEOS = '/api/videos?limit=12';
const of = (reads: string[], prefix: string) => reads.filter((read) => read.startsWith(prefix)).length;
const videoReads = (reads: string[]) => of(reads, 'videos.');
const ids = (body: Json): string[] => (body.items ?? body.data).map((v: Json) => v.id);

const realCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
let cache: ColoCache;
beforeEach(() => { cache = installColoCache(); });
afterEach(() => {
	if (realCaches) Object.defineProperty(globalThis, 'caches', realCaches);
	else Reflect.deleteProperty(globalThis, 'caches');
});
/** The next visit, after the whole answers kept for 30 and 60 s */
const later = (w: ListWorld, path: string, as?: string) => {
	pagesExpire(cache);
	return w.get(path, as);
};
/** The same request with nothing kept: what storage alone answers */
const fromStorage = async (w: ListWorld, path: string, as?: string) => {
	const kept = new Map(cache.entries);
	cache.entries.clear();
	const answer = await w.get(path, as);
	cache.entries = kept;
	return answer;
};

describe('reads and waits of one answer', () => {
	for (const [path, rounds] of [[SHORTS, 2], ['/api/shorts?after=s05&limit=12', 2], [VIDEOS, 2], [`${VIDEOS}&channelId=c1`, 4]] as const) {
		it(`${path}: a video read for each one shown, then none`, async () => {
			const w = await listWorld({ videos: 60 });
			const first = await w.get(path);
			assert.equal(videoReads(first.reads), 12, first.reads.join('\n'));
			assert.ok(first.rounds <= rounds, JSON.stringify(first.steps, null, 1));
			const next = await later(w, path);
			assert.equal(videoReads(next.reads), 0, next.reads.join('\n'));
			assert.deepEqual(ids(next.body), ids(first.body));
		});
	}

	it('Shorts: settings, channels and uploaders are each read once', async () => {
		const { reads } = await (await listWorld()).get(SHORTS);
		assert.equal(of(reads, 'channels.'), 5);
		assert.equal(of(reads, 'profiles.'), 2);
		assert.equal(of(reads, 'global_settings.get'), 2);
		assert.equal(of(reads, 'global_settings.list'), 1);
		assert.equal(of(reads, 'SEARCH_DB'), 1);
	});

	it('Shorts: a candidate that drops out costs the reads of its replacement, not of a second page', async () => {
		const w = await listWorld();
		await w.lostIndex.put('s03', JSON.stringify({ ...w.videos.read('s03'), isHidden: true }));
		const { body, reads } = await w.get(SHORTS);
		assert.deepEqual(ids(body), ['s00', 's01', 's02', 's04', 's05', 's06', 's07', 's08', 's09', 's10', 's11', 's12']);
		assert.equal(videoReads(reads), 16);
	});

	it('Shorts and videos share what is kept', async () => {
		const w = await listWorld();
		await w.get(SHORTS);
		const { reads } = await w.get(`${VIDEOS}&format=short`);
		assert.equal(videoReads(reads), 0);
	});

	it('Home asks for the visibility marks beside its rows, and for no video while nothing changed', async () => {
		const w = await listWorld({ videos: 60, rails: true });
		const { body, rounds, steps, reads } = await w.get('/api/discovery/home?limit=8');
		assert.ok(body.data.rails.length > 1);
		assert.ok(rounds <= 3);
		const snapshot = steps.find((step) => step.some((read) => read.includes('snapshot.json')))!;
		assert.ok(snapshot.includes('global_settings.list'), JSON.stringify(steps, null, 1));
		assert.equal(videoReads(reads), 0);
	});

	it('Home: a comment hidden by admin-api costs no read', async () => {
		const w = await listWorld({ videos: 60, rails: true });
		const first = (await w.get('/api/discovery/home?limit=8')).body.data.rails[0].data[0].id;
		const admin = withIndexedVideos({ videos: w.lostIndex, SEARCH_DB: w.db }, { logger: console }) as Json;
		const { comments: [comment, ...others], ...video } = w.videos.read(first) as Json;
		await admin.videos.put(first, JSON.stringify({ ...video, comments: [{ ...comment, status: 'held' }, ...others] }));
		cache.entries.clear();
		const { reads } = await w.get('/api/discovery/home?limit=8');
		assert.ok(reads.length > 0, 'made again');
		assert.equal(videoReads(reads), 0, reads.join('\n'));
	});
});

describe('the same answer from kept videos', () => {
	const odd: Record<string, Json> = {
		s01: { likes: undefined, comments: undefined, views: undefined, tags: undefined },
		s02: { thumbnailType: 'custom', madeForKids: true, description: 'words' },
		s04: { processingIssue: { kind: 'stalled', reason: 'for the channel only' }, dislikes: [{ userId: 'someone' }] },
		v01: { likes: undefined, comments: undefined, uploadStatus: undefined, channelId: undefined },
		v02: { ageRestricted: true, processingIssue: { kind: 'stalled', reason: 'for the channel only' } },
	};
	for (const path of [SHORTS, VIDEOS, `${VIDEOS}&format=video`, `${VIDEOS}&format=short`, `${VIDEOS}&sort=views`, `${VIDEOS}&sort=likes`, `${VIDEOS}&channelId=c2`]) {
		it(`${path}, field for field`, async () => {
			const w = await listWorld({ change: odd });
			const first = await w.get(path);
			const kept = await later(w, path);
			assert.ok(ids(first.body).length > 0);
			assert.equal(videoReads(kept.reads), 0, 'made from what was kept');
			// Signed addresses end on the hour: the same within it
			assert.deepEqual(kept.body, first.body);
		});
	}

	it('pages: every Short once, in the order of the index, whatever drops out between', async () => {
		const gone = ['s02', 's12', 's13', 's14', 's30'];
		// Two of one minute, and two without a date, which come last
		const w = await listWorld({ change: { s08: { dateCreated: '2026-11-30T23:53:00.000Z' } } });
		w.db.db.prepare("UPDATE search_videos SET created_at = NULL WHERE id IN ('s20', 's21')").run();
		for (const id of gone) await w.lostIndex.put(id, JSON.stringify({ ...w.videos.read(id), isPublic: false }));
		const order = (w.db.db.prepare('SELECT id FROM search_videos WHERE is_short = 1 ORDER BY created_at DESC, rowid DESC').all() as { id: string }[]).map((r) => r.id).filter((id) => !gone.includes(id));
		for (const limit of [1, 5, 12]) for (let visit = 0; visit < 2; visit++) {
			const seen: string[] = [];
			let after: string | null = null;
			do {
				const page: Awaited<ReturnType<typeof publicShortsAfter>> = await publicShortsAfter(w.env as never, after, limit, undefined, { requestUrl: 'https://videos.api.test/', waitUntil: null });
				seen.push(...page.items.map((i) => i.id));
				after = page.next;
			} while (after && seen.length < 100);
			assert.deepEqual(seen, order, `pages of ${limit}, visit ${visit}`);
		}
		assert.deepEqual(ids((await w.get('/api/shorts?after=unknown&limit=4')).body), order.slice(0, 4), 'not a listed Short: from the newest');
	});

	it('pages of videos go on where the last one ended', async () => {
		const w = await listWorld();
		const walk = async () => {
			const seen: string[] = [];
			let cursor = '';
			do {
				const { body } = await later(w, `/api/videos?limit=7${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
				seen.push(...ids(body));
				cursor = body.cursor;
			} while (cursor);
			return seen;
		};
		const first = await walk();
		assert.equal(new Set(first).size, 80);
		assert.equal(first.length, 80);
		assert.deepEqual(await walk(), first);
	});

	it('views that were counted since are shown', async () => {
		const w = await listWorld();
		await w.get(SHORTS);
		w.db.db.prepare("UPDATE search_videos SET views = 5000 WHERE id = 's00'").run();
		w.db.db.prepare("UPDATE content_ownership SET views = 5000 WHERE id = 's00'").run();
		assert.equal((await later(w, SHORTS)).body.items[0].views, 5000);
		assert.equal((await later(w, VIDEOS)).body.data.find((v: Json) => v.id === 's00').views, 5000);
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
			const w = await listWorld({ shorts: 15, videos: 15, rails: false });
			const paths = [SHORTS, '/api/shorts?after=s00&limit=12', VIDEOS, `${VIDEOS}&format=short`, `${VIDEOS}&channelId=c2`];
			for (const path of paths) assert.ok(ids((await w.get(path)).body).includes('s01'), path);
			await w.lostIndex.put('s01', JSON.stringify({ ...w.videos.read('s01'), ...change }));
			assert.equal((w.db.db.prepare("SELECT visible FROM search_videos WHERE id = 's01'").get() as Json).visible, 1, 'the index row is stale');
			for (const path of paths) {
				assert.ok(!ids((await later(w, path)).body).includes('s01'), path);
				assert.ok(!ids((await later(w, path, 'viewer')).body).includes('s01'), `${path}, signed in`);
			}
		});
	}

	it('erased from storage', async () => {
		const w = await listWorld();
		await w.get(SHORTS);
		await w.lostIndex.delete('s01');
		assert.ok(!ids((await later(w, SHORTS)).body).includes('s01'));
		assert.ok(!ids((await later(w, VIDEOS)).body).includes('s01'));
	});

	it('an age limit or a new title is in the next list', async () => {
		const w = await listWorld();
		await w.get(VIDEOS);
		await w.get(SHORTS);
		await w.write('s01', { ageRestricted: true, title: 'Renamed' });
		const listed = (await later(w, VIDEOS)).body.data.find((v: Json) => v.id === 's01');
		assert.equal(listed.ageRestricted, true);
		assert.equal(listed.title, 'Renamed');
		assert.equal((await later(w, SHORTS)).body.items[1].title, 'Renamed');
	});

	it('an edit that the index does not have yet, but is waiting to repair, is read', async () => {
		const w = await listWorld();
		await w.get(SHORTS);
		await w.get(VIDEOS);
		await w.lostIndex.put('s01', JSON.stringify({ ...w.videos.read('s01'), ageRestricted: true, title: 'Renamed' }));
		await recordIndexRepair(w.db as never, { entity: 'video', id: 's01', reason: 'search-write', error: 'D1 was busy' });
		assert.equal((await later(w, VIDEOS)).body.data.find((v: Json) => v.id === 's01').title, 'Renamed');
		assert.equal((await later(w, SHORTS)).body.items[1].title, 'Renamed');
	});

	// Each from a world of its own: an answer that read the record would keep it for the next
	for (const [name, path, as] of [
		['in all channels', VIDEOS, undefined],
		['in all channels, signed in', VIDEOS, 'viewer'],
		['in one channel', `${VIDEOS}&channelId=c2`, undefined],
		['in one channel, signed in', `${VIDEOS}&channelId=c2`, 'viewer'],
	] as const) {
		it(`and so is it ${name}`, async () => {
			const w = await listWorld();
			const title = async () => (await later(w, path, as)).body.data.find((v: Json) => v.id === 's01')?.title;
			assert.equal(await title(), 'Title s01');
			await w.lostIndex.put('s01', JSON.stringify({ ...w.videos.read('s01'), title: 'Renamed' }));
			assert.equal(await title(), 'Title s01', 'kept, while nothing says that the row is behind');
			await recordIndexRepair(w.db as never, { entity: 'video', id: 's01', reason: 'ownership-write', error: 'D1 was busy' });
			assert.equal(await title(), 'Renamed');
		});
	}

	it('Shorts of a channel that was suspended, hidden or made private, or of a test account', async () => {
		for (const change of [{ isSuspended: true }, { isHidden: true }, { isPrivate: true }, { isDeleted: true }]) {
			const w = await listWorld();
			await w.get(SHORTS);
			w.channels.store.set('c2', JSON.stringify({ ...w.channels.read('c2'), ...change }));
			const { items } = (await later(w, SHORTS)).body;
			assert.equal(items.length, 12);
			assert.ok(!items.some((v: Json) => v.channelId === 'c2'), JSON.stringify(change));
			cache.entries.clear();
		}
		const w = await listWorld();
		await w.get(SHORTS);
		w.env.profiles.store.set('bilal', JSON.stringify({ id: 'bilal', email: 'x@e2e.alummahnow.net' }));
		assert.ok(!(await later(w, SHORTS)).body.items.some((v: Json) => ['c2', 'c4'].includes(v.channelId)));
	});

	it('without readable visibility marks nothing is kept: every video is read, as before', async () => {
		const w = await listWorld();
		for (const key of [...w.settings.store.keys()]) if (key.includes('/ready/')) w.settings.store.delete(key);
		await w.get(SHORTS);
		await w.get(VIDEOS);
		assert.equal(videoReads((await later(w, SHORTS)).reads), 12);
		assert.equal(videoReads((await later(w, VIDEOS)).reads), 12);
		assert.ok(![...cache.entries.keys()].some((url) => url.includes('/listed-video/')));
	});
});

describe("a signed-in viewer's own data stays theirs", () => {
	const keptText = () => [...cache.entries].map(([url, entry]) => url + entry.body).join('\n');

	it("an owner sees their private videos and file names; neither is kept, and a visitor gets neither", async () => {
		const w = await listWorld({ change: { s01: { isPublic: false }, s03: { processingIssue: { kind: 'stalled', reason: 'for the channel only' } } } });
		for (const path of [VIDEOS, `${VIDEOS}&channelId=c2`, `${VIDEOS}&sort=likes`]) {
			// Once from storage, once with what everyone's visits kept
			for (let visit = 0; visit < 2; visit++) {
				const mine = (await later(w, path, 'bilal')).body;
				assert.deepEqual(mine, (await fromStorage(w, path, 'bilal')).body, path);
				if (path.includes('sort=')) continue;
				assert.ok(ids(mine).includes('s01'), path);
				assert.equal(mine.data.find((v: Json) => v.id === 's06' || v.id === 's03').originalFilename?.startsWith('private-name-'), true, path);
				await later(w, path);
			}
			const visitor = (await later(w, path)).body;
			assert.ok(!ids(visitor).includes('s01'));
			assert.ok(!JSON.stringify(visitor).includes('private-name-') && !JSON.stringify(visitor).includes('for the channel only'));
		}
		const kept = keptText();
		assert.ok(kept.includes('/listed-video/v1/s03'), 'public ones are kept');
		for (const word of ['/listed-video/v1/s01', 'private-name-', 'for the channel only', 'words of a viewer', 'bilal@', 'isLiked']) assert.ok(!kept.includes(word), word);
	});

	it("a viewer's blocked channels are left out for them alone", async () => {
		const w = await listWorld();
		w.db.db.prepare("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('viewer', 'channel', 'c2', 1)").run();
		const mine = (await w.get(SHORTS, 'viewer')).body.items;
		assert.ok(mine.length > 0 && !mine.some((v: Json) => v.channelId === 'c2'));
		assert.ok((await later(w, SHORTS)).body.items.some((v: Json) => v.channelId === 'c2'));
	});
});
