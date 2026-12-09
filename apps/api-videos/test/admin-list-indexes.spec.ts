/**
 * The admin list indexes of migration 0154 (#191, #689): the visible-videos count, creator_totals
 * and the Creators list read from it, admin_posts and the Posts list read from it, and the
 * 'search.rebuild-admin-lists' admin job that fills them. Real SQLite with the search migrations.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncSearchDocument } from '@al-ummah/shared-types';
import { assignTier } from '../src/lib/creatorTiers';
import { limitHitsSince, listCreators, tierCounts } from '../src/lib/admin/creators';
import { adminPostsPage, decodePostCursor } from '../src/lib/admin/postIndex';
import { listPosts } from '../src/lib/admin/service';
import {
	ADMIN_LISTS_JOB,
	adminIndexCompleteKey,
	advanceVisibleCount,
	COUNT_BATCH,
	isAdminIndexComplete,
	readCounter,
	startAdminListsRebuild,
	VISIBLE_VIDEOS_COUNTER,
} from '../src/lib/admin/adminListIndexes';
import { JobsQueue, MemoryBucket, drainJobs } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const NOW_S = Math.floor(NOW / 1000);
const profiles = { get: async () => null } as unknown as R2Bucket;

function addVideos(db: SqliteD1, from: number, n: number, visible: (i: number) => boolean) {
	const insert = db.db.prepare("INSERT INTO search_videos (id, visible, payload) VALUES (?, ?, '{}')");
	for (let i = from; i < from + n; i++) insert.run(`v${String(i).padStart(6, '0')}`, visible(i) ? 1 : 0);
}

/** Forget the job's work, as on a database that had its rows before migration 0154. */
function asBeforeMigration(db: SqliteD1) {
	db.db.exec('DELETE FROM creator_totals');
	db.db.exec(`UPDATE index_counters SET value = 0, upto = 0 WHERE name = '${VISIBLE_VIDEOS_COUNTER}'`);
	db.db.exec("UPDATE index_counters SET value = 0 WHERE name LIKE 'creators:%'");
	db.db.exec('DELETE FROM admin_posts');
	notFilledYet(db);
}

function snapshot(db: SqliteD1) {
	return {
		totals: db.db.prepare('SELECT user_id, is_profile, channels, videos, tier_id, last_hit_at, sort_name, name_key, handle_key, email_key FROM creator_totals ORDER BY user_id').all(),
		counters: db.db.prepare('SELECT name, value FROM index_counters ORDER BY name').all(),
	};
}

/** Creators across the orders: names, channels, videos, tiers and limit hits, written through the sources (triggers on). */
async function seedCreators(db: SqliteD1, n = 57) {
	const d1 = db as unknown as D1Database;
	const profile = db.db.prepare("INSERT INTO content_ownership (kind, id, owner_id, admin_title, handle, email) VALUES ('profile', ?, ?, ?, ?, ?)");
	const own = db.db.prepare('INSERT INTO content_ownership (kind, id, owner_id) VALUES (?, ?, ?)');
	const hit = db.db.prepare("INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES (?, ?, 'hour', 'creator', ?)");
	for (let i = 0; i < n; i++) {
		const id = `usr_${String(i).padStart(3, '0')}`;
		// Several users share each name and video count, so the order's later keys decide
		profile.run(id, id, i % 9 === 0 ? null : `Name ${i % 7}`, `handle${i}`, `user${i}@example.com`);
		for (let c = 0; c < i % 3; c++) own.run('channel', `ch-${i}-${c}`, id);
		for (let v = 0; v < i % 4; v++) own.run('video', `vid-${i}-${v}`, id);
		if (i % 5 === 0) await assignTier(d1, id, i % 10 === 0 ? 'creator' : 'unlimited', 'usr_000', 'admin', '2026-12-01T00:00:00.000Z');
		if (i % 6 === 0) hit.run(crypto.randomUUID(), id, NOW_S - (i % 12 === 0 ? 3600 : 9 * 86400));
	}
	// A channel and a video of a user without a profile: listed too (needs a tier)
	own.run('channel', 'ch-orphan', 'usr_noprofile');
	own.run('video', 'vid-orphan', 'usr_noprofile');
}

/** Before the admin job has run on a database that had data: the lists keep their previous path. */
function notFilledYet(db: SqliteD1) {
	db.db.exec("DELETE FROM search_meta WHERE key LIKE 'admin-index:%'");
}

async function markComplete(db: SqliteD1) {
	for (const key of [adminIndexCompleteKey('creators'), adminIndexCompleteKey('posts')]) {
		db.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, 'done', NOW);
	}
}

describe('visible videos count (#191)', () => {
	it('stays exact while the job counts older rows in batches and the index keeps changing', async () => {
		const db = new SqliteD1();
		addVideos(db, 0, COUNT_BATCH * 2 + 17, (i) => i % 3 !== 0);
		asBeforeMigration(db);
		const d1 = db as never;
		const expected = () => Number((db.db.prepare('SELECT COUNT(*) AS n FROM search_videos WHERE visible = 1').get() as { n: number }).n);

		assert.equal(await advanceVisibleCount(d1), false);
		// Changes during the backfill: a counted row hidden, a not yet counted row hidden, new rows, a delete
		db.db.exec("UPDATE search_videos SET visible = 0 WHERE id = 'v000001'");
		db.db.exec(`UPDATE search_videos SET visible = 0 WHERE id = 'v${String(COUNT_BATCH + 5).padStart(6, '0')}'`);
		addVideos(db, 900_000, 5, () => true);
		db.db.exec("DELETE FROM search_videos WHERE id = 'v000002'");
		let done = false;
		for (let i = 0; i < 10 && !done; i++) done = await advanceVisibleCount(d1);
		assert.equal(done, true);
		const counter = await readCounter(d1, VISIBLE_VIDEOS_COUNTER);
		assert.deepEqual(counter, { value: expected(), complete: true });

		// Complete: the triggers alone keep it, and a retried step changes nothing
		addVideos(db, 950_000, 3, (i) => i !== 950_001);
		db.db.exec("UPDATE search_videos SET visible = 1 WHERE id = 'v000003'");
		assert.equal(await advanceVisibleCount(d1), true);
		assert.equal((await readCounter(d1, VISIBLE_VIDEOS_COUNTER))?.value, expected());
	});
});

describe('a new database', () => {
	it('reads both admin list indexes from the start: there is nothing to fill', async () => {
		const db = new SqliteD1();
		assert.equal(await isAdminIndexComplete(db as never, 'creators'), true);
		assert.equal(await isAdminIndexComplete(db as never, 'posts'), true);
		assert.deepEqual(await readCounter(db as never, VISIBLE_VIDEOS_COUNTER), { value: 0, complete: true });
	});
});

describe('the admin lists job', () => {
	it('fills creator_totals, the counts and admin_posts exactly as the triggers keep them, then marks both indexes complete', async () => {
		const db = new SqliteD1();
		addVideos(db, 0, 40, (i) => i % 4 !== 0);
		await seedCreators(db);
		const posts = new MemoryBucket();
		const post = (channel: string, id: string, extra: Record<string, unknown> = {}) =>
			posts.put(`posts/${channel}/${id}.json`, JSON.stringify({ id, channelId: channel, userId: 'usr_001', content: `post ${id}`, createdAt: '2026-12-01T00:00:00.000Z', ...extra }));
		for (let i = 0; i < 120; i++) await post(`ch-${i % 4}`, `p${String(i).padStart(3, '0')}`, { createdAt: new Date(NOW - i * 60_000).toISOString() });
		await post('ch-0', 'gone', { status: 'deleted' });
		await posts.put('posts/ch-0/index.json', JSON.stringify({ postIds: [] }));
		for (const key of [...posts.store.keys()]) {
			const match = /^posts\/([^/]+)\/([^/]+)\.json$/.exec(key)!;
			if (match[2] !== 'index') await syncSearchDocument(db as never, 'post', match[2], posts.read(key), { version: 1 });
		}
		const kept = snapshot(db);
		const keptPosts = db.db.prepare('SELECT id, channel_id, owner_id, text, created_ms FROM admin_posts ORDER BY id').all();
		assert.equal(keptPosts.length, 120, 'the deleted post and the channel index are left out');

		asBeforeMigration(db);
		const env = { SEARCH_DB: db as never, ADMIN_JOBS_QUEUE: new JobsQueue(), community_posts: posts as never };
		assert.equal(await isAdminIndexComplete(env.SEARCH_DB, 'creators'), false);
		const { job, existing } = await startAdminListsRebuild(env as never, 'usr_admin');
		assert.equal(existing, false);
		assert.equal(job.kind, ADMIN_LISTS_JOB);
		assert.equal((await startAdminListsRebuild(env as never, 'usr_admin')).existing, true, 'a second start returns the queued job');

		await drainJobs(env as never, 500);
		assert.deepEqual(snapshot(db), kept);
		assert.deepEqual(db.db.prepare('SELECT id, channel_id, owner_id, text, created_ms FROM admin_posts ORDER BY id').all(), keptPosts);
		assert.equal(await isAdminIndexComplete(env.SEARCH_DB, 'creators'), true);
		assert.equal(await isAdminIndexComplete(env.SEARCH_DB, 'posts'), true);
		assert.deepEqual(await readCounter(env.SEARCH_DB, VISIBLE_VIDEOS_COUNTER), { value: 30, complete: true });
		const done = db.db.prepare("SELECT status, result FROM admin_jobs WHERE kind = ?").get(ADMIN_LISTS_JOB) as { status: string; result: string } | undefined;
		if (done) assert.equal(done.status, 'succeeded');
	});

	it('reads only bounded index ranges: no full scan of the ownership or search tables', async () => {
		const db = new SqliteD1();
		addVideos(db, 0, 10, () => true);
		await seedCreators(db, 12);
		asBeforeMigration(db);
		const env = { SEARCH_DB: db as never, ADMIN_JOBS_QUEUE: new JobsQueue(), community_posts: new MemoryBucket() as never };
		await startAdminListsRebuild(env as never, 'usr_admin');
		db.trace = [];
		await drainJobs(env as never, 100);
		const reads = db.trace.filter((q) => /content_ownership|search_videos|creator_tier_assignments|upload_limit_hits/.test(q.sql) && !/^\s*(INSERT INTO admin_jobs|UPDATE admin_jobs)/.test(q.sql));
		assert.ok(reads.length > 0);
		for (const query of reads) {
			const plan = db.plan(query).join(' | ');
			assert.doesNotMatch(plan, /SCAN (content_ownership|search_videos|creator_tier_assignments|upload_limit_hits)\b/, `${query.sql}\n${plan}`);
		}
	});
});

describe('the Creators list from creator_totals (#689)', () => {
	const env = (db: SqliteD1) => ({ SEARCH_DB: db as unknown as D1Database, profiles });

	it('gives the same rows, order, notices and counts as the previous query', async () => {
		const db = new SqliteD1();
		await seedCreators(db);
		notFilledYet(db);
		const before = await listCreators(env(db), { pageSize: 100 }, NOW);
		const countsBefore = await tierCounts(db as never);
		const hitsBefore = await limitHitsSince(db as never, NOW);
		await markComplete(db);
		const after = await listCreators(env(db), { pageSize: 100 }, NOW);
		assert.equal(after.total, before.total);
		assert.deepEqual(new Set(after.items.map((r) => r.userId)), new Set(before.items.map((r) => r.userId)));
		const byId = new Map(before.items.map((r) => [r.userId, r]));
		for (const row of after.items) assert.deepEqual(row, byId.get(row.userId), row.userId);
		// Needs a tier first, then the most content (the limit hits are a filter and a badge now)
		const needs = after.items.findIndex((r) => !r.needsTier);
		assert.ok(after.items.slice(needs).every((r) => !r.needsTier));
		assert.equal(after.needsTier, before.needsTier);
		assert.equal(after.limitHits7d, before.limitHits7d);
		assert.equal(after.limitHits24h, before.limitHits24h);
		assert.deepEqual(await tierCounts(db as never), countsBefore);
		assert.equal(await limitHitsSince(db as never, NOW), hitsBefore);
	});

	it('pages with a cursor through every creator once, in order, for each order and filter', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 83);
		await markComplete(db);
		for (const query of [{}, { filter: 'assigned' as const }, { filter: 'limited' as const }, { tierId: 'none' }, { tierId: 'creator' }, { q: 'name 3' }]) {
			const whole = await listCreators(env(db), { ...query, pageSize: 200 }, NOW);
			const seen: string[] = [];
			let cursor: string | undefined;
			for (let i = 0; i < 50; i++) {
				const page = await listCreators(env(db), { ...query, pageSize: 7, cursor }, NOW);
				seen.push(...page.items.map((r) => r.userId));
				if (!page.cursor) break;
				cursor = page.cursor;
			}
			assert.deepEqual(seen, whole.items.map((r) => r.userId), JSON.stringify(query));
			assert.ok(whole.items.length > 0, JSON.stringify(query));
			if (whole.total !== -1) assert.equal(whole.total, whole.items.length, JSON.stringify(query));
		}
		// An old ?page= link still opens its page
		const whole = await listCreators(env(db), { pageSize: 200 }, NOW);
		const third = await listCreators(env(db), { page: 3, pageSize: 10 }, NOW);
		assert.deepEqual(third.items.map((r) => r.userId), whole.items.slice(20, 30).map((r) => r.userId));
	});

	it('filters and searches by name, handle or email prefix and the exact id', async () => {
		const db = new SqliteD1();
		await seedCreators(db);
		await markComplete(db);
		const ids = async (query: Parameters<typeof listCreators>[1]) => (await listCreators(env(db), { ...query, pageSize: 100 }, NOW)).items.map((r) => r.userId).sort();
		assert.deepEqual(await ids({ q: 'handle12' }), ['usr_012']);
		assert.deepEqual(await ids({ q: '@HANDLE12' }), ['usr_012']);
		assert.deepEqual(await ids({ q: 'user7@example' }), ['usr_007']);
		assert.deepEqual(await ids({ q: 'usr_noprofile' }), ['usr_noprofile']);
		assert.deepEqual(await ids({ q: '100%' }), []);
		const limited = await listCreators(env(db), { filter: 'limited', pageSize: 100 }, NOW);
		assert.deepEqual(limited.items.map((r) => r.userId), ['usr_000', 'usr_012', 'usr_024', 'usr_036', 'usr_048'], 'hits in the last 7 days only');
		assert.equal(limited.total, 5);
		const all = await listCreators(env(db), { pageSize: 100 }, NOW);
		assert.ok(all.items.some((r) => r.userId === 'usr_noprofile' && r.needsTier && r.videos === 1 && r.channels === 1));
	});

	it('follows content, tier and deletion changes without the job (triggers)', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 10);
		await markComplete(db);
		const row = async (id: string) => (await listCreators(env(db), { q: id, pageSize: 5 }, NOW)).items.find((r) => r.userId === id);
		db.db.prepare("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'new-vid', 'usr_001')").run();
		assert.equal((await row('usr_001'))?.videos, 2);
		db.db.prepare("UPDATE content_ownership SET is_deleted = 1 WHERE kind = 'video' AND id = 'new-vid'").run();
		assert.equal((await row('usr_001'))?.videos, 1, 'a soft-deleted video leaves the count');
		db.db.prepare("UPDATE content_ownership SET is_deleted = 0 WHERE kind = 'video' AND id = 'new-vid'").run();
		assert.equal((await row('usr_001'))?.videos, 2, 'and comes back when restored');
		await assignTier(db as never, 'usr_001', 'creator', 'usr_000', 'admin', '2026-12-02T00:00:00.000Z');
		assert.equal((await row('usr_001'))?.assignment?.tierId, 'creator');
		assert.deepEqual(await tierCounts(db as never), await (async () => {
			const r = db.db.prepare("SELECT tier_id, COUNT(*) AS n FROM creator_tier_assignments GROUP BY tier_id").all() as Array<{ tier_id: string; n: number }>;
			const byTier = Object.fromEntries(r.map((x) => [x.tier_id, Number(x.n)]));
			const profilesNoTier = Number((db.db.prepare("SELECT COUNT(*) AS n FROM content_ownership p WHERE kind = 'profile' AND is_deleted = 0 AND NOT EXISTS (SELECT 1 FROM creator_tier_assignments a WHERE a.user_id = p.id)").get() as { n: number }).n);
			return { byTier, none: profilesNoTier };
		})());
	});

	it('reads one index range per page: no temporary sort, no full scan', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 40);
		await markComplete(db);
		const first = await listCreators(env(db), { pageSize: 5 }, NOW);
		for (const query of [{}, { cursor: first.cursor }, { filter: 'limited' as const }, { tierId: 'creator' }, { filter: 'assigned' as const }]) {
			db.trace = [];
			await listCreators(env(db), { ...query, pageSize: 5 }, NOW);
			for (const q of db.trace.filter((t) => /FROM creator_totals/.test(t.sql) && !/COUNT\(/.test(t.sql))) {
				const plan = db.plan(q).join(' | ');
				assert.doesNotMatch(plan, /TEMP B-TREE/, `${JSON.stringify(query)}\n${q.sql}\n${plan}`);
				assert.doesNotMatch(plan, /SCAN creator_totals\b(?! USING)/, `${JSON.stringify(query)}\n${plan}`);
			}
			db.trace = null;
		}
	});
});

describe('the admin Posts list from admin_posts (#689)', () => {
	async function seedPosts(n = 45) {
		const db = new SqliteD1();
		for (let i = 0; i < n; i++) {
			const id = `p${String(i).padStart(3, '0')}`;
			await syncSearchDocument(db as never, 'post', id, {
				id,
				channelId: `ch-${i % 3}`,
				userId: `usr_${i % 2}`,
				type: 'text',
				status: i % 10 === 0 ? 'draft' : 'published',
				// Pairs share a time: the id decides
				createdAt: new Date(NOW - Math.floor(i / 2) * 60_000).toISOString(),
				content: i % 7 === 0 ? `Ramadan reminder ${i}` : `Ordinary post ${i}`,
			}, { version: 1 });
		}
		await markComplete(db);
		return db;
	}

	it('pages newest first through every post once, with channel, owner and text filters', async () => {
		const db = await seedPosts();
		const d1 = db as unknown as D1Database;
		for (const query of [{}, { channelId: 'ch-1' }, { ownerId: 'usr_0' }, { q: 'ramadan' }, { q: 'ramad', channelId: 'ch-0' }]) {
			const seen: string[] = [];
			let cursor: string | null = null;
			for (let i = 0; i < 40; i++) {
				const page = await adminPostsPage(d1, { ...query, cursor, pageSize: 4 });
				seen.push(...page.items.map((p) => p.id));
				if (!page.nextCursor) break;
				cursor = page.nextCursor;
				assert.ok(decodePostCursor(cursor));
			}
			const expected = (db.db.prepare('SELECT id, channel_id, owner_id, text, created_ms FROM admin_posts ORDER BY created_ms DESC, id').all() as Array<Record<string, string>>)
				.filter((p) => !('channelId' in query) || p.channel_id === query.channelId)
				.filter((p) => !('ownerId' in query) || p.owner_id === query.ownerId)
				.filter((p) => !('q' in query) || p.text.toLowerCase().includes('ramadan'))
				.map((p) => p.id);
			assert.deepEqual(seen, expected, JSON.stringify(query));
		}
		assert.deepEqual((await adminPostsPage(d1, { q: 'p007' })).items.map((p) => p.id), ['p007'], 'the exact id');
		// Arabic as the site search matches it: with or without the article, any letter form
		await syncSearchDocument(db as never, 'post', 'p-ar', { id: 'p-ar', channelId: 'ch-0', content: 'درس في الفقه: أحكام الصيام', createdAt: new Date(NOW).toISOString() }, { version: 1 });
		for (const q of ['فقه', 'الفقه', 'احكام', 'صيام', 'الصيا']) assert.deepEqual((await adminPostsPage(d1, { q })).items.map((p) => p.id), ['p-ar'], q);
		assert.ok((await adminPostsPage(d1, {})).items.some((p) => p.id === 'p000'), 'drafts are listed');
	});

	it('drops a deleted post and lists it again when restored; a real delete removes it', async () => {
		const db = await seedPosts(5);
		const env = { SEARCH_DB: db as never, community_posts: new MemoryBucket() as never };
		const ids = async () => (await listPosts(env as never, { pageSize: 50 })).items.map((p) => p.id).sort();
		const record = { id: 'p001', channelId: 'ch-1', userId: 'usr_1', content: 'Ordinary post 1', createdAt: new Date(NOW).toISOString() };
		await syncSearchDocument(db as never, 'post', 'p001', { ...record, status: 'deleted' }, { version: 2 });
		assert.deepEqual(await ids(), ['p000', 'p002', 'p003', 'p004']);
		await syncSearchDocument(db as never, 'post', 'p001', { ...record, status: 'published' }, { version: 3 });
		assert.deepEqual(await ids(), ['p000', 'p001', 'p002', 'p003', 'p004']);
		await syncSearchDocument(db as never, 'post', 'p001', { ...record, status: 'published' }, { version: 2 });
		assert.ok((await ids()).includes('p001'), 'an older write does not undo the restore');
		await syncSearchDocument(db as never, 'post', 'p002', null, { version: 4 });
		assert.ok(!(await ids()).includes('p002'));
		await syncSearchDocument(db as never, 'post', 'p002', { ...record, id: 'p002' }, { version: 3 });
		assert.ok(!(await ids()).includes('p002'), 'a late write never brings back a removed post');
	});

	it('keeps the R2 listing until the job has filled the index', async () => {
		const db = new SqliteD1();
		notFilledYet(db);
		const bucket = new MemoryBucket({ 'posts/ch-1/p1.json': { id: 'p1', channelId: 'ch-1', userId: 'u', content: 'hello', createdAt: '2026-12-01T00:00:00.000Z' } });
		const env = { SEARCH_DB: db as never, community_posts: bucket as never };
		assert.deepEqual((await listPosts(env as never, {})).items.map((p) => p.id), ['p1']);
		assert.ok(bucket.calls > 0, 'read from the bucket');
	});

	it('reads the order index or the text matches: no temporary sort of the table, no full scan', async () => {
		const db = await seedPosts(60);
		const d1 = db as unknown as D1Database;
		const first = await adminPostsPage(d1, { pageSize: 5 });
		for (const query of [{}, { cursor: first.nextCursor }, { channelId: 'ch-2' }, { ownerId: 'usr_1', cursor: first.nextCursor }, { q: 'ramadan' }]) {
			db.trace = [];
			await adminPostsPage(d1, { ...query, pageSize: 5 });
			for (const q of db.trace) {
				const plan = db.plan(q).join(' | ');
				assert.doesNotMatch(plan, /SCAN admin_posts\b(?! USING)/, `${JSON.stringify(query)}\n${plan}`);
				if (!('q' in query)) assert.doesNotMatch(plan, /TEMP B-TREE/, `${JSON.stringify(query)}\n${plan}`);
			}
			db.trace = null;
		}
	});
});
