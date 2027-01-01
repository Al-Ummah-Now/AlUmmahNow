/**
 * Which writes of a video end what is kept of public videos (packages/shared-types/src/discovery-visibility.ts), and
 * Home's snapshot after a release (src/lib/ranking/homeCache.ts). Nothing kept may be used for a video that is not public.
 */
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { discoveryVisibilityEpochs, isVideoPubliclyVisible, reconcileDiscoveryVisibility, recordDiscoveryWriter, withDiscoveryVisibilityWrites } from '@al-ummah/shared-types';
import { HOME_SNAPSHOT_KEY } from '../src/lib/ranking/homeCache';
import { MemoryBucket } from './helpers';
import { installColoCache, listWorld, pagesExpire, type ColoCache, type Json } from './list-world';

const MARKS = 'discovery/visibility/v1/';
const PUBLIC = { id: 'v', uploadStatus: 'ready', isPublic: true };
const NOT_PUBLIC: Record<string, Json> = {
	private: { isPublic: false }, unlisted: { isPublic: false, isUnlisted: true }, hidden: { isHidden: true }, deleted: { isDeleted: true },
	'channel deleted': { markedForDeletion: true }, processing: { uploadStatus: 'processing' }, 'in review': { review: { status: 'in_review' } },
	draft: { isDraft: true }, scheduled: { scheduledPublishStatus: 'scheduled' }, premiere: { premiereHold: { streamId: 's' } },
};
const body = (change: Json = {}) => JSON.stringify({ ...PUBLIC, ...change });

/** Etags follow the body, as in R2: the same body again has the same etag. */
class HashedBucket extends MemoryBucket {
	etag(key: string): string {
		return createHash('sha256').update(this.store.get(key) ?? '').digest('hex');
	}
}

async function readySettings(): Promise<MemoryBucket> {
	const settings = new MemoryBucket();
	for (const writer of ['admin-api', 'api-videos'] as const) {
		await recordDiscoveryWriter(settings as never, writer);
		settings.uploaded.set(`${MARKS}ready/${writer}`, new Date(Date.now() - 120_001));
	}
	return settings;
}

async function world(stored?: string) {
	const settings = await readySettings();
	const raw = new HashedBucket();
	if (stored !== undefined) await raw.put('v', stored);
	const { videos } = withDiscoveryVisibilityWrites({ videos: raw as any, global_settings: settings as any });
	const mark = async () => (await discoveryVisibilityEpochs(settings as never))('v');
	return { settings, raw, videos, mark };
}

const ways: Record<string, (raw: HashedBucket) => object | undefined> = {
	'without a condition': () => undefined,
	'on the etag it read': (raw) => ({ httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: raw.etag('v') } }),
};

describe('marks of a write', () => {
	for (const [name, change] of Object.entries(NOT_PUBLIC)) {
		for (const [way, options] of Object.entries(ways)) {
			it(`${name}, ${way}: a public video's write is marked, one that was never public is not`, async () => {
				const shown = await world(body());
				const kept = await shown.mark();
				assert.ok(kept);
				assert.ok(await shown.videos.put('v', body(change), options(shown.raw)));
				assert.notEqual(await shown.mark(), kept);

				const unseen = await world(body({ uploadStatus: 'uploading' }));
				const before = await unseen.mark();
				const calls = unseen.settings.calls;
				assert.ok(await unseen.videos.put('v', body(change), options(unseen.raw)));
				assert.equal(unseen.settings.calls, calls, 'no call on the settings bucket');
				assert.equal(await unseen.mark(), before);
				assert.equal(unseen.raw.store.get('v'), body(change));
			});
		}
	}

	it('a new video is not marked, whether its writer asks for a new key or not', async () => {
		for (const options of [undefined, { onlyIf: { etagDoesNotMatch: '*' } }]) {
			const w = await world();
			const before = await w.mark();
			assert.ok(await w.videos.put('v', body({ uploadStatus: 'uploading' }), options));
			assert.equal(await w.mark(), before);
		}
		const taken = await world(body());
		assert.equal(await taken.videos.put('v', body({ isPublic: false }), { onlyIf: { etagDoesNotMatch: '*' } }), null);
		assert.equal(taken.raw.store.get('v'), body());
	});

	it('a video published between the look and the write is marked and written, or refused as its writer asked', async () => {
		for (const way of Object.keys(ways)) {
			const w = await world(body({ uploadStatus: 'processing' }));
			const options = ways[way](w.raw);
			const get = w.raw.get.bind(w.raw);
			let kept: string | null = null;
			w.raw.get = async (key: string) => {
				const found = await get(key);
				// The scheduler publishes without marks, and a list keeps the public record at once
				if (!kept) { await w.raw.put('v', body()); kept = await w.mark(); }
				return found;
			};
			const written = await w.videos.put('v', body({ isHidden: true }), options);
			if (options) {
				assert.equal(written, null);
				assert.equal(w.raw.store.get('v'), body());
			} else {
				assert.ok(written);
				assert.equal(w.raw.store.get('v'), body({ isHidden: true }));
				assert.notEqual(await w.mark(), kept);
			}
		}
	});

	it('a new video published between the look and the write is marked', async () => {
		const w = await world();
		const kept = await w.mark();
		const get = w.raw.get.bind(w.raw);
		w.raw.get = async (key: string) => {
			const found = await get(key);
			if (!found) await w.raw.put('v', body());
			return found;
		};
		assert.ok(await w.videos.put('v', body({ isHidden: true })));
		assert.notEqual(await w.mark(), kept);
	});

	it('a write on an old etag is refused, also over a record that is not public', async () => {
		const w = await world(body({ isPublic: false, title: 'first' }));
		const old = w.raw.etag('v');
		await w.raw.put('v', body({ isPublic: false, title: 'second' }));
		assert.equal(await w.videos.put('v', body({ isPublic: false, title: 'third' }), { onlyIf: { etagMatches: old } }), null);
		assert.equal(w.raw.store.get('v'), body({ isPublic: false, title: 'second' }));
	});

	it('a delete of several videos marks each of them', async () => {
		const w = await world();
		const keys = ['v', 'a1', 'zz9'];
		const marks = async () => keys.map(await discoveryVisibilityEpochs(w.settings as never));
		const before = await marks();
		await w.videos.delete(keys);
		for (const [i, mark] of (await marks()).entries()) assert.notEqual(mark, before[i], keys[i]);
	});

	it("an unmarked write keeps its writer's options, and its errors reach the writer", async () => {
		const w = await world(body({ isPublic: false }));
		const options = { httpMetadata: { contentType: 'application/json' }, customMetadata: { a: 'b' } };
		const put = w.raw.put.bind(w.raw);
		const given: unknown[] = [];
		w.raw.put = async (key: string, value: string, asked?: object) => { given.push(asked); return put(key, value, asked); };
		const etag = w.raw.etag('v');
		await w.videos.put('v', body({ isPublic: false, title: 'edited' }), options);
		assert.deepEqual(given, [{ ...options, onlyIf: { etagMatches: etag } }]);
		w.raw.put = async () => { throw new Error('10001'); };
		await assert.rejects(w.videos.put('v', body({ isPublic: false })), /10001/);
	});

	it('anything it cannot judge is marked', async () => {
		const unknown: Record<string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>> = {
			'not JSON': (w) => w.raw.put('v', '{').then(() => w.videos.put('v', body({ isPublic: false }))),
			'no record': (w) => w.raw.put('v', 'null').then(() => w.videos.put('v', body({ isPublic: false }))),
			'a failed read': (w) => { w.raw.get = async () => { throw new Error('10001'); }; return w.videos.put('v', body({ isPublic: false })); },
			'another condition': (w) => w.videos.put('v', body({ isPublic: false }), { onlyIf: { etagDoesNotMatch: 'x' } }),
			'two conditions': (w) => w.videos.put('v', body({ isPublic: false }), { onlyIf: { etagMatches: w.raw.etag('v'), uploadedBefore: new Date() } }),
			'a condition as headers': (w) => w.videos.put('v', body({ isPublic: false }), { onlyIf: new Headers({ 'if-match': w.raw.etag('v') }) }),
			'a body that is no string': (w) => w.videos.put('v', new TextEncoder().encode(body({ isPublic: false }))),
			'a delete': (w) => w.videos.delete('v'),
		};
		for (const [name, write] of Object.entries(unknown)) {
			const w = await world(body({ uploadStatus: 'processing' }));
			const before = await w.mark();
			await write(w);
			assert.notEqual(await w.mark(), before, name);
		}
	});

	it('leaves the mark of a withdrawal that died in place, and its repair ends what was kept', async () => {
		const w = await world(body());
		const kept = await w.mark();
		const put = w.settings.put.bind(w.settings);
		w.settings.put = async (key: string, ...rest: [string]) => { if (key.startsWith(`${MARKS}epoch/`)) throw new Error('gone'); return put(key, ...rest); };
		await w.videos.put('v', body({ isHidden: true }));
		w.settings.put = put;
		await w.videos.put('v', body({ isHidden: true, title: 'edited' }));
		assert.equal(await w.mark(), null);
		await reconcileDiscoveryVisibility(w.settings as never, Date.now() + 6 * 60_000);
		assert.ok(await w.mark());
		assert.notEqual(await w.mark(), kept);
	});
});

/** The same numbers on every run. */
const numbers = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('overlapping writers and crashes', () => {
	/**
	 * One video, several writers at once, every storage call at a random moment; a writer may die before or after any of
	 * its calls. A reader keeps the public record with the mark it read first. After every call on storage: if what is
	 * kept would be used now, the stored record is public.
	 */
	async function run(seed: number): Promise<{ used: number; refused: number }> {
		const random = numbers(seed);
		const settings = await readySettings();
		const raw = new HashedBucket();
		await raw.put('v', body({ uploadStatus: 'processing' }));
		const kept = new Set<string>();
		let used = 0;
		let refused = 0;
		const check = async (after: string) => {
			const mark = (await discoveryVisibilityEpochs(settings as never))('v');
			const stored = raw.store.get('v');
			const isPublic = stored !== undefined && isVideoPubliclyVisible(JSON.parse(stored));
			if (mark === null || !kept.has(mark)) { refused++; return; }
			used++;
			assert.ok(isPublic, `seed ${seed}, after ${after}: a kept copy would be shown of ${stored ?? 'a deleted video'}`);
		};
		// One call at a time takes effect, in an order that the random waits decide, with the check in the same step
		let line: Promise<unknown> = Promise.resolve();
		const step = <T>(name: string, call: () => Promise<T>): Promise<T> => {
			const done = line.then(async () => { const result = await call(); await check(name); return result; });
			line = done.catch(() => undefined);
			return done;
		};
		const pause = async () => { for (let i = Math.floor(random() * 6); i > 0; i--) await new Promise((go) => setImmediate(go)); };
		/** The bindings of one writer. Dead, its calls never answer. */
		const seenBy = (mayDie: boolean) => {
			let dead = false;
			const dies = () => { if (mayDie && random() < 0.06) dead = true; return dead ? new Promise<never>(() => undefined) : null; };
			const through = (name: string, bucket: any) => new Proxy(bucket, { get: (target, prop) => {
				if (!['get', 'put', 'delete', 'list', 'head'].includes(prop as string)) return Reflect.get(target, prop, target);
				return async (...args: unknown[]) => {
					await pause();
					await dies();
					const result = await step(`${name}.${String(prop)}`, () => target[prop](...args));
					await dies();
					await pause();
					return result;
				};
			} });
			return { videos: through('videos', raw), global_settings: through('settings', settings) };
		};
		let n = 0;
		const states = Object.values(NOT_PUBLIC);
		// A few bodies only, so that the same one (and its etag) comes back
		const notPublic = () => body({ ...states[Math.floor(random() * 4)], ...(random() < 0.3 ? { title: `t${n++}` } : {}) });
		const writers = [
			async () => { const { videos } = withDiscoveryVisibilityWrites(seenBy(true)); await videos.put('v', notPublic()); },
			async () => {
				const { videos } = withDiscoveryVisibilityWrites(seenBy(true));
				const read = await videos.get('v');
				await videos.put('v', notPublic(), { onlyIf: read ? { etagMatches: read.etag } : { etagDoesNotMatch: '*' } });
			},
			async () => { const { videos } = withDiscoveryVisibilityWrites(seenBy(true)); await videos.delete('v'); },
			async () => { const { videos } = withDiscoveryVisibilityWrites(seenBy(true)); await videos.put('v', body()); },
			// The scheduler: no barrier, on the etag it read
			async () => {
				const { videos } = seenBy(true);
				const read = await videos.get('v');
				if (read) await videos.put('v', body(), { onlyIf: { etagMatches: read.etag } });
			},
			async () => {
				const { videos, global_settings } = seenBy(false);
				const mark = (await discoveryVisibilityEpochs(global_settings))('v');
				const read = await videos.get('v');
				if (mark !== null && read && isVideoPubliclyVisible(JSON.parse(await read.text()))) kept.add(mark);
			},
			async () => { await reconcileDiscoveryVisibility(seenBy(true).global_settings, Date.now() + (random() < 0.2 ? 6 * 60_000 : 0)); },
		];
		const weights = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 5, 5, 5, 6];
		const lane = async () => {
			for (let i = 0; i < 12; i++) {
				// A dead writer never answers: whoever comes next does not wait for it
				await Promise.race([writers[weights[Math.floor(random() * weights.length)]](), (async () => { for (let t = 0; t < 120; t++) await new Promise((go) => setImmediate(go)); })()]);
			}
		};
		let failed: unknown;
		await Promise.all([lane(), lane(), lane()]).catch((error) => { failed = error; });
		if (failed) throw failed;
		await line;
		return { used, refused };
	}

	for (let part = 0; part < 4; part++) {
		it(`never uses what was kept of a video that is not public now (${part + 1} of 4)`, async () => {
			let used = 0;
			let refused = 0;
			for (let seed = part * 1000; seed < part * 1000 + 100; seed++) {
				const result = await run(seed);
				used += result.used;
				refused += result.refused;
			}
			// Both happen often, or the check says nothing
			assert.ok(used > 200 && refused > 200, `${used} used, ${refused} refused`);
		});
	}
});

describe("Home's snapshot", () => {
	const HOME = '/api/discovery/home?limit=12';
	const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
	let cache: ColoCache;
	before(() => { for (const level of ['info', 'warn'] as const) console[level] = () => undefined; });
	beforeEach(() => { cache = installColoCache(); });
	after(() => { if (original) Object.defineProperty(globalThis, 'caches', original); else Reflect.deleteProperty(globalThis, 'caches'); });
	const catalogue = () => listWorld({ shorts: 0, videos: 120, rails: 30 });
	const videoReads = (reads: string[]) => reads.filter((read) => read.startsWith('videos.')).length;
	const ids = (answer: Json) => answer.data.rails.flatMap((rail: Json) => rail.data.map((v: Json) => v.id)) as string[];

	it('needs no video read while an import runs', async () => {
		const world = await catalogue();
		const before = await world.get(HOME);
		assert.equal(ids(before.body).length, 48);
		for (let visit = 0; visit < 2; visit++) {
			pagesExpire(cache);
			await world.importVideos(100, visit * 100);
			const now = await world.get(HOME);
			assert.equal(videoReads(now.reads), 0);
			assert.deepEqual(now.body, before.body);
		}
	});

	it('is read once after a release, for every location', async () => {
		const world = await catalogue();
		const before = await world.get(HOME);
		await world.release('next');
		pagesExpire(cache);
		const first = await world.get(HOME);
		assert.equal(videoReads(first.reads), 80);
		assert.deepEqual(first.body, before.body);
		// Another location: nothing is kept there
		cache = installColoCache();
		const next = await world.get(HOME);
		assert.equal(videoReads(next.reads), 0);
		assert.deepEqual(next.body, before.body);
	});

	for (const [name, change] of Object.entries(NOT_PUBLIC)) {
		it(`${name}: gone after the snapshot was stamped again, also when the index was not told`, async () => {
			const world = await catalogue();
			await world.release('next');
			const shown = ids((await world.get(HOME)).body);
			cache = installColoCache();
			await world.lostIndex.put(shown[0], JSON.stringify({ ...world.videos.read(shown[0]), ...change }));
			assert.ok(!ids((await world.get(HOME)).body).includes(shown[0]));
		});
	}

	it('a video withdrawn while the snapshot is being stamped is not shown after it', async () => {
		const world = await catalogue();
		await world.release('next');
		const gone = 'v00';
		const put = world.settings.put.bind(world.settings);
		let withdrawn = false;
		world.settings.put = async (key: string, ...rest: [string]) => {
			if (key === HOME_SNAPSHOT_KEY && !withdrawn) {
				withdrawn = true;
				await world.lostIndex.put(gone, JSON.stringify({ ...world.videos.read(gone), isHidden: true }));
			}
			return put(key, ...rest);
		};
		assert.ok(ids((await world.get(HOME)).body).includes(gone));
		assert.ok(withdrawn);
		cache = installColoCache();
		const next = await world.get(HOME);
		assert.ok(!ids(next.body).includes(gone));
		assert.ok(videoReads(next.reads) < 5, `only its own shard is read: ${videoReads(next.reads)}`);
	});

	const snapshotOf = (world: Json) => world.settings.read(HOME_SNAPSHOT_KEY) as Json;
	/** How many times the snapshot is written from here on */
	const countWrites = (world: Json) => {
		const count = { writes: 0 };
		const put = world.settings.put.bind(world.settings);
		world.settings.put = async (key: string, ...rest: unknown[]) => { if (key === HOME_SNAPSHOT_KEY) count.writes++; return put(key, ...rest); };
		return count;
	};

	it('a video withdrawn between its read and the stamp keeps the mark that was read before it', async () => {
		const world = await catalogue();
		await world.release('next');
		const get = world.videos.get.bind(world.videos);
		let withdrawn = false;
		world.videos.get = async (key: string) => {
			const found = await get(key);
			if (key === 'v00' && !withdrawn) {
				withdrawn = true;
				await world.lostIndex.put('v00', JSON.stringify({ ...world.videos.read('v00'), isHidden: true }));
			}
			return found;
		};
		await world.get(HOME);
		assert.ok(withdrawn);
		cache = installColoCache();
		assert.ok(!ids((await world.get(HOME)).body).includes('v00'));
	});

	it('stamps only videos it found public, and keeps the age', async () => {
		const world = await catalogue();
		const old = snapshotOf(world);
		await world.release('next');
		// The index still lists the first; the second can't be read; the last is beyond what this request checks
		await world.lostIndex.put('v00', JSON.stringify({ ...world.videos.read('v00'), isHidden: true }));
		const get = world.videos.get.bind(world.videos);
		world.videos.get = async (key: string) => { if (key === 'v01') throw new Error('unreadable'); return get(key); };
		await world.get(HOME);
		const stamped = snapshotOf(world);
		for (const id of ['v00', 'v01', 'v29']) assert.equal(stamped.visibilityEpochs[id], old.visibilityEpochs[id], id);
		assert.notEqual(stamped.visibilityEpochs.v02, old.visibilityEpochs.v02);
		assert.equal(stamped.generatedAt, old.generatedAt);
		cache = installColoCache();
		assert.ok(!ids((await world.get(HOME)).body).includes('v00'));
	});

	it('is written once after a release, and not at all while no mark is trusted, the index is away or behind', async () => {
		const visits = async (world: Json) => {
			const count = countWrites(world);
			for (let i = 0; i < 3; i++) {
				cache = installColoCache();
				assert.ok(videoReads((await world.get(HOME)).reads) >= (i ? 0 : 5), 'the first visit reads videos');
			}
			return count.writes;
		};
		const released = await catalogue();
		await released.release('next');
		assert.equal(await visits(released), 1);

		const draining = await catalogue();
		await draining.release('next');
		draining.settings.uploaded.set(`${MARKS}ready/api-videos`, new Date());
		assert.equal(await visits(draining), 0);

		const away = await catalogue();
		const prepare = away.db.prepare.bind(away.db);
		(away.db as Json).prepare = (sql: string) => { if (sql.includes('FROM search_videos v')) throw new Error('D1 is away'); return prepare(sql); };
		assert.equal(await visits(away), 0);

		const behind = await catalogue();
		behind.db.db.exec("UPDATE search_videos SET source_version = source_version - 1 WHERE id IN ('v00', 'v01', 'v02', 'v03', 'v04')");
		assert.equal(await visits(behind), 0);
	});

	it('leaves a newer snapshot alone, and does not write for one withdrawal', async () => {
		const world = await catalogue();
		await world.release('next');
		const newer = JSON.stringify({ ...world.settings.read(HOME_SNAPSHOT_KEY), generatedAt: Date.now() + 1 });
		const get = world.settings.get.bind(world.settings);
		world.settings.get = async (key: string) => {
			const found = await get(key);
			if (key === HOME_SNAPSHOT_KEY) await world.settings.put(key, newer);
			return found;
		};
		await world.get(HOME);
		assert.equal(world.settings.store.get(HOME_SNAPSHOT_KEY), newer);
		world.settings.get = get;

		const quiet = await catalogue();
		cache = installColoCache();
		const stored = quiet.settings.store.get(HOME_SNAPSHOT_KEY);
		await quiet.write('v00', { isHidden: true });
		await quiet.get(HOME);
		assert.equal(quiet.settings.store.get(HOME_SNAPSHOT_KEY), stored);
	});
});
