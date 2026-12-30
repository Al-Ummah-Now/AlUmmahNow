/**
 * A guest's automatic pick reads the first 16 ranked videos and goes on only when fewer than 5 of them qualify.
 * It must be the pick that all candidates give. Shown here over made-up libraries: each viewer is answered both ways.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resetFeaturedCacheForTests, resolveFeatured } from '../src/lib/ranking/featured';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-03T12:00:00Z');
const FIRST = 16;
/** 50 candidates and 8 more for those withdrawn since the ranking */
const ALL = 58;

/** The same numbers every run: a failure names its library, and that library can be made again. */
function numbers(seed: string) {
	let i = 0;
	return () => createHash('sha256').update(`${seed}:${i++}`).digest().readUInt32BE(0) / 2 ** 32;
}

class ReadBucket extends MemoryBucket {
	reads: string[] = [];
	async get(key: string) { this.reads.push(key); return super.get(key); }
}

const search = new SqliteD1();
const notifications = createSqliteD1();
let random = numbers('');
const chance = (p: number) => random() < p;
const oneOf = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];

/** Everything that takes a video out of the automatic pick, or off the site. */
const UNFIT: Record<string, unknown>[] = [
	{ isShort: true, duration: 40 }, { width: 1080, height: 1920 }, { duration: 60 }, { thumbnailUrl: '' }, { thumbnailSizes: { hd: { width: 640, height: 360 } } },
	{ thumbnailCheck: { outcome: 'ok', thumbnail: { width: 480, height: 360 } } },
	{ isPublic: false }, { isPublic: false, isUnlisted: true }, { isDeleted: true }, { isHidden: true }, { markedForDeletion: true },
	{ uploadStatus: 'processing' }, { isDraft: true }, { scheduledPublishStatus: 'scheduled' }, { review: { status: 'held' } },
];

interface Library { env: any; videos: ReadBucket; ids: string[]; never: string[] }

/** `fits(i)`: whether the video at ranked position i may be picked at all. */
function library(size: number, fits: (i: number) => boolean, age: () => number = () => random() * 6): Library {
	for (const table of ['discovery_rails', 'discovery_rail_items', 'search_videos', 'search_meta', 'featured_never', 'featured_pins']) search.db.exec(`DELETE FROM ${table}`);
	const records: Record<string, unknown> = {};
	const ids: string[] = [];
	const never: string[] = [];
	for (const rail of ['top', 'new']) search.db.prepare("INSERT INTO discovery_rails (rail, scope, mode, label, items, signal_items, computed_at, hash) VALUES (?, '', 'new', 'featured', ?, 0, ?, 'h')").run(rail, size, NOW);
	const item = search.db.prepare("INSERT INTO discovery_rail_items (rail, scope, position, video_id, reason, score) VALUES (?, '', ?, ?, 'ranked', ?)");
	for (let c = 0; c < 6; c++) if (chance(0.7)) search.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, 1)').run(`discovery:channel-quality:c${c}`, String(chance(0.85) ? 0.8 : 0.3));
	for (let i = 0; i < size; i++) {
		const id = `v${i}`;
		ids.push(id);
		const good = fits(i);
		const channelId = `c${Math.floor(random() * 6)}`;
		const at = new Date(NOW - age() * DAY).toISOString();
		const listed = !good && chance(0.15);
		if (listed) { never.push(id); search.db.prepare('INSERT INTO featured_never (video_id, created_by, created_at) VALUES (?, ?, 1)').run(id, 'admin'); }
		search.db.prepare("INSERT INTO search_videos (rowid, id, channel_id, visible, is_short, created_at, payload) VALUES (?, ?, ?, 1, 0, ?, '{}')").run(i + 1, id, channelId, Date.parse(at));
		// A record that is gone altogether, now and then
		if (!good && !listed && chance(0.1)) { item.run('top', i + 1, id, 1 - i / 100); continue; }
		records[id] = videoFixture({
			id, channelId, title: id, userId: `u${channelId}`, uploadStatus: 'ready', duration: 600, width: 1920, height: 1080, thumbnailUrl: `https://img.test/${id}.jpg`,
			dateCreated: at, ...(chance(0.2) ? { madeForKids: true } : {}), ...(chance(0.1) ? { ageRestricted: true } : {}), ...(good || listed ? {} : oneOf(UNFIT)),
		});
		for (const rail of ['top', 'new']) item.run(rail, i + 1, id, 1 - i / 100);
	}
	const videos = new ReadBucket(records);
	return { env: { SEARCH_DB: search, NOTIFICATIONS_DB: notifications, videos, profiles: new MemoryBucket(), watch_history: new MemoryBucket(), channels: new MemoryBucket() }, videos, ids, never };
}

type Viewer = Parameters<typeof resolveFeatured>[2];
const pick = async (lib: Library, viewer: Viewer, options: Parameters<typeof resolveFeatured>[3], surface: 'home' | 'explore' = 'home') => {
	const { video, ...rest } = await resolveFeatured(lib.env, surface, viewer, { now: NOW, ...options });
	return { id: video?.id ?? null, ...rest };
};

/** Answers the viewer from all candidates, then as the route does; the two must agree. */
async function bothWays(lib: Library, viewer: Viewer, name: string, surface: 'home' | 'explore' = 'home') {
	resetFeaturedCacheForTests();
	const whole = await pick(lib, viewer, {}, surface);
	resetFeaturedCacheForTests();
	lib.videos.reads = [];
	const later: (() => Promise<unknown>)[] = [];
	const options = { afterAnswer: (work: () => Promise<unknown>) => void later.push(work) };
	const quick = await pick(lib, viewer, options, surface);
	const readBefore = lib.videos.reads.length;
	assert.deepEqual(quick, whole, name);
	// From the kept first ones, and once the rest is read too
	assert.deepEqual(await pick(lib, viewer, options, surface), whole, `${name}, again`);
	lib.videos.reads = [];
	await Promise.all(later.slice(0, 1).map((work) => work()));
	const readLater = lib.videos.reads.length;
	assert.deepEqual(await pick(lib, viewer, options, surface), whole, `${name}, after reading on`);
	return { whole, readBefore, readLater };
}

describe("a guest's pick from the first ranked videos", () => {
	const realNow = Date.now;
	before(() => { Date.now = () => NOW; });
	after(() => { Date.now = realNow; });

	it('is the pick from all candidates, in 400 made-up libraries, for guests and signed-in viewers', async () => {
		const seen = { quick: 0, readOn: 0, automatic: 0, newest: 0, none: 0 };
		for (let n = 0; n < 400; n++) {
			random = numbers(`library ${n}`);
			const size = Math.floor(random() * 75);
			const share = oneOf([0, 0.05, 0.15, 0.3, 0.6, 0.95]);
			const from = chance(0.25) ? Math.floor(random() * 60) : 0; // the ones that qualify only late in the ranking
			const old = chance(0.3);
			const lib = library(size, (i) => i >= from && chance(share), () => (old ? 5 + random() * 30 : random() * 9));
			const language = oneOf(['en', 'ar'] as const);
			const surface = oneOf(['home', 'explore'] as const);
			const hidden = chance(0.3) ? new Set(lib.ids.filter(() => chance(0.1))) : undefined;
			const guest = await bothWays(lib, { userId: null, language, hidden }, `library ${n}, guest`, surface);
			seen[guest.readBefore <= FIRST ? 'quick' : 'readOn']++;
			seen[guest.whole.source === 'automatic' ? 'automatic' : guest.whole.id ? 'newest' : 'none']++;
			for (const id of lib.ids) if (chance(0.3)) await lib.env.watch_history.put(`me:${id}`, JSON.stringify({ percentageWatched: 95, completed: true, lastWatchedAt: new Date(NOW - DAY).toISOString() }));
			await bothWays(lib, { userId: 'me', language, hidden }, `library ${n}, signed in`, surface);
		}
		// Every kind of library came up, or the comparison proves little
		for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 10, `${kind}: ${count} of ${JSON.stringify(seen)}`);
	});

	it('reads 16 records when 5 of them qualify, and the rest after the answer', async () => {
		random = numbers('many');
		const { readBefore, readLater } = await bothWays(library(70, () => true), { userId: null, language: 'en' }, 'all fit');
		assert.equal(readBefore, FIRST);
		assert.equal(readLater, ALL - FIRST, 'no more in all than when they are read at once');
	});

	it('reads on, to the same upper limit, when 4 qualify among the first', async () => {
		random = numbers('four');
		const lib = library(70, (i) => i < 4 || i > 40);
		const { whole, readBefore } = await bothWays(lib, { userId: null, language: 'en' }, 'four fit');
		assert.equal(whole.source, 'automatic');
		assert.equal(readBefore, ALL);
	});

	it('a signed-in viewer has all candidates at once, and does not wait for them after a guest', async () => {
		random = numbers('signed in');
		const lib = library(70, () => true);
		resetFeaturedCacheForTests();
		lib.videos.reads = [];
		await pick(lib, { userId: 'me', language: 'en' }, { afterAnswer: () => assert.fail('nothing is left for later') });
		assert.equal(lib.videos.reads.length, ALL);

		resetFeaturedCacheForTests();
		const later: (() => Promise<unknown>)[] = [];
		await pick(lib, { userId: null, language: 'en' }, { afterAnswer: (work) => void later.push(work) });
		await later[0]();
		lib.videos.reads = [];
		await pick(lib, { userId: 'me', language: 'en' }, {});
		assert.equal(lib.videos.reads.length, 1, 'only the winner, read again as before');
	});

	it('shows none of the first ones once they are withdrawn', async () => {
		random = numbers('withdrawn');
		const lib = library(70, () => true);
		resetFeaturedCacheForTests();
		const guest = { userId: null, language: 'en' as const };
		const options = { afterAnswer: () => undefined };
		await pick(lib, guest, options);
		for (let i = 0; i < FIRST; i++) await lib.videos.put(`v${i}`, JSON.stringify({ ...JSON.parse(lib.videos.store.get(`v${i}`)!), isDeleted: true }));
		const next = await pick(lib, guest, options);
		assert.equal(next.source, 'automatic');
		assert.ok(Number(next.id!.slice(1)) >= FIRST, next.id!);
	});
});
