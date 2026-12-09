/**
 * The admin list indexes of migration 0154 (#191, #689): the visible-videos count, creator_totals
 * and the Creators list read from it, admin_posts and the Posts list read from it, and the
 * 'search.rebuild-admin-lists' admin job that fills them. Real SQLite with the search migrations.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pruneSearchIndex, syncSearchDocument, TOMBSTONE_RETENTION_MS } from '@al-ummah/shared-types';
import { assignTier } from '../src/lib/creatorTiers';
import { limitHitsSince, listCreators, tierCounts } from '../src/lib/admin/creators';
import { adminPostsPage, decodePostCursor } from '../src/lib/admin/postIndex';
import { listPosts } from '../src/lib/admin/service';
import { repairObject } from '../src/lib/search/repairs';
import {
	ADMIN_LISTS_JOB,
	adminIndexCompleteKey,
	advanceVisibleCount,
	COUNT_BATCH,
	isAdminIndexComplete,
	readCounter,
	recomputeCreatorsStatement,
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

// ---------------------------------------------------------------------------------------------
// Review of #2431: row lifecycle, write guards, search plans, delete ordering
// ---------------------------------------------------------------------------------------------

const counters = (db: SqliteD1) => Object.fromEntries((db.db.prepare('SELECT name, value FROM index_counters ORDER BY name').all() as Array<{ name: string; value: number }>).map((r) => [r.name, Number(r.value)]));
const totalChanges = (db: SqliteD1) => Number((db.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
const rowOf = (db: SqliteD1, id: string) => db.db.prepare('SELECT * FROM creator_totals WHERE user_id = ?').get(id);

describe('creator_totals keeps no empty rows', () => {
	it('drops a row once nothing is left (no profile, content, tier or limit hit), and the counts follow', async () => {
		const db = new SqliteD1();
		const own = db.db.prepare('INSERT INTO content_ownership (kind, id, owner_id) VALUES (?, ?, ?)');
		own.run('video', 'v1', 'usr_gone');
		own.run('channel', 'c1', 'usr_gone');
		assert.ok(rowOf(db, 'usr_gone'));
		assert.equal(counters(db)['creators:all'], 1);
		db.db.exec("DELETE FROM content_ownership WHERE id = 'v1'");
		db.db.exec("UPDATE content_ownership SET is_deleted = 1 WHERE id = 'c1'");
		assert.equal(rowOf(db, 'usr_gone'), undefined, 'nothing left: the row is gone');
		assert.equal(counters(db)['creators:all'], 0);
		assert.equal(counters(db)['creators:needs_tier'], 0);
		// A profile that is soft-deleted with no content goes too; restoring it brings the row back
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id, admin_title) VALUES ('profile', 'usr_p', 'usr_p', 'Pat')");
		db.db.exec("UPDATE content_ownership SET is_deleted = 1 WHERE kind = 'profile' AND id = 'usr_p'");
		assert.equal(rowOf(db, 'usr_p'), undefined);
		db.db.exec("UPDATE content_ownership SET is_deleted = 0 WHERE kind = 'profile' AND id = 'usr_p'");
		assert.equal((rowOf(db, 'usr_p') as { name_key: string }).name_key, 'pat');
		assert.equal(counters(db)['creators:all'], 1);
		// A tier removed from a user with nothing else
		await assignTier(db as never, 'usr_t', 'creator', 'usr_admin', 'admin', '2026-12-01T00:00:00.000Z');
		assert.equal(counters(db)['creators:tier:creator'], 1);
		db.db.exec("DELETE FROM creator_tier_assignments WHERE user_id = 'usr_t'");
		assert.equal(rowOf(db, 'usr_t'), undefined);
		assert.equal(counters(db)['creators:tier:creator'], undefined, 'a tier nobody holds keeps no counter row');
		assert.deepEqual(await tierCounts(db as never), { byTier: {}, none: 1 });
	});
});

describe('trigger writes only when a value changes', () => {
	it('writes nothing extra for unrelated ownership changes, and one row for more content of an existing creator', async () => {
		const db = new SqliteD1();
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id, admin_title) VALUES ('profile', 'usr_a', 'usr_a', 'Amina')");
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v1', 'usr_a')");
		await assignTier(db as never, 'usr_a', 'creator', 'usr_admin', 'admin', '2026-12-01T00:00:00.000Z');
		const before = counters(db);
		let t = totalChanges(db);
		db.db.exec("UPDATE content_ownership SET updated_at = 5 WHERE id = 'v1'");
		assert.equal(totalChanges(db) - t, 1, 'only the ownership row');
		t = totalChanges(db);
		db.db.exec("UPDATE content_ownership SET admin_title = 'Amina' WHERE kind = 'profile' AND id = 'usr_a'");
		assert.equal(totalChanges(db) - t, 1, 'same name: only the ownership row');
		t = totalChanges(db);
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v2', 'usr_a')");
		assert.equal(totalChanges(db) - t, 2, 'the ownership row and the creator row; no count changes');
		assert.deepEqual(counters(db), before);
		t = totalChanges(db);
		db.db.exec("INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES ('h-old', 'usr_a', 'hour', 'creator', 100)");
		db.db.exec("INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES ('h-older', 'usr_a', 'hour', 'creator', 50)");
		assert.equal(totalChanges(db) - t, 3, 'an older hit does not rewrite the row');
		assert.equal((rowOf(db, 'usr_a') as { last_hit_at: number }).last_hit_at, 100);
	});
});

describe('the admin lists job: limit hitters and rows from before the job', () => {
	it('lists users who only hit a limit and fixes or drops rows the triggers left partial', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 20);
		db.db.exec("INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES ('h1', 'usr_hits_only', 'hour', 'creator', 1000)");
		const kept = snapshot(db);
		asBeforeMigration(db);
		// Partial rows a trigger made before the job: a negative count, and a row of a user who has nothing
		db.db.exec("INSERT INTO creator_totals (user_id, sort_name, is_profile, videos) VALUES ('usr_001', 'usr_001', 1, -3)");
		db.db.exec("INSERT INTO creator_totals (user_id, sort_name, videos, last_hit_at) VALUES ('usr_ghost', 'usr_ghost', -2, 5)");
		const env = { SEARCH_DB: db as never, ADMIN_JOBS_QUEUE: new JobsQueue(), community_posts: new MemoryBucket() as never };
		await startAdminListsRebuild(env as never, 'usr_admin');
		await drainJobs(env as never, 300);
		assert.deepEqual(snapshot(db), kept);
		assert.equal(rowOf(db, 'usr_ghost'), undefined);
		assert.equal((rowOf(db, 'usr_hits_only') as { last_hit_at: number }).last_hit_at, 1000);
	});

	it('does not report the count done when another step moved it first', async () => {
		const db = new SqliteD1();
		addVideos(db, 0, 5, () => true);
		asBeforeMigration(db);
		const real = db.prepare.bind(db);
		let raced = false;
		db.prepare = ((sql: string) => {
			if (!raced && /^\s*UPDATE index_counters SET\s+value = value \+ \(SELECT COUNT/.test(sql)) {
				raced = true;
				// A redelivered step counted the first 3 rows meanwhile
				db.db.exec(`UPDATE index_counters SET value = 3, upto = (SELECT rowid FROM search_videos ORDER BY rowid LIMIT 1 OFFSET 2) WHERE name = '${VISIBLE_VIDEOS_COUNTER}'`);
			}
			return real(sql);
		}) as typeof db.prepare;
		assert.equal(await advanceVisibleCount(db as never), false, 'its update changed nothing');
		assert.equal(await advanceVisibleCount(db as never), true);
		assert.deepEqual(await readCounter(db as never, VISIBLE_VIDEOS_COUNTER), { value: 5, complete: true });
	});
});

describe('Creators search reads its matches, not an order index', () => {
	const env = (db: SqliteD1) => ({ SEARCH_DB: db as unknown as D1Database, profiles });

	it('drives every page and count of a search from the prefix seeks, with or without filters and a cursor', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 60);
		await markComplete(db);
		const first = await listCreators(env(db), { q: 'name', pageSize: 3 }, NOW);
		assert.ok(first.cursor);
		const limitedFirst = await listCreators(env(db), { q: 'handle', filter: 'limited', pageSize: 1 }, NOW);
		for (const query of [
			{ q: 'name' },
			{ q: 'name', cursor: first.cursor },
			{ q: 'handle1', tierId: 'creator' },
			{ q: 'handle', tierId: 'none' },
			{ q: 'name', filter: 'needs_tier' as const },
			{ q: 'user', filter: 'assigned' as const },
			{ q: 'handle', filter: 'limited' as const },
			{ q: 'handle', filter: 'limited' as const, cursor: limitedFirst.cursor },
		]) {
			db.trace = [];
			await listCreators(env(db), { ...query, pageSize: 3 }, NOW);
			// The list and its total (the notices read their own ranges, as without a search)
			const reads = db.trace.filter((t) => /FROM creator_totals/.test(t.sql) && /is_creator/.test(t.sql));
			assert.ok(reads.some((t) => /COUNT\(/.test(t.sql)), 'the total is counted over the matches');
			for (const q of reads) {
				const plan = db.plan(q).join(' | ');
				assert.doesNotMatch(plan, /SCAN creator_totals\b/, `${JSON.stringify(query)}\n${q.sql}\n${plan}`);
				assert.doesNotMatch(plan, /idx_creator_totals_(needs|content|tier|assigned|hits)\b/, `${JSON.stringify(query)}\n${q.sql}\n${plan}`);
			}
			db.trace = null;
		}
	});

	it('pages a search with a cursor through every match once', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 60);
		await markComplete(db);
		for (const query of [{ q: 'name' }, { q: 'handle', filter: 'limited' as const }, { q: 'user', tierId: 'none' }]) {
			const whole = await listCreators(env(db), { ...query, pageSize: 200 }, NOW);
			const seen: string[] = [];
			let cursor: string | undefined;
			for (let i = 0; i < 60; i++) {
				const page = await listCreators(env(db), { ...query, pageSize: 4, cursor }, NOW);
				seen.push(...page.items.map((r) => r.userId));
				if (!page.cursor) break;
				cursor = page.cursor;
			}
			assert.deepEqual(seen, whole.items.map((r) => r.userId), JSON.stringify(query));
			assert.equal(whole.total, whole.items.length, JSON.stringify(query));
		}
	});

	it('answers combinations nothing can match without a read', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 10);
		await markComplete(db);
		for (const query of [{ filter: 'needs_tier' as const, tierId: 'creator' }, { filter: 'assigned' as const, tierId: 'none' }]) {
			db.trace = [];
			const page = await listCreators(env(db), { ...query, pageSize: 5 }, NOW);
			assert.deepEqual([page.items.length, page.total, page.cursor], [0, 0, ''], JSON.stringify(query));
			assert.equal(db.trace.filter((t) => /FROM creator_totals\b/.test(t.sql) && /is_creator/.test(t.sql)).length, 0, JSON.stringify(query));
			db.trace = null;
		}
	});

	it('finds names past U+FFFF and folds case as SQLite lower() does', async () => {
		const db = new SqliteD1();
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id, admin_title, handle) VALUES ('profile', 'usr_e', 'usr_e', 'Zaid 😀', 'zaid1')");
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id, admin_title, handle) VALUES ('profile', 'usr_u', 'usr_u', 'Ärzte Team', 'aerzte')");
		await markComplete(db);
		const ids = async (q: string) => (await listCreators(env(db), { q, pageSize: 10 }, NOW)).items.map((r) => r.userId);
		assert.deepEqual(await ids('Zaid 😀'), ['usr_e']);
		assert.deepEqual(await ids('zaid'), ['usr_e']);
		assert.deepEqual(await ids('Ärzte TEAM'), ['usr_u'], 'ASCII letters fold, Ä stays as stored');
		assert.deepEqual(await ids('ärzte'), [], 'SQLite lower() keeps Ä: a different key');
	});
});

describe('admin posts: deletes and search', () => {
	it('a real delete removes the row even when its version is behind the row (clock skew), and nothing older comes back', async () => {
		const db = new SqliteD1();
		const post = { id: 'p1', channelId: 'ch-1', content: 'hello', createdAt: '2026-12-01T00:00:00.000Z' };
		await syncSearchDocument(db as never, 'post', 'p1', post, { version: 1000 });
		await syncSearchDocument(db as never, 'post', 'p1', null, { version: 900 });
		assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM admin_posts WHERE id = 'p1'").get()!.n, 0);
		const tomb = db.db.prepare("SELECT version FROM search_tombstones WHERE entity = 'admin:post' AND id = 'p1'").get() as { version: number };
		assert.equal(tomb.version, 1000, 'tombstoned at the row\'s version');
		await syncSearchDocument(db as never, 'post', 'p1', post, { version: 1000 });
		assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM admin_posts WHERE id = 'p1'").get()!.n, 0);
	});

	it('a post marked deleted keeps older snapshots out and lets a newer restore in', async () => {
		const db = new SqliteD1();
		const post = { id: 'p2', channelId: 'ch-1', content: 'hello', createdAt: '2026-12-01T00:00:00.000Z' };
		await syncSearchDocument(db as never, 'post', 'p2', post, { version: 1 });
		await syncSearchDocument(db as never, 'post', 'p2', { ...post, status: 'deleted' }, { version: 5 });
		await syncSearchDocument(db as never, 'post', 'p2', post, { version: 3 });
		assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM admin_posts WHERE id = 'p2'").get()!.n, 0, 'an older snapshot stays out');
		await syncSearchDocument(db as never, 'post', 'p2', post, { version: 6 });
		assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM admin_posts WHERE id = 'p2'").get()!.n, 1, 'the restore is listed');
	});

	it('takes the channel from the key for a record without one, and prunes old admin-post tombstones with the post pass', async () => {
		const db = new SqliteD1();
		await syncSearchDocument(db as never, 'post', 'p3', { id: 'p3', content: 'x', createdAt: '2026-12-01T00:00:00.000Z' }, { version: 1, channelIdFromKey: 'ch-key' });
		assert.equal((db.db.prepare("SELECT channel_id FROM admin_posts WHERE id = 'p3'").get() as { channel_id: string }).channel_id, 'ch-key');
		await syncSearchDocument(db as never, 'post', 'p3', null, { version: 2 });
		await pruneSearchIndex(db as never, 'post', 2 + TOMBSTONE_RETENTION_MS + 1);
		assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM search_tombstones WHERE entity = 'admin:post'").get()!.n, 0);
	});

	it('a search reads the newest matches first, and the channel or owner filter does not take over the read', async () => {
		const db = new SqliteD1();
		const insert = db.db.prepare("INSERT INTO admin_posts (id, channel_id, owner_id, text, search_text, created_ms) VALUES (?, ?, ?, 'x', 'common', ?)");
		// More matches than one search reads; the newest (highest rowid and time) must be on page one
		for (let i = 0; i < 2050; i++) insert.run(`m${String(i).padStart(4, '0')}`, `ch-${i % 2}`, `usr_${i % 3}`, i);
		await markComplete(db);
		const d1 = db as unknown as D1Database;
		const page = await adminPostsPage(d1, { q: 'common', pageSize: 3 });
		assert.deepEqual(page.items.map((p) => p.id), ['m2049', 'm2048', 'm2047']);
		for (const query of [{ q: 'common', channelId: 'ch-1' }, { q: 'common', ownerId: 'usr_2' }, { q: 'common', channelId: 'ch-1', cursor: page.nextCursor }]) {
			db.trace = [];
			await adminPostsPage(d1, { ...query, pageSize: 3 });
			for (const q of db.trace) {
				const plan = db.plan(q).join(' | ');
				assert.doesNotMatch(plan, /idx_admin_posts_(channel|owner|created)\b/, `${JSON.stringify(query)}\n${plan}`);
				assert.doesNotMatch(plan, /SCAN admin_posts\b(?! USING)/, `${JSON.stringify(query)}\n${plan}`);
			}
			db.trace = null;
		}
	});
});

describe('review round 3', () => {
	const env = (db: SqliteD1) => ({ SEARCH_DB: db as unknown as D1Database, profiles });

	it('a filter with a tier reads the filter\'s own index (no tier walk, no sort), and redundant pairs get their maintained total', async () => {
		const db = new SqliteD1();
		await seedCreators(db, 60);
		await markComplete(db);
		for (const query of [
			{ filter: 'limited' as const, tierId: 'creator' },
			{ filter: 'limited' as const, tierId: 'none' },
		]) {
			const first = await listCreators(env(db), { ...query, pageSize: 1 }, NOW);
			for (const cursor of [undefined, first.cursor || undefined]) {
				db.trace = [];
				await listCreators(env(db), { ...query, pageSize: 1, cursor }, NOW);
				const reads = db.trace.filter((t) => /FROM creator_totals/.test(t.sql) && /is_creator/.test(t.sql));
				assert.ok(reads.length >= 2, 'the page and its count');
				for (const q of reads) {
					const plan = db.plan(q).join(' | ');
					assert.match(plan, /idx_creator_totals_hits\b/, `${JSON.stringify(query)}\n${q.sql}\n${plan}`);
					assert.doesNotMatch(plan, /TEMP B-TREE|idx_creator_totals_tier\b|SCAN creator_totals\b/, `${JSON.stringify(query)}\n${q.sql}\n${plan}`);
				}
				db.trace = null;
			}
			const whole = await listCreators(env(db), { ...query, pageSize: 200 }, NOW);
			assert.equal(whole.total, whole.items.length, JSON.stringify(query));
		}
		// needs_tier is the untiered list already; assigned with a tier is that tier's list
		const needsAll = await listCreators(env(db), { filter: 'needs_tier', pageSize: 200 }, NOW);
		db.trace = [];
		const needsNone = await listCreators(env(db), { filter: 'needs_tier', tierId: 'none', pageSize: 200 }, NOW);
		for (const q of db.trace.filter((t) => /FROM creator_totals/.test(t.sql) && /is_creator/.test(t.sql))) {
			const plan = db.plan(q).join(' | ');
			assert.doesNotMatch(plan, /TEMP B-TREE|idx_creator_totals_tier\b|SCAN creator_totals\b/, `${q.sql}\n${plan}`);
		}
		db.trace = null;
		assert.deepEqual(needsNone.items.map((r) => r.userId), needsAll.items.map((r) => r.userId));
		assert.equal(needsNone.total, needsAll.total);
		assert.notEqual(needsNone.total, -1);
		const assigned = await listCreators(env(db), { filter: 'assigned', tierId: 'creator', pageSize: 200 }, NOW);
		assert.equal(assigned.total, counters(db)['creators:tier:creator']);
		assert.equal(assigned.total, assigned.items.length);
	});

	it('a pruned or erased latest limit hit moves the row to the next latest hit, or drops a row with nothing else', () => {
		const db = new SqliteD1();
		const hit = db.db.prepare("INSERT INTO upload_limit_hits (id, user_id, period, tier_id, hit_at) VALUES (?, ?, 'hour', 'creator', ?)");
		hit.run('h1', 'usr_hits', 100);
		hit.run('h2', 'usr_hits', 200);
		hit.run('h3', 'usr_maker', 300);
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v1', 'usr_maker')");
		let t = totalChanges(db);
		db.db.exec("DELETE FROM upload_limit_hits WHERE id = 'h1'");
		assert.equal(totalChanges(db) - t, 1, 'an older hit: the row is not rewritten');
		db.db.exec("DELETE FROM upload_limit_hits WHERE id = 'h2'");
		assert.equal(rowOf(db, 'usr_hits'), undefined, 'no hits left and nothing else: the row is gone');
		db.db.exec('DELETE FROM upload_limit_hits WHERE hit_at < 1000');
		assert.equal((rowOf(db, 'usr_maker') as { last_hit_at: number | null }).last_hit_at, null, 'a creator keeps the row, without the hit');
		const plan = db.db.prepare("EXPLAIN QUERY PLAN SELECT MAX(hit_at) FROM upload_limit_hits WHERE user_id = 'x'").all().map((r) => String((r as { detail: string }).detail)).join(' | ');
		assert.match(plan, /idx_upload_limit_hits_user/);
	});

	it('a soft-deleted profile keeps no search keys, in the triggers and in the job', async () => {
		const db = new SqliteD1();
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id, admin_title, handle, email) VALUES ('profile', 'usr_s', 'usr_s', 'Sara', 'sara', 'sara@example.com')");
		db.db.exec("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v1', 'usr_s')");
		db.db.exec("UPDATE content_ownership SET is_deleted = 1 WHERE kind = 'profile' AND id = 'usr_s'");
		const keys = () => db.db.prepare("SELECT is_profile, sort_name, name_key, handle_key, email_key FROM creator_totals WHERE user_id = 'usr_s'").get();
		const byTrigger = keys();
		assert.deepEqual({ ...byTrigger }, { is_profile: 0, sort_name: 'usr_s', name_key: null, handle_key: null, email_key: null });
		db.db.exec("UPDATE creator_totals SET name_key = 'stale' WHERE user_id = 'usr_s'");
		await recomputeCreatorsStatement(db as never, ['usr_s']).run();
		assert.deepEqual({ ...keys() }, { ...byTrigger });
	});

	it('repair brings back a draft post that an admin-post tombstone newer than its R2 time blocks', async () => {
		const db = new SqliteD1();
		const community_posts = new MemoryBucket();
		const post = { id: 'pd', channelId: 'ch-1', content: 'draft text', status: 'draft', createdAt: '2026-12-01T00:00:00.000Z' };
		await community_posts.put('posts/ch-1/pd.json', JSON.stringify(post));
		db.db.prepare("INSERT INTO search_tombstones (entity, id, version) VALUES ('admin:post', 'pd', ?)").run(Date.now() + 60_000);
		await repairObject({ SEARCH_DB: db, community_posts, videos: new MemoryBucket(), channels: new MemoryBucket(), playlists: new MemoryBucket(), profiles: new MemoryBucket() } as never, { entity: 'post', id: 'pd', key: 'posts/ch-1/pd.json' });
		const row = db.db.prepare("SELECT status, channel_id FROM admin_posts WHERE id = 'pd'").get() as { status: string; channel_id: string } | undefined;
		assert.deepEqual({ ...row }, { status: 'draft', channel_id: 'ch-1' });
	});
});
