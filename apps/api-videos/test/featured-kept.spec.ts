/**
 * The choice of the featured video kept for guests (lib/ranking/featured-kept.ts): each way a video can stop showing,
 * and each change to the pins or the never list, counts on the very next request; nothing of a signed-in viewer or of
 * a guest's own lists is kept; and when the choice runs out, one request makes the next one.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeNotInterested, encodeViewerBlocks, syncSearchDocument } from '@al-ummah/shared-types';
import { DiscoveryFeatured, featuredCachePolicy } from '../src/endpoints/discovery/featured';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { resetFeaturedCacheForTests, resolveFeatured } from '../src/lib/ranking/featured';
import { resetKeptFeaturedForTests } from '../src/lib/ranking/featured-kept';
import { viewerBlockFilter } from '../src/lib/viewer-block-filter';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-03T12:00:00Z');
const TENANT = Symbol.for('aun.currentTenant');

/** Counts the reads, and can take its time or fail. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	slow = 0;
	broken = false;
	async get(key: string) {
		this.reads.push(key);
		if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow));
		if (this.broken) throw new Error('R2 is away');
		return super.get(key);
	}
}

/** The colo's cache, shared by every isolate, with the lifetimes of its entries. */
class EdgeCache {
	entries = new Map<string, { body: string; until: number }>();
	async match(key: string) {
		const hit = this.entries.get(key);
		return hit && hit.until > Date.now() ? new Response(hit.body) : undefined;
	}
	async put(key: string, response: Response) {
		const age = Number(/max-age=(\d+)/.exec(response.headers.get('Cache-Control') ?? '')?.[1]);
		this.entries.set(key, { body: await response.text(), until: Date.now() + age * 1000 });
	}
	async delete(key: string) { return this.entries.delete(key); }
}

let edge: EdgeCache;
const newIsolate = () => { resetFeaturedCacheForTests(); resetKeptFeaturedForTests(); };

async function site(n = 20, days = 0, overrides: (i: number) => object = () => ({})) {
	const search = new SqliteD1();
	const records: Record<string, any> = {};
	for (let i = 0; i < n; i++) {
		const id = `v${String(i).padStart(3, '0')}`;
		records[id] = videoFixture({
			id, title: id, titleLocalized: { en: id, ar: `مرئي ${i}` }, userId: `owner${i % 4}`, channelId: `ch${i % 4}`, language: i % 2 ? 'ar' : 'en', thumbnailUrl: `https://img.test/${i}.jpg`,
			duration: 600, width: 1920, height: 1080, uploadStatus: 'ready', dateCreated: new Date(NOW - (days + (i % 5)) * DAY - i * 60_000).toISOString(), ...overrides(i),
		});
		await syncSearchDocument(search as never, 'video', id, records[id], { version: 1 });
	}
	const videos = new CountingBucket(records);
	const env = { SEARCH_DB: search, NOTIFICATIONS_DB: createSqliteD1(), videos, channels: new MemoryBucket({}), watch_history: new MemoryBucket({}), profiles: new MemoryBucket({}) } as any;
	await runDiscoveryRank(env, NOW);
	videos.reads = [];

	const request = async (options: { surface?: string; language?: string; headers?: Record<string, string>; userId?: string; later?: boolean } = {}) => {
		const app = buildApp((router) => {
			router.use('/api/discovery/featured', featuredCachePolicy);
			router.use('/api/*', viewerBlockFilter);
			router.get('/api/discovery/featured', DiscoveryFeatured);
		}, options.userId ? { userId: options.userId } : null);
		const later: Promise<unknown>[] = [];
		const res = await app.request(`/api/discovery/featured?surface=${options.surface ?? 'home'}&language=${options.language ?? 'en'}`, { headers: options.headers }, env, { waitUntil: (work: Promise<unknown>) => void later.push(work), passThroughOnException() {}, props: {} } as never);
		assert.equal(res.status, 200);
		if (options.later !== false) await Promise.all(later);
		const body = await res.json() as any;
		return { id: (body.data?.id ?? null) as string | null, title: body.data?.title, ...body.metadata, later };
	};
	const change = (id: string, fields: object) => env.videos.put(id, JSON.stringify({ ...env.videos.read(id), ...fields }));
	const pin = (id: string, video: string, fields: Record<string, unknown> = {}) => {
		const row = { surface: 'home', audience: 'everyone', language: 'any', priority: 50, starts_at: null, ends_at: null, ...fields } as any;
		search.db.prepare('INSERT INTO featured_pins (id, surface, video_id, audience, language, priority, starts_at, ends_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run(id, row.surface, video, row.audience, row.language, row.priority, row.starts_at, row.ends_at, 'admin', NOW, NOW);
	};
	return { env, search, videos, request, change, pin };
}

beforeEach((t: any) => {
	t.mock.timers.enable({ apis: ['Date'], now: NOW });
	edge = new EdgeCache();
	(globalThis as any).caches = { default: edge };
	newIsolate();
});
afterEach(() => { delete (globalThis as any).caches; delete (globalThis as any)[TENANT]; });

/** Every way a video leaves the site, by the fields each of them writes. */
const GONE: Record<string, object | null> = {
	private: { isPublic: false },
	unlisted: { isPublic: false, isUnlisted: true },
	'moved to the trash': { isDeleted: true },
	'erased for good': null,
	'taken down by moderation': { isHidden: true },
	'hidden with its suspended channel': { isHidden: true, suspensionHolds: ['ch0'] },
	'deleted with its channel': { markedForDeletion: true },
	'back in review': { review: { status: 'in_review' } },
	'a draft again': { isPublic: false, isDraft: true },
	scheduled: { scheduledPublishStatus: 'scheduled' },
	'held for its premiere': { premiereHold: { streamId: 's1' } },
	'being processed again': { uploadStatus: 'processing' },
};

for (const [kind, days] of [['automatic', 0], ['newest', 90]] as const) {
	describe(`a guest's kept choice (${kind})`, () => {
		it('answers the next guests with one record read, also in another isolate', async () => {
			const { request, videos, change } = await site(20, days);
			const first = await request();
			assert.equal(first.source, kind);
			for (const isolate of ['same', 'other']) {
				if (isolate === 'other') newIsolate();
				videos.reads = [];
				assert.equal((await request()).id, first.id);
				assert.deepEqual(videos.reads, [first.id], `${isolate} isolate`);
			}
			await change(first.id!, { title: 'New title' });
			assert.equal((await request()).title, 'New title', 'the record is never the kept one');
		});

		for (const [how, fields] of Object.entries(GONE)) {
			it(`shows another video at once when the chosen one is ${how}`, async () => {
				const { request, env, change } = await site(20, days);
				const first = await request();
				assert.equal(first.source, kind);
				if (fields) await change(first.id!, fields);
				else env.videos.store.delete(first.id!);
				for (const isolate of ['same', 'other']) {
					if (isolate === 'other') newIsolate();
					const next = await request();
					assert.ok(next.id, 'never empty');
					assert.notEqual(next.id, first.id, `${isolate} isolate`);
				}
			});
		}

		it('is made again when the video goes on the never list, moves to another channel or turns into a Short', async () => {
			const { request, search, change } = await site(20, days);
			const first = await request();
			assert.equal(first.source, kind);
			search.db.prepare("INSERT INTO featured_never (video_id, created_by, created_at) VALUES (?, 'admin', ?)").run(first.id, NOW);
			const second = await request();
			assert.ok(second.id && second.id !== first.id);
			await change(second.id!, { isShort: true, duration: 40, width: 1080, height: 1920 });
			const third = await request();
			assert.ok(third.id && ![first.id, second.id].includes(third.id));
		});

		it('lasts 60 seconds at most', async (t: any) => {
			const { request, videos } = await site(20, days);
			assert.equal((await request()).source, kind);
			for (const [seconds, reads] of [[44, 1], [60, 2]] as const) {
				t.mock.timers.setTime(NOW + seconds * 1000);
				newIsolate();
				videos.reads = [];
				await request();
				assert.ok(reads === 1 ? videos.reads.length === 1 : videos.reads.length > 1, `${seconds} s: ${videos.reads.length} reads`);
			}
		});

		it('is made again by one request when many come as it runs out', async (t: any) => {
			const { request, videos } = await site(20, days);
			assert.equal((await request()).source, kind);
			t.mock.timers.setTime(NOW + 61_000);
			newIsolate();
			videos.reads = [];
			videos.slow = 5;
			const answers = await Promise.all(Array.from({ length: 30 }, () => request()));
			assert.equal(new Set(answers.map((a) => a.id)).size, 1);
			assert.ok(answers[0].id);
			const chosen = answers[0].id;
			assert.ok(videos.reads.filter((id) => id !== chosen).length <= 40, `one build, not thirty: ${videos.reads.length} reads`);
		});

		it('is renewed after an answer, so a busy page never waits for the next one', async (t: any) => {
			const { request, videos } = await site(20, days);
			assert.equal((await request()).source, kind);
			t.mock.timers.setTime(NOW + 50_000);
			videos.reads = [];
			const many = await Promise.all(Array.from({ length: 10 }, () => request({ later: false })));
			await Promise.all(many.flatMap((a) => a.later));
			assert.ok(videos.reads.length <= 10 + 30, `one renewal, not ten: ${videos.reads.length} reads`);
			t.mock.timers.setTime(NOW + 70_000);
			newIsolate();
			videos.reads = [];
			await request();
			assert.equal(videos.reads.length, 1, 'the renewed choice is at the edge');
		});
	});
}

describe('pins and the kept choice', () => {
	it('a new, changed, scheduled, expired or removed pin counts at once', async (t: any) => {
		const { request, search, pin } = await site();
		const auto = (await request()).id;
		const others = ['v001', 'v002', 'v003'].filter((id) => id !== auto);
		pin('p1', others[0]);
		assert.deepEqual([(await request()).id, (await request()).source], [others[0], 'pin']);
		search.db.prepare('UPDATE featured_pins SET video_id = ? WHERE id = ?').run(others[1], 'p1');
		assert.equal((await request()).id, others[1]);
		search.db.prepare("UPDATE featured_pins SET audience = 'signed_in' WHERE id = 'p1'").run();
		const standIn = await request();
		assert.deepEqual([standIn.source, standIn.fallback], ['automatic', true]);
		search.db.prepare("UPDATE featured_pins SET audience = 'everyone', starts_at = ?, ends_at = ? WHERE id = 'p1'").run(NOW + 5000, NOW + 10_000);
		assert.deepEqual([(await request()).source, (await request()).fallback], ['automatic', false]);
		t.mock.timers.setTime(NOW + 6000);
		assert.equal((await request()).id, others[1]);
		t.mock.timers.setTime(NOW + 11_000);
		assert.equal((await request()).source, 'automatic');
		search.db.prepare('UPDATE featured_pins SET starts_at = NULL, ends_at = NULL').run();
		assert.equal((await request()).source, 'pin');
		search.db.prepare('UPDATE featured_pins SET deleted_at = ?').run(NOW);
		assert.equal((await request()).source, 'automatic');
	});

	it("reads a pinned video once per request, and shows the next one when it can't show", async () => {
		const { request, pin, videos, change } = await site();
		pin('p1', 'v002');
		await request();
		videos.reads = [];
		assert.equal((await request()).id, 'v002');
		assert.deepEqual(videos.reads, ['v002']);
		for (const fields of Object.values(GONE).filter(Boolean)) {
			await change('v002', { isPublic: true, isUnlisted: false, isDeleted: false, isHidden: false, markedForDeletion: false, review: null, isDraft: false, scheduledPublishStatus: undefined, premiereHold: null, uploadStatus: 'ready' });
			assert.equal((await request()).id, 'v002');
			await change('v002', fields!);
			const next = await request();
			assert.ok(next.id && next.id !== 'v002', JSON.stringify(fields));
		}
	});

	it('is not used when the pins cannot be read', async () => {
		const { request, env, videos } = await site();
		await request();
		newIsolate();
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { if (sql.includes('featured_pins')) throw new Error('D1 is away'); return prepare.call(this, sql); };
		videos.reads = [];
		assert.ok((await request()).id);
		assert.ok(videos.reads.length > 1, 'chosen afresh');
	});
});

describe('who shares the kept choice', () => {
	it('keeps the surfaces and languages apart', async () => {
		const { request, pin } = await site();
		pin('p1', 'v001', { surface: 'home', language: 'ar' });
		pin('p2', 'v002', { surface: 'explore', language: 'en' });
		for (let round = 0; round < 2; round++) {
			assert.equal((await request({ language: 'ar' })).id, 'v001');
			assert.equal((await request({ surface: 'explore' })).id, 'v002');
			assert.equal((await request()).source, 'automatic');
			assert.equal((await request({ surface: 'explore', language: 'ar' })).source, 'automatic');
		}
		// Home in both languages and Explore in both: an entry each
		assert.equal(new Set([...edge.entries.keys()].map((key) => new URL(key).pathname)).size, 4);
	});

	it('keeps brands apart, on the same address and in the same isolate', async () => {
		const ours = await site(20);
		const theirs = await site(3, 0, () => ({ channelId: 'theirs' }));
		let tenant = 'default';
		(globalThis as any)[TENANT] = () => tenant;
		const mine = await ours.request();
		tenant = 'brand-b';
		theirs.videos.reads = [];
		const other = await theirs.request();
		assert.ok(theirs.videos.reads.length > 1, 'its own choice, not ours');
		assert.ok(['v000', 'v001', 'v002'].includes(other.id!));
		tenant = 'default';
		ours.videos.reads = [];
		assert.equal((await ours.request()).id, mine.id);
		assert.deepEqual(ours.videos.reads, [mine.id]);
	});

	it("neither reads nor fills it for a signed-in viewer, a failed token or a guest's not-interested list", async () => {
		const { request, videos } = await site();
		const lists = { 'X-Not-Interested': encodeNotInterested(['v000']) };
		for (const options of [{ userId: 'u1' }, { headers: { Authorization: 'Bearer expired' } }, { headers: lists }]) await request(options);
		assert.equal(edge.entries.size, 0);
		const guest = await request();
		assert.equal(edge.entries.size, 1);
		const hides = { 'X-Not-Interested': encodeNotInterested([guest.id!]) };
		videos.reads = [];
		const other = await request({ headers: hides });
		assert.ok(other.id && other.id !== guest.id);
		assert.equal((await request()).id, guest.id, 'nobody else is affected');
	});

	it('leaves a blocked channel out for the guest who blocked it only', async () => {
		const { request, videos } = await site();
		const guest = await request();
		const blocked = { 'X-Viewer-Blocks': encodeViewerBlocks([{ kind: 'channel', id: videos.read(guest.id!).channelId }] as never) };
		assert.equal((await request({ headers: blocked })).id, null);
		assert.equal((await request()).id, guest.id);
	});
});

describe('the last resort', () => {
	/** The rule as written: the first landscape one of 24, else the first one. */
	const expected = (order: string[], record: (id: string) => any, open: (v: any) => boolean) => {
		const shown = order.map(record).filter(open).slice(0, 24);
		return (shown.find((v) => !v.isShort && !(v.height >= v.width)) ?? shown[0])?.id ?? null;
	};
	const rail = (search: SqliteD1) => {
		const read = (scope: string) => search.db.prepare("SELECT video_id FROM discovery_rail_items WHERE rail = 'new' AND scope = ? ORDER BY position LIMIT 32").all(scope).map((r) => String(r.video_id));
		const own = read('lang:en');
		return own.length ? own : read('');
	};

	it('reads the newest four, and the others only when none of them fits', async () => {
		const { env, search, videos } = await site(40, 90);
		const order = rail(search);
		assert.ok(order.length >= 30);
		const viewer = { userId: 'u1', language: 'en' as const };
		await resolveFeatured(env, 'home', viewer); // the ranked list is held from here on
		videos.reads = [];
		assert.equal((await resolveFeatured(env, 'home', viewer)).video?.id, order[0]);
		assert.deepEqual(videos.reads, order.slice(0, 4));
	});

	it('gives the video that reading all of them gives', async () => {
		const portrait = { width: 1080, height: 1920 };
		const cases: [string, (at: number) => object][] = [
			['the first', () => ({})],
			['the third, behind portrait ones', (at) => (at < 2 ? portrait : {})],
			['the tenth', (at) => (at < 9 ? portrait : {})],
			['one behind private ones', (at) => (at < 7 ? { isPublic: false } : {})],
			['the 30th: too far for the 24', (at) => (at < 29 ? portrait : {})],
			['a portrait one when there is nothing else', (at) => (at < 2 ? { isHidden: true } : portrait)],
			['none', () => ({ isPublic: false })],
		];
		for (const [name, fields] of cases) {
			newIsolate();
			const { env, search, change } = await site(40, 90);
			const order = rail(search);
			for (const [at, id] of order.entries()) await change(id, fields(at));
			if (name === 'none') for (const id of Object.keys(Object.fromEntries(env.videos.store))) await change(id, { isPublic: false });
			const result = await resolveFeatured(env, 'home', { userId: 'u1', language: 'en' });
			assert.equal(result.video?.id ?? null, expected(order, (id) => env.videos.read(id), (v) => v.isPublic !== false && !v.isHidden), name);
		}
	});
});
